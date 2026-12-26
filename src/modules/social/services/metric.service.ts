import { ConflictException, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import {
  CampaignContentType,
  MetricSnapshot,
  MetricSource,
  Prisma,
  SocialPlatform,
  TrackedPost,
  ViewExclusionReason,
} from '@prisma/client';
import { countViews } from '../domain/counted-views';
import { freezeAt, isDueToFreeze, nextReadAt } from '../domain/read-cadence';
import { UnifiedPostMetrics } from '../domain/unified-metrics';
import { PrismaService } from '@platform/database/prisma.service';
import { CampaignService } from '@modules/campaigns/campaigns.public';
import { OrganizationService } from '@modules/iam/iam.public';
import { IngestMetricsDto } from '../dto/ingest-metrics.dto';

export interface EngagementReading {
  views: number;
  likes: number;
  comments: number;
  shares: number;
}

/** One read of a post with the signals the risk rules use, oldest first in a history. */
export interface PostReadingRecord {
  views: number;
  likes: number;
  comments: number;
  shares: number;
  capturedAt: Date;
  avgWatchSeconds: number | null;
  viewsByCountry: Record<string, number> | null;
}

/** One post's raw and counted views, and why the difference was left out. */
export interface PostCountedViews {
  submissionId: string | null;
  platform: SocialPlatform;
  views: number;
  countedViews: number;
  exclusions: { reason: ViewExclusionReason; views: number }[];
  source: MetricSource;
  capturedAt: Date;
  /** When counted views stop changing; earnings on this post are final from then. */
  freezesAt: Date | null;
  frozenAt: Date | null;
  nextReadAt: Date | null;
}

/** Where a creator's posts on one campaign stand: raw and counted totals, and finality. */
export interface CampaignViewTotals {
  views: number;
  countedViews: number;
  /** Every tracked post's counted views are frozen, so earnings are final. */
  final: boolean;
  /** The latest date any of the posts freezes; null when none is tracked yet. */
  finalAt: Date | null;
}

export interface SnapshotReading {
  campaignId: string;
  creatorUserId: string;
  submissionId: string;
  platform: SocialPlatform;
  source: MetricSource;
  metrics: UnifiedPostMetrics;
}

@Injectable()
export class MetricService implements OnModuleInit {
  private readonly logger = new Logger(MetricService.name);
  private readonly recordedListeners: ((snapshot: MetricSnapshot) => Promise<void>)[] = [];

  constructor(
    private readonly prisma: PrismaService,
    private readonly campaigns: CampaignService,
    private readonly organizations: OrganizationService,
  ) {}

  onModuleInit(): void {
    // Counted views freeze when a campaign closes, so its earnings become final.
    this.campaigns.onClosed((campaign) => this.freezeCampaign(campaign.id));
  }

  // Stands in for the scheduled social-platform poller: records one metric
  // snapshot for a creator on a campaign. Restricted to the campaign's org.
  async ingest(
    campaignId: string,
    requesterId: string,
    dto: IngestMetricsDto,
  ): Promise<MetricSnapshot> {
    const campaign = await this.campaigns.requireCampaign(campaignId);
    await this.organizations.assertMember(campaign.organizationId, requesterId);
    assertManualEntryAllowed(campaign.contentType);
    // A typed-in count carries no signals to filter on, so all of it counts.
    return this.prisma.metricSnapshot.create({
      data: { campaignId, ...dto, countedViews: dto.views },
    });
  }

  // Records one reading of a submission's post, with its counted views and the reason
  // for every excluded view. Counts a platform does not report are stored as 0, matching
  // the snapshot columns; signals it does not report stay null.
  async recordSnapshot(reading: SnapshotReading): Promise<MetricSnapshot> {
    const { metrics } = reading;
    const { countedViews, exclusions } = countViews(metrics);
    const snapshot = await this.prisma.metricSnapshot.create({
      data: {
        campaignId: reading.campaignId,
        creatorUserId: reading.creatorUserId,
        submissionId: reading.submissionId,
        platform: reading.platform,
        source: reading.source,
        views: metrics.views,
        likes: metrics.likes ?? 0,
        comments: metrics.comments ?? 0,
        shares: metrics.shares ?? 0,
        capturedAt: metrics.capturedAt,
        reach: metrics.reach ?? null,
        paidViews: metrics.paidViews ?? null,
        avgWatchSeconds: metrics.avgWatchSeconds ?? null,
        viewsByCountry: metrics.viewsByCountry ?? Prisma.DbNull,
        countedViews,
        exclusions: { create: exclusions },
      },
    });
    await this.trackRead(reading, metrics.publishedAt ?? null, metrics.caption ?? null);
    // The reading is stored either way; a follow-up that fails is logged, not surfaced.
    for (const listener of this.recordedListeners) {
      try {
        await listener(snapshot);
      } catch (error) {
        this.logger.error(`After recording snapshot ${snapshot.id}: ${String(error)}`);
      }
    }
    return snapshot;
  }

  /** Moves the post's read schedule on from this read, starting it on the first one. */
  private async trackRead(
    reading: SnapshotReading,
    publishedAt: Date | null,
    caption: string | null,
  ): Promise<void> {
    const readAt = reading.metrics.capturedAt;
    const key = { submissionId: reading.submissionId, platform: reading.platform };
    const existing = await this.prisma.trackedPost.findUnique({
      where: { submissionId_platform: key },
    });
    // The platform's publish time wins; otherwise the first read stands in for it.
    const postedAt = publishedAt ?? existing?.postedAt ?? readAt;
    await this.prisma.trackedPost.upsert({
      where: { submissionId_platform: key },
      create: {
        ...key,
        campaignId: reading.campaignId,
        creatorUserId: reading.creatorUserId,
        postedAt,
        lastReadAt: readAt,
        nextReadAt: nextReadAt(postedAt, readAt),
        caption,
      },
      update: {
        postedAt,
        lastReadAt: readAt,
        nextReadAt: nextReadAt(postedAt, readAt),
        ...(caption === null ? {} : { caption }),
      },
    });
  }

  /** Whether the post's counted views are frozen, so no further reads are recorded. */
  async isFrozen(submissionId: string, platform: SocialPlatform): Promise<boolean> {
    const tracked = await this.prisma.trackedPost.findUnique({
      where: { submissionId_platform: { submissionId, platform } },
      select: { frozenAt: true },
    });
    return Boolean(tracked?.frozenAt);
  }

  /** Refuses a reading for a post whose counted views are frozen. */
  async assertNotFrozen(submissionId: string, platform: SocialPlatform): Promise<void> {
    if (await this.isFrozen(submissionId, platform)) {
      throw new ConflictException(
        'Views on this post are final: they froze 30 days after posting or when the campaign closed.',
      );
    }
  }

  /**
   * Whether the scheduled pass should read the post now: never read yet, or its next
   * read is due. Frozen posts are never due.
   */
  async isDue(submissionId: string, platform: SocialPlatform, now: Date): Promise<boolean> {
    const tracked = await this.prisma.trackedPost.findUnique({
      where: { submissionId_platform: { submissionId, platform } },
      select: { frozenAt: true, nextReadAt: true },
    });
    if (!tracked) return true;
    return !tracked.frozenAt && tracked.nextReadAt.getTime() <= now.getTime();
  }

  /** Freezes every post that reached 30 days since posting. Returns how many froze. */
  async freezeDuePosts(now: Date): Promise<number> {
    const open = await this.prisma.trackedPost.findMany({
      where: { frozenAt: null },
      select: { submissionId: true, platform: true, postedAt: true },
    });
    const due = open.filter((post) => isDueToFreeze(post.postedAt, now));
    for (const post of due) {
      await this.prisma.trackedPost.update({
        where: {
          submissionId_platform: { submissionId: post.submissionId, platform: post.platform },
        },
        data: { frozenAt: now },
      });
    }
    return due.length;
  }

  /** Freezes every post on a campaign, when it closes. */
  async freezeCampaign(campaignId: string, now = new Date()): Promise<void> {
    await this.prisma.trackedPost.updateMany({
      where: { campaignId, frozenAt: null },
      data: { frozenAt: now },
    });
  }

  /** Every read of one post, oldest first, for the risk rules. */
  async readingsForPost(
    submissionId: string,
    platform: SocialPlatform,
  ): Promise<PostReadingRecord[]> {
    const snapshots = await this.prisma.metricSnapshot.findMany({
      where: { submissionId, platform },
      orderBy: { capturedAt: 'asc' },
    });
    return snapshots.map((snapshot) => ({
      views: snapshot.views,
      likes: snapshot.likes,
      comments: snapshot.comments,
      shares: snapshot.shares,
      capturedAt: snapshot.capturedAt,
      avgWatchSeconds: snapshot.avgWatchSeconds,
      viewsByCountry: asCountryShares(snapshot.viewsByCountry),
    }));
  }

  /** One creator's posts on a campaign: raw vs counted views and the reasons, latest read each. */
  async countedViewsForCreator(
    campaignId: string,
    creatorUserId: string,
  ): Promise<PostCountedViews[]> {
    const [latest, tracked] = await Promise.all([
      this.prisma.metricSnapshot
        .findMany({
          where: { campaignId, creatorUserId },
          orderBy: { capturedAt: 'desc' },
          distinct: ['submissionId', 'platform'],
          include: { exclusions: true },
        })
        .then(onePerPost),
      this.prisma.trackedPost.findMany({ where: { campaignId, creatorUserId } }),
    ]);
    const trackedByPost = new Map(
      tracked.map((post) => [`${post.submissionId}:${post.platform}`, post]),
    );
    return latest.map((snapshot) => {
      const post = trackedByPost.get(`${snapshot.submissionId}:${snapshot.platform}`);
      return {
        submissionId: snapshot.submissionId,
        platform: snapshot.platform,
        views: snapshot.views,
        countedViews: countedOf(snapshot),
        exclusions: snapshot.exclusions.map(({ reason, views }) => ({ reason, views })),
        source: snapshot.source,
        capturedAt: snapshot.capturedAt,
        freezesAt: post ? freezeAt(post.postedAt) : null,
        frozenAt: post?.frozenAt ?? null,
        nextReadAt: post && !post.frozenAt ? post.nextReadAt : null,
      };
    });
  }

  /**
   * Lets another module act on each new reading (fraud re-assesses the creator's risk).
   * A registration hook rather than a dependency, so social stays below fraud.
   */
  onRecorded(listener: (snapshot: MetricSnapshot) => Promise<void>): void {
    this.recordedListeners.push(listener);
  }

  async listForCampaign(campaignId: string, requesterId: string): Promise<MetricSnapshot[]> {
    const campaign = await this.campaigns.requireCampaign(campaignId);
    await this.organizations.assertMember(campaign.organizationId, requesterId);
    return this.prisma.metricSnapshot.findMany({
      where: { campaignId },
      orderBy: { capturedAt: 'desc' },
    });
  }

  // Snapshots are cumulative readings over time, so only each creator's most
  // recent reading per platform counts; summing every snapshot would double-count.
  async latestViewsByCreator(campaignId: string): Promise<Map<string, number>> {
    const latestPerPlatform = await this.latestPosts({ campaignId });
    const viewsByCreator = new Map<string, number>();
    for (const { creatorUserId, views } of latestPerPlatform) {
      viewsByCreator.set(creatorUserId, (viewsByCreator.get(creatorUserId) ?? 0) + views);
    }
    return viewsByCreator;
  }

  // Every engagement count from each creator's most recent readings, for risk checks.
  async latestReadingsByCreator(campaignId: string): Promise<Map<string, EngagementReading>> {
    const latestPerPlatform = await this.latestPosts({ campaignId });
    const readings = new Map<string, EngagementReading>();
    for (const snapshot of latestPerPlatform) {
      const current = readings.get(snapshot.creatorUserId) ?? {
        views: 0,
        likes: 0,
        comments: 0,
        shares: 0,
      };
      readings.set(snapshot.creatorUserId, {
        views: current.views + snapshot.views,
        likes: current.likes + snapshot.likes,
        comments: current.comments + snapshot.comments,
        shares: current.shares + snapshot.shares,
      });
    }
    return readings;
  }

  // Each campaign's most recent reading per platform, summed for one creator.
  async latestViewsByCampaignForCreator(creatorUserId: string): Promise<Map<string, number>> {
    const latestPerPlatform = await this.latestPosts({ creatorUserId });
    const viewsByCampaign = new Map<string, number>();
    for (const { campaignId, views } of latestPerPlatform) {
      viewsByCampaign.set(campaignId, (viewsByCampaign.get(campaignId) ?? 0) + views);
    }
    return viewsByCampaign;
  }

  /** Every post's most recent reading on a campaign, whoever made it. */
  latestPosts(where: { campaignId?: string; creatorUserId?: string }): Promise<MetricSnapshot[]> {
    return this.prisma.metricSnapshot
      .findMany({
        where,
        orderBy: { capturedAt: 'desc' },
        distinct: ['campaignId', 'creatorUserId', 'submissionId', 'platform'],
      })
      .then(onePerPost);
  }

  /** Each submission's raw and counted views, summed over the platforms it was posted on. */
  async latestViewsBySubmission(
    campaignId: string,
  ): Promise<Map<string, { views: number; countedViews: number }>> {
    const totals = new Map<string, { views: number; countedViews: number }>();
    for (const post of await this.latestPosts({ campaignId })) {
      if (!post.submissionId) continue;
      const current = totals.get(post.submissionId) ?? { views: 0, countedViews: 0 };
      totals.set(post.submissionId, {
        views: current.views + post.views,
        countedViews: current.countedViews + countedOf(post),
      });
    }
    return totals;
  }

  /**
   * One creator's most recent reading on each platform they posted on for a campaign. A
   * clipper has many posts there, so callers looking at one of them pass its submission.
   */
  async latestByPlatformForCreator(
    campaignId: string,
    creatorUserId: string,
    submissionId?: string,
  ): Promise<Map<SocialPlatform, MetricSnapshot>> {
    const latestPerPlatform = await this.prisma.metricSnapshot.findMany({
      where: {
        campaignId,
        creatorUserId,
        // Readings from before tracking carry no submission.
        ...(submissionId ? { OR: [{ submissionId }, { submissionId: null }] } : {}),
      },
      orderBy: { capturedAt: 'desc' },
      distinct: ['platform'],
    });
    return new Map(latestPerPlatform.map((snapshot) => [snapshot.platform, snapshot]));
  }

  async totalViewsForCampaign(campaignId: string): Promise<number> {
    const viewsByCreator = await this.latestViewsByCreator(campaignId);
    return [...viewsByCreator.values()].reduce((total, views) => total + views, 0);
  }

  // The payable side of latestViewsByCreator: each creator's counted views per platform.
  async latestCountedViewsByCreator(campaignId: string): Promise<Map<string, number>> {
    const latestPerPlatform = await this.latestPosts({ campaignId });
    const counted = new Map<string, number>();
    for (const snapshot of latestPerPlatform) {
      counted.set(
        snapshot.creatorUserId,
        (counted.get(snapshot.creatorUserId) ?? 0) + countedOf(snapshot),
      );
    }
    return counted;
  }

  /** Raw and counted views per campaign for one creator, and whether each is final. */
  async viewTotalsByCampaignForCreator(
    creatorUserId: string,
  ): Promise<Map<string, CampaignViewTotals>> {
    const [latestPerPlatform, tracked] = await Promise.all([
      this.latestPosts({ creatorUserId }),
      this.prisma.trackedPost.findMany({ where: { creatorUserId } }),
    ]);
    const totals = new Map<string, CampaignViewTotals>();
    for (const snapshot of latestPerPlatform) {
      const current = totals.get(snapshot.campaignId) ?? emptyTotals();
      current.views += snapshot.views;
      current.countedViews += countedOf(snapshot);
      totals.set(snapshot.campaignId, current);
    }
    const postsByCampaign = new Map<string, TrackedPost[]>();
    for (const post of tracked) {
      postsByCampaign.set(post.campaignId, [...(postsByCampaign.get(post.campaignId) ?? []), post]);
    }
    for (const [campaignId, posts] of postsByCampaign) {
      const current = totals.get(campaignId) ?? emptyTotals();
      current.final = posts.every((post) => post.frozenAt !== null);
      current.finalAt = new Date(
        Math.max(...posts.map((post) => (post.frozenAt ?? freezeAt(post.postedAt)).getTime())),
      );
      totals.set(campaignId, current);
    }
    return totals;
  }
}

/**
 * Clipping campaigns pay per view at scale, so their views must come from the platform,
 * where they can be filtered; a typed-in count cannot be checked.
 */
export function assertManualEntryAllowed(contentType: CampaignContentType): void {
  if (contentType === 'CLIPPING') {
    throw new ConflictException(
      'Clipping campaigns only count views read from the platform; they cannot be entered by hand.',
    );
  }
}

/**
 * Given readings newest first, keeps each post's latest. A reading with no submission (typed
 * in before tracking) stands for the creator's posts on that platform only while it is the
 * newest one there, so the same views are never counted twice.
 */
function onePerPost<
  T extends {
    campaignId: string;
    creatorUserId: string;
    submissionId: string | null;
    platform: SocialPlatform;
  },
>(readings: T[]): T[] {
  const untrackedWins = new Map<string, boolean>();
  return readings.filter((reading) => {
    const key = `${reading.campaignId}:${reading.creatorUserId}:${reading.platform}`;
    if (!untrackedWins.has(key)) {
      untrackedWins.set(key, reading.submissionId === null);
      return true;
    }
    return !untrackedWins.get(key) && reading.submissionId !== null;
  });
}

/** Readings from before counted views existed count in full. */
function countedOf(snapshot: { views: number; countedViews: number | null }): number {
  return snapshot.countedViews ?? snapshot.views;
}

function emptyTotals(): CampaignViewTotals {
  return { views: 0, countedViews: 0, final: false, finalAt: null };
}

function asCountryShares(value: Prisma.JsonValue | null): Record<string, number> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const shares: Record<string, number> = {};
  for (const [code, share] of Object.entries(value)) {
    if (typeof share === 'number') shares[code] = share;
  }
  return shares;
}
