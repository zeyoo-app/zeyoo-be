import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { BudgetTransfer, Campaign, Prisma } from '@prisma/client';
import { CurrencyPolicy } from '@platform/currency';
import { PrismaService } from '@platform/database/prisma.service';
import { CampaignService } from '@modules/campaigns/campaigns.public';
import { MembershipService, OrganizationService } from '@modules/iam/iam.public';
import { Money } from '../domain/money';
import { KeyedLock } from './keyed-lock';
import { LedgerService } from './ledger.service';
import { RefundService } from './refund.service';

/** Campaigns budget can move out of or into: not yet closed. */
const OPEN_STATUSES = new Set<Campaign['status']>(['DRAFT', 'PUBLISHED']);

export interface BudgetTransferInput {
  amountMinor: number;
  /** Another of the brand's Cash campaigns; omitted to send the budget to the wallet. */
  toCampaignId?: string;
  reason: string;
}

export interface BudgetTransferView extends BudgetTransfer {
  fromCampaignTitle: string;
  /** Null when the budget went back to the wallet. */
  toCampaignTitle: string | null;
}

/**
 * Moves unspent budget out of a live Cash campaign: into another of the brand's Cash
 * campaigns (same currency), or back into the brand's wallet.
 *
 * The move is written as a refund on the source and a funding on the target, both
 * tagged with the transfer, so every budget check (what is funded, what can be paid or
 * refunded) counts it without special cases. No fee is charged: the money already paid
 * Zeyoo's fee when it first came in. Only the company owner can move money.
 */
@Injectable()
export class BudgetTransferService {
  private readonly lock = new KeyedLock();

  constructor(
    private readonly prisma: PrismaService,
    private readonly campaigns: CampaignService,
    private readonly organizations: OrganizationService,
    private readonly memberships: MembershipService,
    private readonly refunds: RefundService,
    private readonly ledger: LedgerService,
    private readonly currencies: CurrencyPolicy,
  ) {}

  /** What can still be moved out of the campaign: paid in, less what creators earned. */
  async movableMinor(campaignId: string, requesterId: string): Promise<number> {
    const campaign = await this.campaigns.requireCampaign(campaignId);
    await this.organizations.assertMember(campaign.organizationId, requesterId);
    return this.refunds.refundableMinor(campaignId);
  }

  async transfer(
    fromCampaignId: string,
    requesterId: string,
    input: BudgetTransferInput,
  ): Promise<BudgetTransferView> {
    if (!Number.isInteger(input.amountMinor) || input.amountMinor <= 0) {
      throw new BadRequestException('Amount must be a positive whole number of minor units.');
    }
    const source = await this.campaigns.requireCampaign(fromCampaignId);
    await this.memberships.assertOwner(source.organizationId, requesterId);
    assertMovable(source, 'from');
    const target = input.toCampaignId ? await this.requireTarget(source, input.toCampaignId) : null;
    if (!target && !this.currencies.isSupported(source.currencyCode)) {
      throw new ConflictException(
        `Your wallet has no ${source.currencyCode} balance; move this budget to another ${source.currencyCode} campaign instead.`,
      );
    }

    return this.lock.run(source.organizationId, async () => {
      const available = await this.refunds.refundableMinor(source.id);
      if (input.amountMinor > available) {
        throw new ConflictException(
          `Only ${available} can be moved: the rest is paid in to creators or not yet funded.`,
        );
      }
      const transfer = await this.prisma.$transaction((tx) =>
        this.write(tx, source, target, input, requesterId),
      );
      if (!target) {
        await this.ledger.recordReturnToWallet(
          source.organizationId,
          Money.of(input.amountMinor, source.currencyCode),
          transfer.id,
        );
      }
      return {
        ...transfer,
        fromCampaignTitle: source.title,
        toCampaignTitle: target?.title ?? null,
      };
    });
  }

