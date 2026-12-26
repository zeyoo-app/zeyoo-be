import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Badge, CreatorLevel, CreatorStanding, Prisma } from '@prisma/client';
import { PrismaService } from '@platform/database/prisma.service';
import { AppPaths } from '@platform/links';
import { NotificationService } from '@modules/notifications/notifications.public';
import { ReviewService } from '@modules/submissions/submissions.public';
import { levelForXp, levelRank } from '../domain/levels';
import { LEVEL_NAMES } from '../domain/level-names';
import { DAY_MS } from '../domain/periods';
import {
  BadgeFacts,
  badgeFacts,
  CreatorActivity,
  currentStreak,
  ScoredSubmission,
  XpAward,
  xpAwardsFor,
} from '../domain/scoring';

/** News older than this is recorded but not announced (e.g. the first run over old work). */
const ANNOUNCE_WITHIN_MS = 2 * DAY_MS;

type Tx = Prisma.TransactionClient;

interface SyncOutcome {
  standing: CreatorStanding;
  levelBefore: CreatorLevel;
  newBadges: Badge[];
  invitedToProgram: boolean;
  /** Something that just happened earned XP, so its results are worth announcing. */
  recent: boolean;
}

/**
 * Keeps each creator's XP, level, streak and badges in step with their verified work. It
 * works out what the work earns from the records themselves and adds the missing ledger
 * rows, so it can run any number of times, catches up on anything missed, and takes back
 * the XP of a post once fraud is confirmed or a dispute about it is lost.
 */
@Injectable()
export class ScoringService implements OnModuleInit {
  private readonly logger = new Logger(ScoringService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationService,
    private readonly reviews: ReviewService,
  ) {}

  onModuleInit(): void {
    this.reviews.onReviewed(async (submission, decision) => {
      if (decision === 'APPROVED') await this.sync(submission.creatorUserId);
    });
  }

  /** Brings one creator up to date and tells them about a new level or badge. */
  async sync(userId: string, now = new Date()): Promise<CreatorStanding> {
    const outcome = await this.prisma.$transaction(async (tx) => {
      // One pass per creator at a time, so two never work from the same totals.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`xp:${userId}`}))`;
      return this.syncIn(tx, userId, now);
    });
    if (outcome.recent) await this.announce(userId, outcome);
    return outcome.standing;
  }

  /** Brings every creator whose work changed since `since` up to date (all when null). */
  async syncChanged(since: Date | null, now = new Date()): Promise<number> {
    const userIds = await this.changedCreators(since ?? new Date(0));
    for (const userId of userIds) {
      try {
        await this.sync(userId, now);
      } catch (error) {
        this.logger.error(`Could not score creator ${userId}: ${String(error)}`);
      }
    }
    return userIds.length;
  }

  /** Adds XP that does not come from the creator's own work: a challenge prize. */
  async awardPrizeXp(userId: string, challengeId: string, points: number): Promise<void> {
    if (points <= 0) return;
    await this.prisma.xpEvent.createMany({
      data: [
        {
          userId,
          points,
          source: 'CHALLENGE_PRIZE',
          referenceId: `${challengeId}:${userId}`,
          earnedAt: new Date(),
        },
      ],
      skipDuplicates: true,
    });
    await this.sync(userId);
  }

  private async syncIn(tx: Tx, userId: string, now: Date): Promise<SyncOutcome> {
    const activity = await this.activityOf(tx, userId);
    const recent = await this.updateLedger(tx, activity, now);
    const before = await tx.creatorStanding.findUnique({ where: { userId } });
    const total = await tx.xpEvent.aggregate({ _sum: { points: true }, where: { userId } });
    const xp = Math.max(0, total._sum.points ?? 0);
    const level = levelForXp(xp);
    const streak = currentStreak(activity, now);
    const invitedToProgram = level === 'ICON' && !before?.programInvitedAt;
    const values = {
      xp,
      level,
      streakWeeks: streak.weeks,
      streakWeekStart: streak.weekStart,
      syncedAt: now,
      ...(invitedToProgram ? { programInvitedAt: now } : {}),
    };
    const standing = await tx.creatorStanding.upsert({
      where: { userId },
      create: { userId, ...values },
      update: values,
    });
    return {
      standing,
      levelBefore: before?.level ?? 'STARTER',
      newBadges: await this.updateBadges(tx, userId, badgeFacts(activity)),
      invitedToProgram,
      recent,
    };
  }

