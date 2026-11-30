import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PerkVoucher, PerkVoucherStatus, Prisma } from '@prisma/client';
import { PrismaService } from '@platform/database/prisma.service';
import { AppPaths } from '@platform/links';
import { CampaignService, type CampaignWithBrand } from '@modules/campaigns/campaigns.public';
import { CreatorProfileService } from '@modules/creators/creators.public';
import { OrganizationService, type StoreLocation } from '@modules/iam/iam.public';
import { NotificationService } from '@modules/notifications/notifications.public';
import { REDEEM_PROOF_WINDOW_MS, REMINDER_BEFORE_MS } from '../domain/perk-rules';
import { newVoucherCode, normalizeVoucherCode } from '../domain/voucher-code';

const CODE_ATTEMPTS = 5;

/** A voucher as the creator sees it in Wallet › Perks and on the voucher screen (P26–P28). */
export interface VoucherView {
  id: string;
  code: string;
  perkTitle: string;
  status: PerkVoucherStatus;
  issuedAt: string;
  expiresAt: string;
  redeemedAt: string | null;
  campaign: { id: string; title: string };
  brand: { name: string; logoUrl: string | null };
  store: StoreLocation | null;
}

/** What staff see when they check a code shown at the counter. */
export interface VoucherLookupView {
  code: string;
  perkTitle: string;
  status: PerkVoucherStatus;
  expiresAt: string;
  redeemedAt: string | null;
  campaign: { id: string; title: string };
  creator: { displayName: string; username: string; avatarUrl: string | null } | null;
}

export interface IssueVoucherInput {
  participationId: string;
  campaignId: string;
  organizationId: string;
  creatorUserId: string;
  perkTitle: string;
  expiresAt: Date;
}

