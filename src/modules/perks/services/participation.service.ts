import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import {
  Campaign,
  CampaignPerk,
  PerkParticipation,
  PerkParticipationStatus,
  PerkReleaseReason,
  PerkVoucherStatus,
  Prisma,
  ReviewDecision,
  Submission,
} from '@prisma/client';
import { PrismaService } from '@platform/database/prisma.service';
import { endOfDayIn } from '@platform/geo';
import { AppPaths } from '@platform/links';
import { CampaignService, type CampaignWithBrand } from '@modules/campaigns/campaigns.public';
import { CreatorProfileService } from '@modules/creators/creators.public';
import { OrganizationService } from '@modules/iam/iam.public';
import { NearbyService } from '@modules/nearby/nearby.public';
import { NotificationService } from '@modules/notifications/notifications.public';
import { MetricService } from '@modules/social/social.public';
import {
  ReviewService,
  SubmissionService,
  type PerkSubmissionGate,
} from '@modules/submissions/submissions.public';
import {
  daysLeft,
  joinDeadline,
  MAX_JOIN_ATTEMPTS,
  REMINDER_BEFORE_MS,
  resubmitDeadline,
} from '../domain/perk-rules';
import { VoucherService } from './voucher.service';

type PerkCampaign = CampaignWithBrand & { perk: CampaignPerk };

/** A creator's own participation, with the campaign it is in (P24b, P25). */
export interface MyParticipationView {
  id: string;
  status: PerkParticipationStatus;
  attempt: number;
  /** The creator may tap Participate again (their first hold lapsed and spots are open). */
  canRejoin: boolean;
  joinedAt: string;
  deadlineAt: string | null;
  daysLeft: number | null;
  releaseReason: PerkReleaseReason | null;
  submissionId: string | null;
  voucher: { id: string; status: PerkVoucherStatus } | null;
  campaign: CampaignWithBrand;
}

/** A participant as the company sees them on the campaign page (P19). */
export interface ParticipantView {
  id: string;
  creatorUserId: string;
  creator: { displayName: string; username: string; avatarUrl: string | null } | null;
  status: PerkParticipationStatus;
  joinedAt: string;
  deadlineAt: string | null;
  daysLeft: number | null;
  submissionId: string | null;
  voucherStatus: PerkVoucherStatus | null;
}

export interface CampaignParticipantsView {
  quantity: number;
  /** Spots in use: creators holding one plus creators who earned the perk. */
  claimed: number;
  /** Creators who earned the perk (voucher issued). */
  rewarded: number;
  redeemed: number;
  participants: ParticipantView[];
}

/** Statuses whose deadline, once passed, gives the spot back. */
const DEADLINE_RELEASES: Partial<Record<PerkParticipationStatus, PerkReleaseReason>> = {
  HOLDING: 'HOLD_EXPIRED',
  NEEDS_CHANGES: 'RESUBMIT_EXPIRED',
};

/** A first hold that ran out (or was given up) may be followed by one more. */
const REJOINABLE_REASONS = new Set<PerkReleaseReason>(['HOLD_EXPIRED', 'WITHDRAWN']);

const BATCH = 500;

/**
 * A creator's place in a Perk campaign. Tapping Participate holds one of the campaign's
 * perks for 7 days and tells the store; the creator must submit their post within that
 * time. If the company asks for changes the creator has 3 days to resubmit. A missed
 * deadline, a withdrawal or a rejection gives the spot back. A creator whose first hold
 * lapsed may join once more. Approval issues the voucher, once the post has the
 * campaign's minimum views when it sets one.
 */
@Injectable()
export class ParticipationService implements OnModuleInit, PerkSubmissionGate {
  private readonly logger = new Logger(ParticipationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly campaigns: CampaignService,
    private readonly organizations: OrganizationService,
    private readonly profiles: CreatorProfileService,
    private readonly notifications: NotificationService,
    private readonly metrics: MetricService,
    private readonly submissions: SubmissionService,
    private readonly reviews: ReviewService,
    private readonly vouchers: VoucherService,
    private readonly nearby: NearbyService,
  ) {}