  /** Adds missing rows and reversals. True when something recent earned XP. */
  private async updateLedger(tx: Tx, activity: CreatorActivity, now: Date): Promise<boolean> {
    const { userId } = activity;
    const awards = xpAwardsFor(activity);
    const existing = await tx.xpEvent.findMany({ where: { userId } });
    const keyOf = (row: Pick<XpAward, 'source' | 'referenceId'>): string =>
      `${row.source}:${row.referenceId}`;
    const known = new Set(existing.map(keyOf));
    const missing = awards.filter((award) => !known.has(keyOf(award)));
    if (missing.length > 0) {
      await tx.xpEvent.createMany({
        data: missing.map((award) => ({ userId, ...award })),
        skipDuplicates: true,
      });
    }

    const voidSubmissions = new Set(
      activity.submissions.filter((submission) => submission.void).map(({ id }) => id),
    );
    const voidVouchers = new Set(
      activity.vouchers.filter((voucher) => voucher.void).map(({ id }) => id),
    );
    const earned = new Set(awards.map(keyOf));
    const reversed = new Set(
      existing.filter((row) => row.source === 'REVERSAL').map((row) => row.referenceId),
    );
    const takeBack = existing.filter(
      (row) =>
        !reversed.has(row.id) &&
        ((row.submissionId !== null &&
          row.source !== 'REVERSAL' &&
          voidSubmissions.has(row.submissionId)) ||
          (row.source === 'VOUCHER_REDEEMED' && voidVouchers.has(row.referenceId)) ||
          // The week's only approvals were taken back, so its streak bonus goes too.
          (row.source === 'WEEKLY_STREAK' && !earned.has(keyOf(row)))),
    );
    if (takeBack.length > 0) {
      await tx.xpEvent.createMany({
        data: takeBack.map((row) => ({
          userId,
          source: 'REVERSAL' as const,
          referenceId: row.id,
          points: -row.points,
          campaignId: row.campaignId,
          submissionId: row.submissionId,
          categoryId: row.categoryId,
          earnedAt: row.earnedAt,
        })),
        skipDuplicates: true,
      });
    }
    return [...missing, ...existing.filter((row) => row.source === 'CHALLENGE_PRIZE')].some(
      (row) => now.getTime() - row.earnedAt.getTime() < ANNOUNCE_WITHIN_MS,
    );
  }

  /** Awards automatic badges now deserved, and removes ones earned by work taken back. */
  private async updateBadges(tx: Tx, userId: string, facts: BadgeFacts): Promise<Badge[]> {
    const [badges, held] = await Promise.all([
      tx.badge.findMany({ where: { rule: { not: 'MANUAL' } } }),
      tx.creatorBadge.findMany({ where: { userId } }),
    ]);
    const heldIds = new Set(held.map((award) => award.badgeId));
    const deserves = (badge: Badge): boolean =>
      badge.rule !== 'MANUAL' && facts[badge.rule] >= badge.threshold;
    const earned = badges.filter((b) => b.active && !heldIds.has(b.id) && deserves(b));
    if (earned.length > 0) {
      await tx.creatorBadge.createMany({
        data: earned.map((badge) => ({ badgeId: badge.id, userId })),
        skipDuplicates: true,
      });
    }
    const lost = badges.filter((badge) => heldIds.has(badge.id) && !deserves(badge));
    if (lost.length > 0) {
      await tx.creatorBadge.deleteMany({
        where: {
          userId,
          badgeId: { in: lost.map((badge) => badge.id) },
          challengeId: null,
          awardedByStaffId: null,
        },
      });
    }
    return earned;
  }

