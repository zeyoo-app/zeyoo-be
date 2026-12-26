import { ConflictException, Injectable, Logger } from '@nestjs/common';
import { MetricSource, SocialPlatform } from '@prisma/client';
import { CampaignService } from '@modules/campaigns/campaigns.public';
import { OrganizationService } from '@modules/iam/iam.public';
import {
  countViews,
  MetricService,
  MetricsUnavailableError,
  PlatformMetricsService,
} from '@modules/social/social.public';
import { ParticipationService } from '@modules/perks/perks.public';
import { ReviewService, SubmissionService } from '@modules/submissions/submissions.public';
import { EarningsSettlementService, PayoutQuote } from './earnings-settlement.service';
import { SubmissionSyncResult, ViewTrackingService } from './view-tracking.service';

/** One channel's views as the brand sees them before deciding. */
export interface PreviewPost {
  platform: SocialPlatform;
  /** Null for views entered against an uploaded video with no post. */
  url: string | null;
  /** Null when the platform couldn't be read and nothing was recorded before. */
  views: number | null;
  /** The views that count toward pay, after paid views and repeat viewers are taken out. */
  countedViews: number | null;
  /** 'LIVE' was read from the platform just now; otherwise where the last recorded count came from. */
  source: 'LIVE' | MetricSource | null;
  capturedAt: Date | null;
  /** Why the platform couldn't be read live, when it couldn't. */
  unavailableMessage: string | null;
}

export interface PayoutPreview {
  submissionId: string;
  posts: PreviewPost[];
  totalViews: number;
  /** What the quote pays on. */
  totalCountedViews: number;
  quote: PayoutQuote;
}

export interface ApprovalResult {
  submissionId: string;
  results: SubmissionSyncResult[];
  currencyCode: string;
  /** Credited to this creator by the approval. */
  paidNowMinor: number;
  views: number;
  /** The approval stands but paying failed; the brand can pay from the submission. */
  payoutDeferred: boolean;
  /** Perk campaigns: approval issues a voucher (now, or once the post reaches its views). */
  reward: 'CASH' | 'PERK';
}

/**
 * The only way creators get paid, always by the brand: before deciding, the brand sees
 * every channel's current views and exactly what approving would pay; approving reads
 * the views for the record and pays that creator. Views gained afterwards are paid only
 * when the brand pays for them, seeing the amount first the same way.
 */
@Injectable()
export class ApprovalPayoutService {
  private readonly logger = new Logger(ApprovalPayoutService.name);

  constructor(
    private readonly campaigns: CampaignService,
    private readonly organizations: OrganizationService,
    private readonly submissions: SubmissionService,
    private readonly reviews: ReviewService,
    private readonly metrics: MetricService,
    private readonly platformMetrics: PlatformMetricsService,
    private readonly settlement: EarningsSettlementService,
    private readonly tracking: ViewTrackingService,
    private readonly participations: ParticipationService,
  ) {}

  /**
   * Reads each post live without recording it, so nothing counts toward earnings
   * until the brand approves. A channel that can't be read shows its last recorded count.
   */
  async preview(submissionId: string, requesterId: string): Promise<PayoutPreview> {
    const submission = await this.submissions.withLatestLink(submissionId);
    const campaign = await this.campaigns.requireCampaign(submission.campaignId);
    await this.organizations.assertMember(campaign.organizationId, requesterId);
    if (campaign.kind !== 'CASH') {
      throw new ConflictException('Perk campaigns reward creators with a perk, not cash.');
    }

    const recorded = await this.metrics.latestByPlatformForCreator(
      campaign.id,
      submission.creatorUserId,
      submissionId,
    );
    const posts: PreviewPost[] = [];
    for (const post of submission.posts) {
      const last = recorded.get(post.platform);
      const fallback = {
        platform: post.platform,
        url: post.url,
        views: last?.views ?? null,
        countedViews: last ? (last.countedViews ?? last.views) : null,
        source: last?.source ?? null,
        capturedAt: last?.capturedAt ?? null,
      };
      try {
        const { metrics } = await this.platformMetrics.fetchForPost(
          post.url,
          submission.creatorUserId,
        );
        posts.push({
          ...fallback,
          views: metrics.views,
          countedViews: countViews(metrics).countedViews,
          source: 'LIVE',
          capturedAt: metrics.capturedAt,
          unavailableMessage: null,
        });
      } catch (error) {
        if (!(error instanceof MetricsUnavailableError)) throw error;
        posts.push({ ...fallback, unavailableMessage: error.message });
      }
    }
    // Views typed in for an upload without posts still count, as they do in settlement.
    const listed = new Set(posts.map((post) => post.platform));
    for (const [platform, reading] of recorded) {
      if (listed.has(platform)) continue;
      posts.push({
        platform,
        url: null,
        views: reading.views,
        countedViews: reading.countedViews ?? reading.views,
        source: reading.source,
        capturedAt: reading.capturedAt,
        unavailableMessage: null,
      });
    }

    const totalViews = posts.reduce((total, post) => total + (post.views ?? 0), 0);
    const totalCountedViews = posts.reduce((total, post) => total + (post.countedViews ?? 0), 0);
    return {
      submissionId,
      posts,
      totalViews,
      totalCountedViews,
      quote: await this.settlement.quote(
        campaign,
        submission.creatorUserId,
        totalCountedViews,
        submissionId,
      ),
    };
  }