  onModuleInit(): void {
    this.submissions.registerPerkGate(this);
    this.reviews.onReviewed((submission, decision) => this.onReviewed(submission, decision));
  }

  // ---------------------------------------------------------------- joining

  /** Participate (P24): holds a spot for 7 days and tells the store. */
  async participate(campaignId: string, creatorUserId: string): Promise<MyParticipationView> {
    // Throws unless the creator can see the campaign (public, or invited).
    await this.campaigns.getById(campaignId, creatorUserId);
    const campaign = await this.campaigns.requirePerkCampaign(campaignId);
    if (campaign.status !== 'PUBLISHED') {
      throw new ConflictException('This campaign is not taking new participants.');
    }
    if (campaign.endDate <= new Date()) {
      throw new ConflictException('This campaign has ended.');
    }
    await this.nearby.assertMayJoin(campaign, creatorUserId);

    const existing = await this.prisma.perkParticipation.findUnique({
      where: { campaignId_creatorUserId: { campaignId, creatorUserId } },
    });
    if (existing) {
      this.assertCanRejoin(existing);
    }

    const now = new Date();
    const participation = await this.prisma
      .$transaction(async (tx) => {
        if (!(await this.campaigns.reserveSpot(tx, campaignId))) {
          throw new ConflictException('All spots are taken.');
        }
        if (!existing) {
          return tx.perkParticipation.create({
            data: { campaignId, creatorUserId, joinedAt: now, deadlineAt: joinDeadline(now) },
          });
        }
        // The one rejoin, guarded so two taps can't both use it.
        const { count } = await tx.perkParticipation.updateMany({
          where: { id: existing.id, status: 'RELEASED', attempt: existing.attempt },
          data: {
            status: 'HOLDING',
            attempt: existing.attempt + 1,
            joinedAt: now,
            deadlineAt: joinDeadline(now),
            reminderSentAt: null,
            releasedAt: null,
            releaseReason: null,
          },
        });
        if (count === 0) {
          throw new ConflictException('You already joined this campaign.');
        }
        return tx.perkParticipation.findUniqueOrThrow({ where: { id: existing.id } });
      })
      .catch((error: unknown) => {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
          throw new ConflictException('You already joined this campaign.');
        }
        throw error;
      });