  async listForCampaign(campaignId: string, requesterId: string): Promise<BudgetTransferView[]> {
    const campaign = await this.campaigns.requireCampaign(campaignId);
    await this.organizations.assertMember(campaign.organizationId, requesterId);
    const transfers = await this.prisma.budgetTransfer.findMany({
      where: { OR: [{ fromCampaignId: campaignId }, { toCampaignId: campaignId }] },
      orderBy: { createdAt: 'desc' },
    });
    const ids = transfers.flatMap((transfer) =>
      transfer.toCampaignId
        ? [transfer.fromCampaignId, transfer.toCampaignId]
        : [transfer.fromCampaignId],
    );
    const titles = new Map(
      (await this.campaigns.findManyByIds([...new Set(ids)])).map((c) => [c.id, c.title]),
    );
    return transfers.map((transfer) => ({
      ...transfer,
      fromCampaignTitle: titles.get(transfer.fromCampaignId) ?? 'Campaign',
      toCampaignTitle: transfer.toCampaignId
        ? (titles.get(transfer.toCampaignId) ?? 'Campaign')
        : null,
    }));
  }

  private async requireTarget(source: Campaign, toCampaignId: string): Promise<Campaign> {
    if (toCampaignId === source.id) {
      throw new BadRequestException('Pick a different campaign to move the budget to.');
    }
    const target = await this.campaigns.requireCampaign(toCampaignId);
    if (target.organizationId !== source.organizationId) {
      throw new NotFoundException('Campaign not found.');
    }
    assertMovable(target, 'to');
    if (target.currencyCode !== source.currencyCode) {
      throw new ConflictException('Budget can only move between campaigns in the same currency.');
    }
    return target;
  }

  private async write(
    tx: Prisma.TransactionClient,
    source: Campaign,
    target: Campaign | null,
    input: BudgetTransferInput,
    requesterId: string,
  ): Promise<BudgetTransfer> {
    const transfer = await tx.budgetTransfer.create({
      data: {
        organizationId: source.organizationId,
        fromCampaignId: source.id,
        toCampaignId: target?.id ?? null,
        amount: input.amountMinor,
        currencyCode: source.currencyCode,
        reason: input.reason,
        createdByUserId: requesterId,
      },
    });
    await this.drawFromFundings(tx, source, input.amountMinor, transfer.id, requesterId);
    await this.campaigns.adjustBudget(tx, source.id, -input.amountMinor);
    if (target) {
      await tx.campaignFunding.create({
        data: {
          campaignId: target.id,
          organizationId: target.organizationId,
          amount: input.amountMinor,
          feeAmount: 0,
          currencyCode: target.currencyCode,
          status: 'SUCCEEDED',
          stripePaymentIntentId: `transfer_${transfer.id}`,
          budgetTransferId: transfer.id,
        },
      });
      await this.campaigns.adjustBudget(tx, target.id, input.amountMinor);
    }
    return transfer;
  }

  /** Takes the amount from the source's payments, newest first, as refunds tagged with the move. */
  private async drawFromFundings(
    tx: Prisma.TransactionClient,
    source: Campaign,
    amountMinor: number,
    transferId: string,
    requesterId: string,
  ): Promise<void> {
    const fundings = await tx.campaignFunding.findMany({
      where: { campaignId: source.id, status: 'SUCCEEDED' },
      orderBy: { createdAt: 'desc' },
    });
    let remaining = amountMinor;
    for (const funding of fundings) {
      if (remaining <= 0) break;
      const drawn = await tx.campaignRefund.aggregate({
        _sum: { amount: true },
        where: { fundingId: funding.id, status: { in: ['PENDING', 'SUCCEEDED'] } },
      });
      const take = Math.min(funding.amount - (drawn._sum.amount ?? 0), remaining);
      if (take <= 0) continue;
      await tx.campaignRefund.create({
        data: {
          campaignId: source.id,
          organizationId: source.organizationId,
          fundingId: funding.id,
          amount: take,
          currencyCode: source.currencyCode,
          status: 'SUCCEEDED',
          budgetTransferId: transferId,
          createdByUserId: requesterId,
        },
      });
      remaining -= take;
    }
    if (remaining > 0) {
      throw new ConflictException('The campaign does not have that much unspent budget.');
    }
  }
}

function assertMovable(campaign: Campaign, side: 'from' | 'to'): void {
  if (campaign.kind !== 'CASH') {
    throw new ConflictException('Perk campaigns have no budget to move.');
  }
  if (!OPEN_STATUSES.has(campaign.status)) {
    throw new ConflictException(
      side === 'from'
        ? 'A closed campaign has already returned its unspent budget.'
        : 'Budget cannot move into a closed campaign.',
    );
  }
}