  /** Approves, records the views as they stand, and pays the creator for them. */
  async approveAndPay(
    submissionId: string,
    requesterId: string,
    note?: string,
  ): Promise<ApprovalResult> {
    await this.reviews.review(submissionId, requesterId, { decision: 'APPROVED', note });
    const submission = await this.submissions.withLatestLink(submissionId);
    const campaign = await this.campaigns.requireCampaign(submission.campaignId);
    if (campaign.kind === 'PERK') {
      return this.recordForPerk(submissionId, requesterId, campaign.currencyCode);
    }
    return this.recordAndPay(submissionId, requesterId);
  }

  /**
   * Approves a clip that passed every check, for a campaign with auto-approve on, and pays
   * for its views like any approval. Checked by the clipping module, which calls this.
   */
  async approveAutomatically(submissionId: string): Promise<void> {
    await this.reviews.approveAutomatically(submissionId);
    await this.recordAndPay(submissionId, null);
  }

  /**
   * A Perk approval pays nothing. The review already issued the voucher, or is waiting
   * for the post's minimum views; reading the views now lets that happen straight away.
   */
  private async recordForPerk(
    submissionId: string,
    requesterId: string,
    currencyCode: string,
  ): Promise<ApprovalResult> {
    let results: SubmissionSyncResult[] = [];
    try {
      ({ results } = await this.tracking.syncSubmission(submissionId, requesterId));
      await this.participations.recheckViews(submissionId);
    } catch (error) {
      // The approval stands; the scheduled pass reads the views and issues the voucher.
      this.logger.warn(`Reading views for perk ${submissionId} failed: ${String(error)}`);
    }
    return {
      submissionId,
      results,
      currencyCode,
      paidNowMinor: 0,
      views: results.reduce(
        (total, result) =>
          total + (result.outcome.status === 'RECORDED' ? result.outcome.views : 0),
        0,
      ),
      payoutDeferred: false,
      reward: 'PERK',
    };
  }

  /** Pays an approved creator for the views gained since they were last paid. */
  async payForNewViews(submissionId: string, requesterId: string): Promise<ApprovalResult> {
    const submission = await this.submissions.withLatestLink(submissionId);
    const campaign = await this.campaigns.requireCampaign(submission.campaignId);
    await this.organizations.assertMember(campaign.organizationId, requesterId);
    if (campaign.kind !== 'CASH') {
      throw new ConflictException('Perk campaigns reward creators with a perk, not cash.');
    }
    if (submission.status !== 'APPROVED') {
      throw new ConflictException('Only an approved submission can be paid.');
    }
    return this.recordAndPay(submissionId, requesterId);
  }

  // Reads the posts for the record, then pays this one creator — never the others on
  // the campaign, whose new views wait for the brand to pay them too.
  private async recordAndPay(
    submissionId: string,
    requesterId: string | null,
  ): Promise<ApprovalResult> {
    const submission = await this.submissions.withLatestLink(submissionId);
    const campaign = await this.campaigns.requireCampaign(submission.campaignId);
    try {
      const { results } = await (requesterId
        ? this.tracking.syncSubmission(submissionId, requesterId)
        : this.tracking.readSubmissionNow(submissionId));
      const paid = await this.settlement.payCreator(campaign, submission.creatorUserId);
      return {
        submissionId,
        results,
        currencyCode: campaign.currencyCode,
        paidNowMinor: paid.creditedNowMinor,
        views: paid.views,
        payoutDeferred: false,
        reward: 'CASH',
      };
    } catch (error) {
      // An approval is already saved; the brand can pay from the submission later.
      this.logger.error(`Paying for ${submissionId} failed: ${String(error)}`);
      return {
        submissionId,
        results: [],
        currencyCode: campaign.currencyCode,
        paidNowMinor: 0,
        views: 0,
        payoutDeferred: true,
        reward: 'CASH',
      };
    }
  }
}