    await this.tellStoreAboutJoin(campaign, creatorUserId);
    return this.toMyView(participation, campaign, null);
  }

  /** Leaves before submitting, giving the spot back. */
  async leave(campaignId: string, creatorUserId: string): Promise<void> {
    const participation = await this.requireOwn(campaignId, creatorUserId);
    if (participation.status !== 'HOLDING') {
      throw new ConflictException('You can only leave before submitting your post.');
    }
    await this.release(participation, 'HOLDING', 'WITHDRAWN');
  }

  private assertCanRejoin(existing: PerkParticipation): void {
    if (existing.status !== 'RELEASED') {
      throw new ConflictException('You already joined this campaign.');
    }
    if (
      !existing.releaseReason ||
      !REJOINABLE_REASONS.has(existing.releaseReason) ||
      existing.attempt >= MAX_JOIN_ATTEMPTS
    ) {
      throw new ConflictException('You can no longer join this campaign.');
    }
  }

  // ---------------------------------------------------- submissions (gate)

  async assertCanSubmit(campaign: Campaign, creatorUserId: string): Promise<void> {
    const participation = await this.prisma.perkParticipation.findUnique({
      where: { campaignId_creatorUserId: { campaignId: campaign.id, creatorUserId } },
    });
    if (!participation || participation.status === 'RELEASED') {
      throw new ConflictException(
        participation?.releaseReason === 'HOLD_EXPIRED'
          ? 'Your 7 days to post ran out and your spot was released.'
          : 'Tap Participate to hold a spot before submitting.',
      );
    }
    if (participation.status !== 'HOLDING') {
      throw new ConflictException('You already submitted a post for this campaign.');
    }
    if (participation.deadlineAt && participation.deadlineAt <= new Date()) {
      throw new ConflictException('Your 7 days to post ran out and your spot was released.');
    }
  }

  async onSubmitted(tx: Prisma.TransactionClient, submission: Submission): Promise<void> {
    const { count } = await tx.perkParticipation.updateMany({
      where: {
        campaignId: submission.campaignId,
        creatorUserId: submission.creatorUserId,
        status: 'HOLDING',
        deadlineAt: { gt: new Date() },
      },
      data: { status: 'SUBMITTED', submissionId: submission.id, deadlineAt: null },
    });
    if (count === 0) {
      // The hold lapsed between the check and the write: undo the submission.
      throw new ConflictException('Your 7 days to post ran out and your spot was released.');
    }
  }

  async assertCanResubmit(submission: Submission): Promise<void> {
    const participation = await this.prisma.perkParticipation.findUnique({
      where: {
        campaignId_creatorUserId: {
          campaignId: submission.campaignId,
          creatorUserId: submission.creatorUserId,
        },
      },
    });
    if (
      participation?.status !== 'NEEDS_CHANGES' ||
      (participation.deadlineAt && participation.deadlineAt <= new Date())
    ) {
      throw new ConflictException('Your 3 days to resubmit ran out and your spot was released.');
    }
  }

  async onResubmitted(tx: Prisma.TransactionClient, submission: Submission): Promise<void> {
    const { count } = await tx.perkParticipation.updateMany({
      where: {
        campaignId: submission.campaignId,
        creatorUserId: submission.creatorUserId,
        status: 'NEEDS_CHANGES',
        deadlineAt: { gt: new Date() },
      },
      data: { status: 'SUBMITTED', deadlineAt: null },
    });
    if (count === 0) {
      throw new ConflictException('Your 3 days to resubmit ran out and your spot was released.');
    }
  }

  // -------------------------------------------------------------- reviews

  /** Moves the participation on after the company (or an admin) reviews the post. */
  async onReviewed(submission: Submission, decision: ReviewDecision): Promise<void> {
    const participation = await this.prisma.perkParticipation.findUnique({
      where: {
        campaignId_creatorUserId: {
          campaignId: submission.campaignId,
          creatorUserId: submission.creatorUserId,
        },
      },
    });
    if (!participation) return; // A Cash campaign.

    if (decision === 'CHANGES_REQUESTED') {
      await this.prisma.perkParticipation.updateMany({
        where: { id: participation.id, status: 'SUBMITTED' },
        data: {
          status: 'NEEDS_CHANGES',
          deadlineAt: resubmitDeadline(new Date()),
          reminderSentAt: null,
        },
      });
      return;
    }
    if (decision === 'REJECTED') {
      if (participation.status !== 'RELEASED' && participation.status !== 'REWARDED') {
        await this.release(participation, participation.status, 'REJECTED');
      }
      return;
    }
    await this.approve(participation);
  }

  /** Called after an approval once the post's views were read, to issue a waiting voucher. */
  async recheckViews(submissionId: string): Promise<void> {
    const participation = await this.prisma.perkParticipation.findFirst({
      where: { submissionId, status: 'AWAITING_VIEWS' },
    });
    if (participation) {
      await this.approve(participation);
    }
  }

  private async approve(participation: PerkParticipation): Promise<void> {
    const campaign = await this.campaigns.requirePerkCampaign(participation.campaignId);
    let current = participation;
    if (current.status === 'RELEASED') {
      // An admin approved an appeal after the spot was given back: take one again.
      const reserved = await this.prisma.$transaction(async (tx) => {
        if (!(await this.campaigns.reserveSpot(tx, campaign.id))) return false;
        await tx.perkParticipation.update({
          where: { id: current.id },
          data: { status: 'SUBMITTED', releasedAt: null, releaseReason: null, deadlineAt: null },
        });
        return true;
      });
      if (!reserved) {
        this.logger.warn(`Approved ${current.id} but no spot is left on ${campaign.id}.`);
        return;
      }
      current = await this.prisma.perkParticipation.findUniqueOrThrow({
        where: { id: current.id },
      });
    }
    if (current.status !== 'SUBMITTED' && current.status !== 'AWAITING_VIEWS') return;

    const minViews = campaign.perk.minViews;
    const views = minViews
      ? ((await this.metrics.latestViewsByCreator(campaign.id)).get(current.creatorUserId) ?? 0)
      : 0;
    if (minViews && views < minViews) {
      await this.prisma.perkParticipation.updateMany({
        where: { id: current.id, status: 'SUBMITTED' },
        data: { status: 'AWAITING_VIEWS' },
      });
      return;
    }
    await this.issueVoucher(current, campaign);
  }

  private async issueVoucher(
    participation: PerkParticipation,
    campaign: PerkCampaign,
  ): Promise<void> {
    const timezone = campaign.store?.timezone ?? 'UTC';
    const voucher = await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.perkParticipation.updateMany({
        where: { id: participation.id, status: { in: ['SUBMITTED', 'AWAITING_VIEWS'] } },
        data: { status: 'REWARDED', deadlineAt: null },
      });
      if (count === 0) return null;
      return this.vouchers.issueInTx(tx, {
        participationId: participation.id,
        campaignId: campaign.id,
        organizationId: campaign.organizationId,
        creatorUserId: participation.creatorUserId,
        perkTitle: campaign.perk.title,
        expiresAt: endOfDayIn(campaign.perk.redeemBy, timezone),
      });
    });
    if (!voucher) return;
    await this.notifications.notify({
      userId: participation.creatorUserId,
      type: 'PERK_VOUCHER_ISSUED',
      title: 'Your perk is ready',
      body: `${campaign.perk.title} at ${campaign.organization.name}. Use it on your next visit.`,
      link: AppPaths.creatorVoucher(voucher.id),
    });
  }

  // ----------------------------------------------------------- scheduled

  /** Gives back the spots of creators who missed their deadline to submit or resubmit. */
  async releaseOverdue(now: Date = new Date()): Promise<number> {
    const overdue = await this.prisma.perkParticipation.findMany({
      where: { status: { in: ['HOLDING', 'NEEDS_CHANGES'] }, deadlineAt: { lte: now } },
      take: BATCH,
    });
    let released = 0;
    for (const participation of overdue) {
      const reason = DEADLINE_RELEASES[participation.status];
      if (reason && (await this.release(participation, participation.status, reason, now))) {
        released += 1;
      }
    }
    return released;
  }

  /** One reminder when a deadline to submit or resubmit is less than a day away. */
  async remindDeadlines(now: Date = new Date()): Promise<number> {
    const soon = await this.prisma.perkParticipation.findMany({
      where: {
        status: { in: ['HOLDING', 'NEEDS_CHANGES'] },
        reminderSentAt: null,
        deadlineAt: { gt: now, lte: new Date(now.getTime() + REMINDER_BEFORE_MS) },
      },
      take: BATCH,
    });
    const campaigns = await this.campaignsById(
      soon.map((participation) => participation.campaignId),
    );
    let sent = 0;
    for (const participation of soon) {
      const { count } = await this.prisma.perkParticipation.updateMany({
        where: { id: participation.id, reminderSentAt: null },
        data: { reminderSentAt: now },
      });
      if (count === 0) continue;
      sent += 1;
      const title = campaigns.get(participation.campaignId)?.title ?? 'your campaign';
      await this.notifications.notify({
        userId: participation.creatorUserId,
        type: 'PERK_DEADLINE_REMINDER',
        title: participation.status === 'HOLDING' ? 'Last day to post' : 'Last day to resubmit',
        body: `Submit your post for "${title}" in the next 24 hours or your spot is released.`,
        link: AppPaths.creatorCampaign(participation.campaignId),
      });
    }
    return sent;
  }

  /**
   * Issues vouchers whose posts have now reached the campaign's minimum views, and
   * releases those still short of it once the redeem-by day has passed.
   */
  async settleAwaitingViews(now: Date = new Date()): Promise<number> {
    const waiting = await this.prisma.perkParticipation.findMany({
      where: { status: 'AWAITING_VIEWS' },
      take: BATCH,
    });
    let issued = 0;
    const byCampaign = new Map<string, PerkParticipation[]>();
    for (const participation of waiting) {
      byCampaign.set(participation.campaignId, [
        ...(byCampaign.get(participation.campaignId) ?? []),
        participation,
      ]);
    }
    for (const [campaignId, participations] of byCampaign) {
      const campaign = await this.campaigns.requirePerkCampaign(campaignId);
      const views = await this.metrics.latestViewsByCreator(campaignId);
      const minViews = campaign.perk.minViews ?? 0;
      const lastDay = endOfDayIn(campaign.perk.redeemBy, campaign.store?.timezone ?? 'UTC');
      for (const participation of participations) {
        if ((views.get(participation.creatorUserId) ?? 0) >= minViews) {
          await this.issueVoucher(participation, campaign);
          issued += 1;
        } else if (lastDay <= now) {
          await this.release(participation, 'AWAITING_VIEWS', 'VIEWS_NOT_REACHED', now);
        }
      }
    }
    return issued;
  }

  // ---------------------------------------------------------------- reads

  async listMine(creatorUserId: string): Promise<MyParticipationView[]> {
    const participations = await this.prisma.perkParticipation.findMany({
      where: { creatorUserId },
      include: { voucher: { select: { id: true, status: true } } },
      orderBy: { joinedAt: 'desc' },
    });
    const campaigns = await this.campaignsById(participations.map((p) => p.campaignId));
    return participations.flatMap((participation) => {
      const campaign = campaigns.get(participation.campaignId);
      return campaign ? [this.toMyView(participation, campaign, participation.voucher)] : [];
    });
  }

  async getMine(campaignId: string, creatorUserId: string): Promise<MyParticipationView> {
    const participation = await this.requireOwn(campaignId, creatorUserId);
    const [campaign] = await this.campaigns.findManyWithBrand([campaignId]);
    const voucher = await this.prisma.perkVoucher.findUnique({
      where: { participationId: participation.id },
      select: { id: true, status: true },
    });
    return this.toMyView(participation, campaign, voucher);
  }

  /** Participants and perk counts on the company's campaign page (P19). */
  async listForCampaign(
    campaignId: string,
    requesterId: string,
  ): Promise<CampaignParticipantsView> {
    const campaign = await this.campaigns.requirePerkCampaign(campaignId);
    await this.organizations.assertMember(campaign.organizationId, requesterId);
    const participations = await this.prisma.perkParticipation.findMany({
      where: { campaignId, status: { not: 'RELEASED' } },
      include: { voucher: { select: { status: true } } },
      orderBy: { joinedAt: 'desc' },
    });
    const creators = await this.profiles.summariesByUserIds(
      participations.map((participation) => participation.creatorUserId),
    );
    const now = new Date();
    return {
      quantity: campaign.perk.quantity,
      claimed: campaign.perk.reservedCount,
      rewarded: participations.filter((p) => p.status === 'REWARDED').length,
      redeemed: participations.filter((p) => p.voucher?.status === 'REDEEMED').length,
      participants: participations.map((participation) => {
        const creator = creators.get(participation.creatorUserId);
        return {
          id: participation.id,
          creatorUserId: participation.creatorUserId,
          creator: creator
            ? {
                displayName: creator.displayName,
                username: creator.username,
                avatarUrl: creator.avatarUrl,
              }
            : null,
          status: participation.status,
          joinedAt: participation.joinedAt.toISOString(),
          deadlineAt: participation.deadlineAt?.toISOString() ?? null,
          daysLeft: daysLeft(participation.deadlineAt, now),
          submissionId: participation.submissionId,
          voucherStatus: participation.voucher?.status ?? null,
        };
      }),
    };
  }

  // -------------------------------------------------------------- helpers

  /**
   * Gives a participation's spot back, provided it is still in `from` (so a scheduled
   * pass and a creator's action can't both release it). Returns whether it did.
   */
  private async release(
    participation: PerkParticipation,
    from: PerkParticipationStatus,
    reason: PerkReleaseReason,
    now: Date = new Date(),
  ): Promise<boolean> {
    const released = await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.perkParticipation.updateMany({
        where: { id: participation.id, status: from },
        data: {
          status: 'RELEASED',
          releaseReason: reason,
          releasedAt: now,
          deadlineAt: null,
        },
      });
      if (count === 0) return false;
      await this.campaigns.releaseSpot(tx, participation.campaignId);
      return true;
    });
    if (released && (reason === 'HOLD_EXPIRED' || reason === 'RESUBMIT_EXPIRED')) {
      await this.tellCreatorSpotReleased(participation, reason);
    }
    return released;
  }

  private async tellCreatorSpotReleased(
    participation: PerkParticipation,
    reason: PerkReleaseReason,
  ): Promise<void> {
    const [campaign] = await this.campaigns.findManyWithBrand([participation.campaignId]);
    const title = campaign?.title ?? 'a campaign';
    const canRejoin = reason === 'HOLD_EXPIRED' && participation.attempt < MAX_JOIN_ATTEMPTS;
    await this.notifications.notify({
      userId: participation.creatorUserId,
      type: 'PERK_SPOT_RELEASED',
      title: 'Your spot was released',
      body:
        reason === 'HOLD_EXPIRED'
          ? `Your 7 days to post for "${title}" ran out.${canRejoin ? ' You can join once more while spots are open.' : ''}`
          : `Your 3 days to resubmit for "${title}" ran out.`,
      link: AppPaths.creatorCampaign(participation.campaignId),
    });
  }

  private async tellStoreAboutJoin(campaign: PerkCampaign, creatorUserId: string): Promise<void> {
    try {
      const summaries = await this.profiles.summariesByUserIds([creatorUserId]);
      const creator = summaries.get(creatorUserId);
      const who = creator ? `@${creator.username}` : 'A creator';
      await this.vouchers.tellBrandTeam(campaign.organizationId, {
        type: 'PERK_PARTICIPANT_JOINED',
        title: `New participant: ${who}`,
        body: `${campaign.title} · 7 days to visit & post.`,
        link: AppPaths.brandCampaign(campaign.id),
      });
    } catch (error) {
      // The creator has joined either way; a missed notification is logged.
      this.logger.error(`Telling the store about a join on ${campaign.id}: ${String(error)}`);
    }
  }

  private async requireOwn(campaignId: string, creatorUserId: string): Promise<PerkParticipation> {
    const participation = await this.prisma.perkParticipation.findUnique({
      where: { campaignId_creatorUserId: { campaignId, creatorUserId } },
    });
    if (!participation) {
      throw new NotFoundException('You have not joined this campaign.');
    }
    if (participation.creatorUserId !== creatorUserId) {
      throw new ForbiddenException();
    }
    return participation;
  }

  private async campaignsById(ids: string[]): Promise<Map<string, CampaignWithBrand>> {
    const campaigns = await this.campaigns.findManyWithBrand([...new Set(ids)]);
    return new Map(campaigns.map((campaign) => [campaign.id, campaign]));
  }

  private toMyView(
    participation: PerkParticipation,
    campaign: CampaignWithBrand,
    voucher: { id: string; status: PerkVoucherStatus } | null,
  ): MyParticipationView {
    const spotsOpen = campaign.perk ? campaign.perk.reservedCount < campaign.perk.quantity : false;
    return {
      id: participation.id,
      status: participation.status,
      attempt: participation.attempt,
      canRejoin:
        participation.status === 'RELEASED' &&
        participation.releaseReason !== null &&
        REJOINABLE_REASONS.has(participation.releaseReason) &&
        participation.attempt < MAX_JOIN_ATTEMPTS &&
        campaign.status === 'PUBLISHED' &&
        spotsOpen,
      joinedAt: participation.joinedAt.toISOString(),
      deadlineAt: participation.deadlineAt?.toISOString() ?? null,
      daysLeft: daysLeft(participation.deadlineAt),
      releaseReason: participation.releaseReason,
      submissionId: participation.submissionId,
      voucher,
      campaign,
    };
  }
}
