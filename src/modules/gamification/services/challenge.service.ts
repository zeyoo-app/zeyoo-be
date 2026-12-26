import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import {
  Badge,
  Challenge,
  ChallengeEntry,
  ChallengeScope,
  ChallengeStatus,
  Prisma,
} from '@prisma/client';
import { CurrencyPolicy } from '@platform/currency';
import { PrismaService } from '@platform/database/prisma.service';
import { AppPaths } from '@platform/links';
import { CampaignService } from '@modules/campaigns/campaigns.public';
import { OrganizationService } from '@modules/iam/iam.public';
import { NotificationService } from '@modules/notifications/notifications.public';
import { PrizePoolService, ViewTrackingService } from '@modules/payments/payments.public';
import { rankScores, splitPrizes } from '../domain/ranking';
import { CampaignChallengeDto, PlatformChallengeDto } from '../dto/gamification.dto';
import { CreatorCardsService } from './creator-cards.service';
import { BOARD_SIZE, BoardRow } from './leaderboard.service';
import { latestPlatformViews, lostDisputes, ScoringService } from './scoring.service';

/** Results are frozen this long after a challenge ends, for the last checks. */
export const REVIEW_MS = 72 * 60 * 60 * 1000;
const POOL_SWEEP_MS = 7 * 24 * 60 * 60 * 1000;
const MINOR_UNITS_PER_MAJOR = 100;

export interface BadgeView {
  id: string;
  key: string;
  nameEn: string;
  nameAr: string;
  descriptionEn: string;
  descriptionAr: string;
  icon: string;
}

export interface ChallengeRow extends BoardRow {
  approvedPosts: number;
  won: boolean;
  prizeMinor: number;
}

export interface ChallengeSummary {
  id: string;
  scope: ChallengeScope;
  status: ChallengeStatus;
  campaignId: string | null;
  titleEn: string;
  titleAr: string | null;
  descriptionEn: string;
  descriptionAr: string | null;
  startsAt: Date;
  endsAt: Date;
  /** When results become final; null until the challenge has ended. */
  reviewEndsAt: Date | null;
  completedAt: Date | null;
  country: string | null;
  categoryId: string | null;
  targetPosts: number | null;
  winnerCount: number | null;
  badge: BadgeView | null;
  prizeXp: number;
  prizePoolMinor: number;
  currencyCode: string;
  /** What each place wins, best first (minor units). */
  prizesMinor: number[];
  prizeSplitBps: number[];
  /** Verified views needed to place; only used by brand challenges. */
  minViews: number;
  refreshedAt: Date | null;
}

export interface ChallengeView extends ChallengeSummary {
  totalCreators: number;
  /** The top 50. */
  rows: ChallengeRow[];
  you: {
    rank: number | null;
    score: number;
    approvedPosts: number;
    /** Off the board while a fraud review about them is open. */
    hidden: boolean;
    won: boolean;
    prizeMinor: number;
  } | null;
}

/** A challenge as staff see it, with what is holding up its prizes. */
export interface AdminChallengeView extends ChallengeSummary {
  createdAt: Date;
  organizationId: string | null;
  campaignTitle: string | null;
  entryCount: number;
  winnerCountSoFar: number;
  /** Creators who would win but have an open HIGH fraud case: prizes wait for it. */
  waitingOnFraudCases: number;
}

type ChallengeWithBadge = Challenge & { badge: Badge | null };

interface EntryScore {
  userId: string;
  score: number;
  approvedPosts: number;
  reachedAt: Date;
}

/**
 * Time-boxed contests: Zeyoo's, ranked by XP earned in the window, and brands', an add-on
 * to a Cash campaign ranked by verified views with a prize pool the brand pays in with the
 * budget. A challenge ends into a 72-hour review; then prizes are credited as earnings and
 * money nobody won goes back.
 */
@Injectable()
export class ChallengeService implements OnModuleInit {
  private readonly logger = new Logger(ChallengeService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly campaigns: CampaignService,
    private readonly organizations: OrganizationService,
    private readonly cards: CreatorCardsService,
    private readonly scoring: ScoringService,
    private readonly prizes: PrizePoolService,
    private readonly tracking: ViewTrackingService,
    private readonly notifications: NotificationService,
    private readonly currencies: CurrencyPolicy,
  ) {}