  private async activityOf(tx: Tx, userId: string): Promise<CreatorActivity> {
    const [submissions, vouchers, profile, confirmedFraud] = await Promise.all([
      tx.submission.findMany({
        where: { creatorUserId: userId, reviews: { some: { decision: 'APPROVED' } } },
        include: {
          reviews: { orderBy: { createdAt: 'asc' } },
          campaign: { select: { categoryId: true } },
        },
      }),
      tx.perkVoucher.findMany({ where: { creatorUserId: userId, status: 'REDEEMED' } }),
      tx.creatorProfile.findUnique({ where: { userId }, include: { socialAccounts: true } }),
      tx.fraudCase.findMany({
        where: { creatorUserId: userId, status: 'RESOLVED' },
        select: { campaignId: true },
      }),
    ]);
    const fraudCampaigns = new Set(confirmedFraud.map((fraudCase) => fraudCase.campaignId));
    const ids = submissions.map((submission) => submission.id);
    const [lost, readings, voucherCampaigns] = await Promise.all([
      lostDisputes(tx, userId, ids),
      latestPlatformViews(tx, { submissionId: { in: ids } }),
      tx.campaign.findMany({
        where: { id: { in: vouchers.map((voucher) => voucher.campaignId) } },
        select: { id: true, categoryId: true },
      }),
    ]);
    // A clipper is approved for a campaign once, on their first approved clip.
    const firstClip = new Map<string, number>();
    for (const { campaignId, slot, status } of submissions) {
      if (status !== 'APPROVED') continue;
      firstClip.set(campaignId, Math.min(slot, firstClip.get(campaignId) ?? slot));
    }
    const categories = new Map(voucherCampaigns.map(({ id, categoryId }) => [id, categoryId]));
    return {
      userId,
      submissions: submissions.map((submission): ScoredSubmission => {
        const approval = submission.reviews.find((review) => review.decision === 'APPROVED')!;
        const reading = readings.get(submission.id);
        return {
          id: submission.id,
          campaignId: submission.campaignId,
          categoryId: submission.campaign.categoryId,
          approvedAt: approval.createdAt,
          clean: !submission.reviews.some((review) => review.decision === 'CHANGES_REQUESTED'),
          extraClip: submission.slot !== (firstClip.get(submission.campaignId) ?? submission.slot),
          verifiedViews: reading?.views ?? 0,
          viewsReadAt: reading?.readAt ?? null,
          void:
            submission.status !== 'APPROVED' ||
            fraudCampaigns.has(submission.campaignId) ||
            lost.has(submission.id),
        };
      }),
      vouchers: vouchers.map((voucher) => ({
        id: voucher.id,
        campaignId: voucher.campaignId,
        categoryId: categories.get(voucher.campaignId) ?? null,
        redeemedAt: voucher.redeemedAt ?? voucher.updatedAt,
        void: fraudCampaigns.has(voucher.campaignId),
      })),
      identityVerifiedAt:
        profile?.verificationStatus === 'VERIFIED'
          ? (profile.verificationReviewedAt ?? profile.updatedAt)
          : null,
      // A typed-in handle is only a claim; signing in to the platform proves it.
      socialAccounts: (profile?.socialAccounts ?? [])
        .filter((account) => account.verifiedAt !== null)
        .map(({ platform, verifiedAt }) => ({ platform, connectedAt: verifiedAt! })),
    };
  }

  private async changedCreators(since: Date): Promise<string[]> {
    // Columns hold UTC without a zone; a Date parameter would be shifted by the session's.
    const from = since.toISOString();
    const rows = await this.prisma.$queryRaw<{ userId: string }[]>`
      SELECT DISTINCT changed."userId" FROM (
        SELECT s."creatorUserId" AS "userId" FROM submissions s WHERE s."updatedAt" >= ${from}::timestamp
        UNION SELECT m."creatorUserId" FROM social_metric_snapshots m
          WHERE m."capturedAt" >= ${from}::timestamp AND m.source = 'PLATFORM_API'
        UNION SELECT f."creatorUserId" FROM fraud_cases f WHERE f."updatedAt" >= ${from}::timestamp
        UNION SELECT v."creatorUserId" FROM perk_vouchers v WHERE v."redeemedAt" >= ${from}::timestamp
        UNION SELECT p."userId" FROM creator_profiles p WHERE p."updatedAt" >= ${from}::timestamp
        UNION SELECT p."userId" FROM creator_social_accounts a
          JOIN creator_profiles p ON p.id = a."creatorProfileId" WHERE a."updatedAt" >= ${from}::timestamp
        UNION SELECT s."creatorUserId" FROM disputes d
          JOIN submissions s ON s.id = d."subjectId" WHERE d."updatedAt" >= ${from}::timestamp
        -- A streak ends by a week passing, not by anything happening.
        UNION SELECT c."userId" FROM creator_standings c
          WHERE c."streakWeeks" > 0 AND c."streakWeekStart" < now() AT TIME ZONE 'UTC' - interval '14 days'
      ) changed
      JOIN iam_users u ON u.id = changed."userId"
      WHERE u.type = 'CREATOR' AND u.status <> 'DELETED'`;
    return rows.map((row) => row.userId);
  }