@Injectable()
export class VoucherService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly campaigns: CampaignService,
    private readonly organizations: OrganizationService,
    private readonly profiles: CreatorProfileService,
    private readonly notifications: NotificationService,
  ) {}

  /** Creates the voucher inside the caller's transaction, with a fresh unique code. */
  async issueInTx(tx: Prisma.TransactionClient, input: IssueVoucherInput): Promise<PerkVoucher> {
    for (let attempt = 1; ; attempt += 1) {
      const code = newVoucherCode();
      const taken = await tx.perkVoucher.findUnique({ where: { code }, select: { id: true } });
      if (!taken) {
        return tx.perkVoucher.create({ data: { ...input, code } });
      }
      if (attempt >= CODE_ATTEMPTS) {
        throw new Error('Could not generate a unique voucher code.');
      }
    }
  }

  async listMine(creatorUserId: string, status?: PerkVoucherStatus): Promise<VoucherView[]> {
    const vouchers = await this.prisma.perkVoucher.findMany({
      where: { creatorUserId, ...(status ? { status } : {}) },
      orderBy: { issuedAt: 'desc' },
    });
    return this.toViews(vouchers);
  }

  async getMine(voucherId: string, creatorUserId: string): Promise<VoucherView> {
    const voucher = await this.requireOwn(voucherId, creatorUserId);
    const [view] = await this.toViews([voucher]);
    return view;
  }

  /**
   * Redeems the voucher at the counter (P27 → P28). It works once: the status moves from
   * ACTIVE only while unexpired. Reopening the proof shortly after (a double tap, a
   * reload) shows it again; after that the voucher reads as used.
   */
  async redeem(voucherId: string, creatorUserId: string): Promise<VoucherView> {
    const voucher = await this.requireOwn(voucherId, creatorUserId);
    const now = new Date();
    const { count } = await this.prisma.perkVoucher.updateMany({
      where: { id: voucher.id, status: 'ACTIVE', expiresAt: { gt: now } },
      data: { status: 'REDEEMED', redeemedAt: now },
    });
    if (count === 0) {
      const current = await this.requireOwn(voucherId, creatorUserId);
      const justRedeemed =
        current.status === 'REDEEMED' &&
        current.redeemedAt !== null &&
        now.getTime() - current.redeemedAt.getTime() < REDEEM_PROOF_WINDOW_MS;
      if (!justRedeemed) {
        throw new ConflictException(
          current.status === 'REDEEMED'
            ? 'This voucher was already used.'
            : current.status === 'VOID'
              ? 'This voucher was cancelled.'
              : 'This voucher has expired.',
        );
      }
      return this.getMine(voucherId, creatorUserId);
    }
    const redeemed = await this.getMine(voucherId, creatorUserId);
    await this.tellBrandTeam(voucher.organizationId, {
      type: 'PERK_VOUCHER_REDEEMED',
      title: 'Perk redeemed in-store',
      body: `${voucher.code} · ${voucher.perkTitle} was just redeemed.`,
      link: AppPaths.brandCampaign(voucher.campaignId),
    });
    return redeemed;
  }

  /** Staff check a code shown at the counter: whose it is and whether it is still good. */
  async lookup(
    organizationId: string,
    requesterId: string,
    code: string,
  ): Promise<VoucherLookupView> {
    await this.organizations.assertMember(organizationId, requesterId);
    const voucher = await this.prisma.perkVoucher.findUnique({
      where: { code: normalizeVoucherCode(code) },
    });
    if (!voucher || voucher.organizationId !== organizationId) {
      throw new NotFoundException('No voucher with that code for your store.');
    }
    const [campaigns, creators] = await Promise.all([
      this.campaigns.findManyWithBrand([voucher.campaignId]),
      this.profiles.summariesByUserIds([voucher.creatorUserId]),
    ]);
    const creator = creators.get(voucher.creatorUserId);
    return {
      code: voucher.code,
      perkTitle: voucher.perkTitle,
      status: voucher.status,
      expiresAt: voucher.expiresAt.toISOString(),
      redeemedAt: voucher.redeemedAt?.toISOString() ?? null,
      campaign: { id: voucher.campaignId, title: campaigns[0]?.title ?? '' },
      creator: creator
        ? {
            displayName: creator.displayName,
            username: creator.username,
            avatarUrl: creator.avatarUrl,
          }
        : null,
    };
  }

  /** Scheduled: unused vouchers past their redeem-by day become expired. */
  async expireOverdue(now: Date = new Date()): Promise<number> {
    const { count } = await this.prisma.perkVoucher.updateMany({
      where: { status: 'ACTIVE', expiresAt: { lte: now } },
      data: { status: 'EXPIRED' },
    });
    return count;
  }

  /** Scheduled: one reminder the day before an unused voucher expires. */
  async remindExpiring(now: Date = new Date()): Promise<number> {
    const soon = await this.prisma.perkVoucher.findMany({
      where: {
        status: 'ACTIVE',
        expiryReminderSentAt: null,
        expiresAt: { gt: now, lte: new Date(now.getTime() + REMINDER_BEFORE_MS) },
      },
      take: 500,
    });
    let sent = 0;
    for (const voucher of soon) {
      const { count } = await this.prisma.perkVoucher.updateMany({
        where: { id: voucher.id, expiryReminderSentAt: null },
        data: { expiryReminderSentAt: now },
      });
      if (count === 0) continue;
      sent += 1;
      await this.notifications.notify({
        userId: voucher.creatorUserId,
        type: 'PERK_VOUCHER_EXPIRING',
        title: 'Your perk expires tomorrow',
        body: `Use "${voucher.perkTitle}" on your next visit before it expires.`,
        link: AppPaths.creatorVoucher(voucher.id),
      });
    }
    return sent;
  }

  async tellBrandTeam(
    organizationId: string,
    message: { type: string; title: string; body: string; link: string },
  ): Promise<void> {
    const memberIds = await this.organizations.memberUserIds(organizationId);
    await Promise.all(memberIds.map((userId) => this.notifications.notify({ userId, ...message })));
  }

  private async requireOwn(voucherId: string, creatorUserId: string): Promise<PerkVoucher> {
    const voucher = await this.prisma.perkVoucher.findUnique({ where: { id: voucherId } });
    if (!voucher) {
      throw new NotFoundException('Voucher not found.');
    }
    if (voucher.creatorUserId !== creatorUserId) {
      throw new ForbiddenException('This voucher belongs to someone else.');
    }
    return voucher;
  }

  private async toViews(vouchers: PerkVoucher[]): Promise<VoucherView[]> {
    const campaigns = await this.campaigns.findManyWithBrand([
      ...new Set(vouchers.map((voucher) => voucher.campaignId)),
    ]);
    const byId = new Map<string, CampaignWithBrand>(
      campaigns.map((campaign) => [campaign.id, campaign]),
    );
    return vouchers.map((voucher) => {
      const campaign = byId.get(voucher.campaignId);
      return {
        id: voucher.id,
        code: voucher.code,
        perkTitle: voucher.perkTitle,
        status: voucher.status,
        issuedAt: voucher.issuedAt.toISOString(),
        expiresAt: voucher.expiresAt.toISOString(),
        redeemedAt: voucher.redeemedAt?.toISOString() ?? null,
        campaign: { id: voucher.campaignId, title: campaign?.title ?? '' },
        brand: campaign?.organization ?? { name: '', logoUrl: null },
        store: campaign?.store ?? null,
      };
    });
  }
}