  onModuleInit(): void {
    this.campaigns.onPublished((campaign) => this.goLive(campaign.id));
    // Closing the campaign ends its challenge; creators keep the prizes they competed for.
    this.campaigns.onClosed(async (campaign) => {
      const challenge = await this.prisma.challenge.findUnique({
        where: { campaignId: campaign.id },
      });
      if (challenge?.status === 'LIVE') await this.end(challenge, new Date());
    });
  }

  // --- Brand challenges ------------------------------------------------------------

  /** Adds a challenge to a draft Cash campaign, or changes it, before it is paid for. */
  async saveForCampaign(
    campaignId: string,
    requesterId: string,
    dto: CampaignChallengeDto,
  ): Promise<ChallengeView> {
    const campaign = await this.campaigns.requireCampaign(campaignId);
    await this.organizations.assertMember(campaign.organizationId, requesterId);
    if (campaign.kind !== 'CASH') {
      throw new ConflictException('Only Cash campaigns can run a challenge.');
    }
    const endsAt = dto.endsAt ?? campaign.endDate;
    if (endsAt > campaign.endDate) {
      throw new BadRequestException('A challenge must end by the time its campaign does.');
    }
    if (endsAt <= new Date()) {
      throw new BadRequestException('The challenge must end in the future.');
    }
    const terms = {
      titleEn: dto.title,
      titleAr: null,
      descriptionEn: dto.description ?? '',
      startsAt: campaign.startDate,
      endsAt,
      prizePoolAmount: dto.prizePoolAmount,
      prizeSplitBps: dto.prizeSplitBps,
      minViews: dto.minViews,
      currencyCode: campaign.currencyCode,
    };
    await this.prisma.$transaction(async (tx) => {
      await this.campaigns.setPrizePool(tx, campaignId, dto.prizePoolAmount);
      await tx.challenge.upsert({
        where: { campaignId },
        create: {
          ...terms,
          campaignId,
          scope: 'CAMPAIGN',
          status: 'DRAFT',
          organizationId: campaign.organizationId,
          createdByUserId: requesterId,
        },
        update: terms,
      });
    });
    return (await this.getForCampaign(campaignId, requesterId))!;
  }

  async removeFromCampaign(campaignId: string, requesterId: string): Promise<void> {
    const campaign = await this.campaigns.requireCampaign(campaignId);
    await this.organizations.assertMember(campaign.organizationId, requesterId);
    await this.prisma.$transaction(async (tx) => {
      // Allowed after the budget is paid too, as long as no prize money came with it.
      const paid = await tx.campaignFunding.aggregate({
        _sum: { prizePoolAmount: true },
        where: { campaignId, status: 'SUCCEEDED' },
      });
      if ((paid._sum.prizePoolAmount ?? 0) > 0 || campaign.status !== 'DRAFT') {
        throw new ConflictException('This campaign is already paid for; its challenge is fixed.');
      }
      await tx.campaign.update({ where: { id: campaignId }, data: { prizePoolAmount: null } });
      await tx.challenge.deleteMany({ where: { campaignId, status: 'DRAFT' } });
    });
  }

  /** The campaign's challenge with its board, for anyone who can see the campaign. */
  async getForCampaign(campaignId: string, viewerId: string): Promise<ChallengeView | null> {
    await this.campaigns.getById(campaignId, viewerId);
    const challenge = await this.prisma.challenge.findUnique({
      where: { campaignId },
      include: { badge: true },
    });
    return challenge ? this.toView(challenge, viewerId) : null;
  }

  // --- Zeyoo challenges ------------------------------------------------------------

  /** Zeyoo challenges a creator can take part in, and those that ended recently. */
  async listForCreator(viewerId: string, now = new Date()): Promise<ChallengeView[]> {
    const profile = await this.prisma.creatorProfile.findUnique({
      where: { userId: viewerId },
      select: { country: true },
    });
    const monthAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    const challenges = await this.prisma.challenge.findMany({
      where: {
        scope: 'PLATFORM',
        OR: [
          { status: { in: ['LIVE', 'REVIEW'] } },
          { status: 'COMPLETED', endsAt: { gte: monthAgo } },
        ],
        AND: {
          OR: [{ country: null }, ...(profile?.country ? [{ country: profile.country }] : [])],
        },
      },
      include: { badge: true },
      orderBy: { endsAt: 'asc' },
    });
    const order: Record<string, number> = { LIVE: 0, REVIEW: 1, COMPLETED: 2 };
    challenges.sort((a, b) => order[a.status] - order[b.status]);
    return Promise.all(challenges.map((challenge) => this.toView(challenge, viewerId)));
  }