  private async announce(userId: string, outcome: SyncOutcome): Promise<void> {
    const { standing, levelBefore, newBadges, invitedToProgram } = outcome;
    const link = AppPaths.creatorProgress;
    for (const badge of newBadges) {
      await this.notifications.notify({
        userId,
        type: 'BADGE_EARNED',
        title: `New badge: ${badge.nameEn}`,
        body: badge.descriptionEn,
        ar: { title: `شارة جديدة: ${badge.nameAr}`, body: badge.descriptionAr },
        link,
      });
    }
    if (levelRank(standing.level) > levelRank(levelBefore)) {
      const name = LEVEL_NAMES[standing.level];
      await this.notifications.notify({
        userId,
        type: 'LEVEL_UP',
        title: `You reached ${name.en}`,
        body: name.unlocksEn,
        ar: { title: `وصلت إلى مستوى ${name.ar}`, body: name.unlocksAr },
        link,
      });
    }
    if (invitedToProgram) {
      await this.notifications.notify({
        userId,
        type: 'CREATOR_PROGRAM_INVITE',
        title: 'You are invited to the Zeyoo creator programme',
        body: 'Icon creators can join the programme. Open your progress page to accept.',
        ar: {
          title: 'أنت مدعو إلى برنامج زيو لصنّاع المحتوى',
          body: 'يمكن لصنّاع المحتوى من مستوى أيقونة الانضمام. افتح صفحة تقدّمك للقبول.',
        },
        link,
      });
    }
  }
}

/** Submissions whose dispute went against the creator, whoever opened it. */
export async function lostDisputes(
  tx: Tx,
  creatorUserId: string | null,
  submissionIds: string[],
): Promise<Set<string>> {
  if (submissionIds.length === 0) return new Set();
  const [disputes, submissions] = await Promise.all([
    tx.dispute.findMany({
      where: {
        subjectType: 'SUBMISSION',
        subjectId: { in: submissionIds },
        status: { in: ['RESOLVED', 'REJECTED'] },
      },
      select: { subjectId: true, openedByUserId: true, status: true },
    }),
    creatorUserId
      ? Promise.resolve([])
      : tx.submission.findMany({
          where: { id: { in: submissionIds } },
          select: { id: true, creatorUserId: true },
        }),
  ]);
  const owners = new Map(submissions.map((row) => [row.id, row.creatorUserId]));
  return new Set(
    disputes
      .filter((dispute) => {
        const owner = creatorUserId ?? owners.get(dispute.subjectId!);
        // RESOLVED means the person who opened it won; REJECTED means they lost.
        return dispute.openedByUserId === owner
          ? dispute.status === 'REJECTED'
          : dispute.status === 'RESOLVED';
      })
      .map((dispute) => dispute.subjectId!),
  );
}

/**
 * Each submission's counted views from its latest platform reads, over all its posts.
 * Views someone typed in are never used.
 */
export async function latestPlatformViews(
  tx: Tx,
  where: Prisma.MetricSnapshotWhereInput,
): Promise<Map<string, { views: number; readAt: Date }>> {
  const latest = await tx.metricSnapshot.findMany({
    where: { ...where, source: 'PLATFORM_API' },
    orderBy: { capturedAt: 'desc' },
    distinct: ['submissionId', 'platform'],
    select: { submissionId: true, views: true, countedViews: true, capturedAt: true },
  });
  const totals = new Map<string, { views: number; readAt: Date }>();
  for (const { submissionId, views, countedViews, capturedAt } of latest) {
    if (!submissionId) continue;
    const current = totals.get(submissionId);
    totals.set(submissionId, {
      views: (current?.views ?? 0) + (countedViews ?? views),
      readAt: current && current.readAt > capturedAt ? current.readAt : capturedAt,
    });
  }
  return totals;
}