  async get(challengeId: string, viewerId: string): Promise<ChallengeView> {
    const challenge = await this.requireChallenge(challengeId);
    if (challenge.campaignId) {
      // Same rule as the campaign it belongs to.
      await this.campaigns.getById(challenge.campaignId, viewerId);
    } else if (challenge.status === 'CANCELLED') {
      throw new NotFoundException('Challenge not found.');
    }
    return this.toView(challenge, viewerId);
  }

  // --- Staff -----------------------------------------------------------------------

  async listForStaff(scope?: ChallengeScope): Promise<AdminChallengeView[]> {
    const challenges = await this.prisma.challenge.findMany({
      where: scope ? { scope } : undefined,
      include: { badge: true, entries: true },
      orderBy: { createdAt: 'desc' },
    });
    const campaigns = await this.campaigns.findManyByIds(
      challenges.flatMap((challenge) => (challenge.campaignId ? [challenge.campaignId] : [])),
    );
    const titles = new Map(campaigns.map((campaign) => [campaign.id, campaign.title]));
    return challenges.map(({ entries, ...challenge }) => ({
      ...toSummary(challenge),
      createdAt: challenge.createdAt,
      organizationId: challenge.organizationId,
      campaignTitle: challenge.campaignId ? (titles.get(challenge.campaignId) ?? null) : null,
      entryCount: entries.length,
      winnerCountSoFar: entries.filter((entry) => entry.won).length,
      waitingOnFraudCases:
        challenge.status === 'REVIEW' ? blockedWinners(challenge, entries).length : 0,
    }));
  }

  async getForStaff(challengeId: string): Promise<ChallengeView> {
    return this.toView(await this.requireChallenge(challengeId), null);
  }

  /** Staff start a Zeyoo challenge. Cash prizes are set aside from Zeyoo's own money. */
  async createPlatform(staffId: string, dto: PlatformChallengeDto): Promise<ChallengeView> {
    if (dto.endsAt <= new Date()) {
      throw new BadRequestException('The challenge must end in the future.');
    }
    if (dto.badgeId) {
      const badge = await this.prisma.badge.findUnique({ where: { id: dto.badgeId } });
      if (!badge) throw new BadRequestException('Unknown badge.');
    }
    const { currencyCode, ...terms } = dto;
    const challenge = await this.prisma.challenge.create({
      data: {
        ...terms,
        currencyCode: this.currencies.resolve(currencyCode),
        scope: 'PLATFORM',
        status: 'LIVE',
        createdByUserId: staffId,
      },
      include: { badge: true },
    });
    await this.prizes.fundByZeyoo(challenge.id, challenge.prizePoolAmount, challenge.currencyCode);
    return this.toView(challenge, null);
  }

  /** Stops a challenge without paying prizes; its prize money goes back to who paid it. */
  async cancel(challengeId: string): Promise<void> {
    const claimed = await this.prisma.challenge.updateMany({
      where: { id: challengeId, status: { in: ['LIVE', 'REVIEW'] } },
      data: { status: 'CANCELLED', completedAt: new Date() },
    });
    if (claimed.count === 0) {
      throw new ConflictException('Only a running challenge can be cancelled.');
    }
    await this.returnUnwon(await this.requireChallenge(challengeId));
  }

  // --- The hourly pass -------------------------------------------------------------

  /** Starts, scores, ends and settles challenges as they come due. */
  async advance(now = new Date()): Promise<void> {
    // Normally done as the campaign publishes; this catches one that was missed.
    const drafts = await this.prisma.challenge.findMany({ where: { status: 'DRAFT' } });
    const published = await this.campaigns.findManyByIds(
      drafts.flatMap((draft) => (draft.campaignId ? [draft.campaignId] : [])),
    );
    for (const campaign of published.filter(({ status }) => status === 'PUBLISHED')) {
      await this.goLive(campaign.id, now);
    }

    const open = await this.prisma.challenge.findMany({
      where: { status: { in: ['LIVE', 'REVIEW'] }, startsAt: { lte: now } },
    });
    for (const challenge of open) {
      // One challenge failing never stops the others.
      try {
        await this.advanceOne(challenge, now);
      } catch (error) {
        this.logger.error(`Challenge ${challenge.id} could not advance: ${String(error)}`);
      }
    }
    await this.sweepPools(now);
  }

  /** Returns prize money still held by a finished challenge, had returning it failed. */
  private async sweepPools(now: Date): Promise<void> {
    const finished = await this.prisma.challenge.findMany({
      where: {
        status: { in: ['COMPLETED', 'CANCELLED'] },
        prizePoolAmount: { gt: 0 },
        completedAt: { gte: new Date(now.getTime() - POOL_SWEEP_MS) },
      },
    });
    for (const challenge of finished) await this.returnUnwon(challenge);
  }

  private async advanceOne(challenge: Challenge, now: Date): Promise<void> {
    if (challenge.status === 'LIVE') {
      if (challenge.endsAt <= now) await this.end(challenge, now);
      else await this.refresh(challenge, now);
      return;
    }
    await this.refresh(challenge, now);
    if (challenge.reviewEndsAt && challenge.reviewEndsAt <= now) await this.settle(challenge, now);
  }

  private async goLive(campaignId: string, now = new Date()): Promise<void> {
    await this.prisma.challenge.updateMany({
      where: { campaignId, status: 'DRAFT' },
      data: { status: 'LIVE', startsAt: now },
    });
  }

  /** Reads views one last time, freezes the scores and starts the review. */
  private async end(challenge: Challenge, now: Date): Promise<void> {
    if (challenge.campaignId) {
      try {
        await this.tracking.readCampaignNow(challenge.campaignId);
      } catch (error) {
        this.logger.warn(`Last view read for challenge ${challenge.id} failed: ${String(error)}`);
      }
    }
    const endsAt = challenge.endsAt < now ? challenge.endsAt : now;
    if (challenge.scope === 'PLATFORM') await this.scoring.syncChanged(challenge.startsAt, now);
    await this.refresh({ ...challenge, endsAt }, now);
    await this.prisma.challenge.updateMany({
      where: { id: challenge.id, status: 'LIVE' },
      data: { status: 'REVIEW', endsAt, reviewEndsAt: new Date(now.getTime() + REVIEW_MS) },
    });
  }

  /** Works the scores and ranks out again; in review only who may be ranked changes. */
  private async refresh(challenge: Challenge, now: Date): Promise<void> {
    const [scores, hidden, previous] = await Promise.all([
      challenge.scope === 'CAMPAIGN' ? this.viewScores(challenge) : this.xpScores(challenge),
      this.cards.hiddenCreatorIds(),
      this.prisma.challengeEntry.findMany({ where: { challengeId: challenge.id } }),
    ]);
    const before = new Map(previous.map((entry) => [entry.userId, entry]));
    const frozen = challenge.status === 'REVIEW';
    const entries = scores
      .filter((entry) => !frozen || before.has(entry.userId))
      .map((entry) => {
        const last = before.get(entry.userId);
        // A brand challenge's views are frozen; XP taken back still lowers a Zeyoo score.
        const kept =
          frozen && last && (challenge.scope === 'CAMPAIGN' || entry.score >= last.score);
        const score = kept ? last.score : entry.score;
        return {
          userId: entry.userId,
          score,
          approvedPosts: kept ? last.approvedPosts : entry.approvedPosts,
          reachedAt: last && last.score === score ? last.reachedAt : entry.reachedAt,
          hidden: hidden.has(entry.userId),
        };
      });
    const ranks = new Map(
      rankScores(entries.filter((entry) => !entry.hidden && qualifies(challenge, entry))).map(
        (entry) => [entry.userId, entry.rank],
      ),
    );
    await this.prisma.$transaction([
      this.prisma.challengeEntry.deleteMany({
        where: { challengeId: challenge.id, userId: { notIn: entries.map((e) => e.userId) } },
      }),
      ...entries.map((entry) => {
        const data = { ...entry, rank: ranks.get(entry.userId) ?? null };
        return this.prisma.challengeEntry.upsert({
          where: { challengeId_userId: { challengeId: challenge.id, userId: entry.userId } },
          create: { ...data, challengeId: challenge.id },
          update: data,
        });
      }),
      this.prisma.challenge.update({ where: { id: challenge.id }, data: { refreshedAt: now } }),
    ]);
  }

  /** Verified views on each creator's approved posts in the campaign. */
  private async viewScores(challenge: Challenge): Promise<EntryScore[]> {
    const campaignId = challenge.campaignId!;
    const [approved, readings, confirmed] = await Promise.all([
      this.prisma.submission.findMany({
        where: { campaignId, status: 'APPROVED' },
        select: { id: true, creatorUserId: true, updatedAt: true },
      }),
      latestPlatformViews(this.prisma, { campaignId }),
      this.prisma.fraudCase.findMany({
        where: { campaignId, status: 'RESOLVED' },
        select: { creatorUserId: true },
      }),
    ]);
    const lost = await lostDisputes(
      this.prisma,
      null,
      approved.map(({ id }) => id),
    );
    const barred = new Set(confirmed.map((fraudCase) => fraudCase.creatorUserId));
    const entries = new Map<string, EntryScore>();
    // A clipper may have many approved clips; the challenge counts them together.
    for (const post of approved) {
      if (barred.has(post.creatorUserId) || lost.has(post.id)) continue;
      const reading = readings.get(post.id);
      const reachedAt = reading?.readAt ?? post.updatedAt;
      const entry = entries.get(post.creatorUserId);
      entries.set(post.creatorUserId, {
        userId: post.creatorUserId,
        score: (entry?.score ?? 0) + (reading?.views ?? 0),
        approvedPosts: (entry?.approvedPosts ?? 0) + 1,
        reachedAt: entry && entry.reachedAt > reachedAt ? entry.reachedAt : reachedAt,
      });
    }
    return [...entries.values()];
  }

  /** XP each creator earned in the window, for the challenge's country and category. */
  private async xpScores(challenge: Challenge): Promise<EntryScore[]> {
    const where: Prisma.XpEventWhereInput = {
      earnedAt: { gte: challenge.startsAt, lt: challenge.endsAt },
      // Prizes from other challenges are winnings, not work.
      source: { not: 'CHALLENGE_PRIZE' },
      ...(challenge.categoryId ? { categoryId: challenge.categoryId } : {}),
    };
    const [totals, approvals, takenBack] = await Promise.all([
      this.prisma.xpEvent.groupBy({
        by: ['userId'],
        where,
        _sum: { points: true },
        _max: { earnedAt: true },
      }),
      this.prisma.xpEvent.findMany({
        where: { ...where, source: 'SUBMISSION_APPROVED' },
        select: { id: true, userId: true },
      }),
      this.prisma.xpEvent.findMany({
        where: { ...where, source: 'REVERSAL' },
        select: { referenceId: true },
      }),
    ]);
    const profiles = await this.prisma.creatorProfile.findMany({
      where: {
        userId: { in: totals.map((row) => row.userId) },
        ...(challenge.country ? { country: challenge.country } : {}),
      },
      select: { userId: true },
    });
    const eligible = new Set(profiles.map((profile) => profile.userId));
    const reversed = new Set(takenBack.map((row) => row.referenceId));
    const posts = new Map<string, number>();
    for (const { id, userId } of approvals) {
      if (!reversed.has(id)) posts.set(userId, (posts.get(userId) ?? 0) + 1);
    }
    return totals
      .filter((row) => eligible.has(row.userId) && (row._sum.points ?? 0) > 0)
      .map((row) => ({
        userId: row.userId,
        score: row._sum.points ?? 0,
        approvedPosts: posts.get(row.userId) ?? 0,
        reachedAt: row._max.earnedAt ?? challenge.startsAt,
      }));
  }

  /** Pays the winners and returns the rest. Safe to run again after a failure. */
  private async settle(challenge: Challenge, now: Date): Promise<void> {
    const entries = await this.prisma.challengeEntry.findMany({
      where: { challengeId: challenge.id },
      orderBy: { rank: 'asc' },
    });
    if (blockedWinners(challenge, entries).length > 0) {
      this.logger.warn(`Challenge ${challenge.id} waits for open fraud cases about its winners.`);
      return;
    }
    for (const { entry, prizeMinor } of winnersOf(challenge, entries)) {
      await this.award(challenge, entry, prizeMinor, now);
    }
    const claimed = await this.prisma.challenge.updateMany({
      where: { id: challenge.id, status: 'REVIEW' },
      data: { status: 'COMPLETED', completedAt: now },
    });
    if (claimed.count === 0) return;
    const returnedMinor = await this.returnUnwon(challenge);
    await this.tellBrand(challenge, returnedMinor);
  }

  private async award(
    challenge: Challenge,
    entry: ChallengeEntry,
    prizeMinor: number,
    now: Date,
  ): Promise<void> {
    if (entry.prizePaidAt) return;
    const { userId } = entry;
    await this.prizes.pay({
      challengeId: challenge.id,
      poolOwnerId: poolOwner(challenge),
      campaignId: challenge.campaignId,
      creatorUserId: userId,
      amountMinor: prizeMinor,
      currencyCode: challenge.currencyCode,
    });
    if (challenge.badgeId) {
      await this.prisma.creatorBadge.createMany({
        data: [{ badgeId: challenge.badgeId, userId, challengeId: challenge.id }],
        skipDuplicates: true,
      });
    }
    await this.scoring.awardPrizeXp(userId, challenge.id, challenge.prizeXp);
    await this.prisma.challengeEntry.update({
      where: { id: entry.id },
      data: {
        won: true,
        prizeAmount: prizeMinor,
        prizeXp: challenge.prizeXp,
        prizePaidAt: now,
      },
    });
    const money = prizeMinor > 0 ? formatMoney(prizeMinor, challenge.currencyCode) : null;
    const titleAr = challenge.titleAr ?? challenge.titleEn;
    await this.notifications.notify({
      userId,
      type: 'CHALLENGE_WON',
      title: `You won: ${challenge.titleEn}`,
      body: money
        ? `Your prize of ${money} was added to your balance.`
        : 'Your prize was added to your profile.',
      ar: {
        title: `لقد فزت: ${titleAr}`,
        body: money ? `أُضيفت جائزتك ${money} إلى رصيدك.` : 'أُضيفت جائزتك إلى ملفك.',
      },
      link: AppPaths.creatorChallenge(challenge.id),
    });
  }

  private returnUnwon(challenge: Challenge): Promise<number> {
    return this.prizes.returnRemainder(
      challenge.id,
      poolOwner(challenge),
      challenge.organizationId,
      challenge.currencyCode,
    );
  }

  private async tellBrand(challenge: Challenge, returnedMinor: number): Promise<void> {
    if (!challenge.campaignId) return;
    const winners = await this.prisma.challengeEntry.count({
      where: { challengeId: challenge.id, won: true },
    });
    const back = returnedMinor > 0 ? formatMoney(returnedMinor, challenge.currencyCode) : null;
    await this.notifications.notify({
      userId: challenge.createdByUserId,
      type: 'CHALLENGE_RESULTS',
      title: `Results are in: ${challenge.titleEn}`,
      body:
        (winners > 0 ? `${winners} winning creators were paid.` : 'No creator qualified.') +
        (back ? ` ${back} of the prize pool is back in your wallet.` : ''),
      ar: {
        title: `ظهرت النتائج: ${challenge.titleAr ?? challenge.titleEn}`,
        body:
          (winners > 0
            ? `عدد الفائزين الذين دُفعت جوائزهم: ${winners}.`
            : 'لم يتأهل أي صانع محتوى.') + (back ? ` عاد ${back} من مبلغ الجوائز إلى محفظتك.` : ''),
      },
      link: AppPaths.brandCampaign(challenge.campaignId),
    });
  }

  // --- Reading ---------------------------------------------------------------------

  private async requireChallenge(challengeId: string): Promise<ChallengeWithBadge> {
    const challenge = await this.prisma.challenge.findUnique({
      where: { id: challengeId },
      include: { badge: true },
    });
    if (!challenge) throw new NotFoundException('Challenge not found.');
    return challenge;
  }

  private async toView(
    challenge: ChallengeWithBadge,
    viewerId: string | null,
  ): Promise<ChallengeView> {
    const challengeId = challenge.id;
    const [top, own, totalCreators] = await Promise.all([
      this.prisma.challengeEntry.findMany({
        where: { challengeId, rank: { not: null } },
        orderBy: { rank: 'asc' },
        take: BOARD_SIZE,
      }),
      viewerId
        ? this.prisma.challengeEntry.findUnique({
            where: { challengeId_userId: { challengeId, userId: viewerId } },
          })
        : null,
      this.prisma.challengeEntry.count({ where: { challengeId, rank: { not: null } } }),
    ]);
    const cards = await this.cards.cards(top.map((entry) => entry.userId));
    return {
      ...toSummary(challenge),
      totalCreators,
      rows: top.flatMap((entry) => {
        const card = cards.get(entry.userId);
        return card
          ? [
              {
                ...card,
                rank: entry.rank!,
                score: entry.score,
                approvedPosts: entry.approvedPosts,
                won: entry.won,
                prizeMinor: entry.prizeAmount,
                isYou: entry.userId === viewerId,
              },
            ]
          : [];
      }),
      you: own
        ? {
            rank: own.rank,
            score: own.score,
            approvedPosts: own.approvedPosts,
            hidden: own.hidden,
            won: own.won,
            prizeMinor: own.prizeAmount,
          }
        : null,
    };
  }
}

function poolOwner(challenge: Challenge): string {
  return challenge.campaignId ?? challenge.id;
}

/** A brand challenge asks for a minimum of verified views before a creator can place. */
function qualifies(challenge: Challenge, entry: { score: number }): boolean {
  return challenge.scope === 'PLATFORM' || entry.score >= challenge.minViews;
}

/** Who wins, from ranked entries, and the cash each gets. */
export function winnersOf<T extends Pick<ChallengeEntry, 'rank' | 'approvedPosts'>>(
  challenge: Challenge,
  entries: T[],
): { entry: T; prizeMinor: number }[] {
  const ranked = entries.filter((entry) => entry.rank !== null).sort((a, b) => a.rank! - b.rank!);
  const cash = splitPrizes(challenge.prizePoolAmount, challenge.prizeSplitBps, ranked.length);
  const places =
    challenge.scope === 'CAMPAIGN'
      ? challenge.prizeSplitBps.length
      : Math.max(
          challenge.winnerCount ?? 0,
          challenge.prizePoolAmount > 0 ? challenge.prizeSplitBps.length : 0,
        );
  return ranked
    .filter(
      (entry) =>
        entry.rank! <= places ||
        (challenge.targetPosts !== null && entry.approvedPosts >= challenge.targetPosts),
    )
    .map((entry) => ({ entry, prizeMinor: cash[entry.rank! - 1] ?? 0 }));
}

/** Hidden creators who would win if their open fraud case were cleared. */
export function blockedWinners(challenge: Challenge, entries: ChallengeEntry[]): ChallengeEntry[] {
  const hidden = entries.filter((entry) => entry.hidden && qualifies(challenge, entry));
  if (hidden.length === 0) return [];
  const asIfCleared = rankScores(entries.filter((entry) => qualifies(challenge, entry)));
  const hiddenIds = new Set(hidden.map((entry) => entry.id));
  return winnersOf(challenge, asIfCleared)
    .map(({ entry }) => entry)
    .filter((entry) => hiddenIds.has(entry.id));
}

function toSummary(challenge: ChallengeWithBadge): ChallengeSummary {
  const { badge } = challenge;
  return {
    id: challenge.id,
    scope: challenge.scope,
    status: challenge.status,
    campaignId: challenge.campaignId,
    titleEn: challenge.titleEn,
    titleAr: challenge.titleAr,
    descriptionEn: challenge.descriptionEn,
    descriptionAr: challenge.descriptionAr,
    startsAt: challenge.startsAt,
    endsAt: challenge.endsAt,
    reviewEndsAt: challenge.reviewEndsAt,
    completedAt: challenge.completedAt,
    country: challenge.country,
    categoryId: challenge.categoryId,
    targetPosts: challenge.targetPosts,
    winnerCount: challenge.winnerCount,
    badge: badge ? toBadgeView(badge) : null,
    prizeXp: challenge.prizeXp,
    prizePoolMinor: challenge.prizePoolAmount,
    currencyCode: challenge.currencyCode,
    prizesMinor:
      challenge.prizePoolAmount > 0
        ? splitPrizes(
            challenge.prizePoolAmount,
            challenge.prizeSplitBps,
            challenge.prizeSplitBps.length,
          )
        : [],
    prizeSplitBps: challenge.prizeSplitBps,
    minViews: challenge.minViews,
    refreshedAt: challenge.refreshedAt,
  };
}

export function toBadgeView(badge: Badge): BadgeView {
  const { id, key, nameEn, nameAr, descriptionEn, descriptionAr, icon } = badge;
  return { id, key, nameEn, nameAr, descriptionEn, descriptionAr, icon };
}

function formatMoney(amountMinor: number, currencyCode: string): string {
  return `${(amountMinor / MINOR_UNITS_PER_MAJOR).toFixed(2)} ${currencyCode}`;
}
