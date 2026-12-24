import { ForbiddenException, Injectable } from '@nestjs/common';
import { Campaign, ClipCheck, SocialPlatform, SubmissionStatus } from '@prisma/client';
import { PrismaService } from '@platform/database/prisma.service';
import { CampaignService } from '@modules/campaigns/campaigns.public';
import { CreatorProfileService, CreatorSummary } from '@modules/creators/creators.public';
import { OrganizationService } from '@modules/iam/iam.public';
import { EarningsSettlementService } from '@modules/payments/payments.public';
import { MetricService } from '@modules/social/social.public';
import { requiredTags } from '../domain/post-caption';
import { ClipCheckService } from './clip-check.service';
import { ClipAllowance, FindClipsService } from './find-clips.service';
import { LicenceService } from './licence.service';

export interface ClipTermsView {
  currencyCode: string;
  ratePerThousandMinor: number;
  minViewsPerClip: number;
  maxPerClipMinor: number | null;
  maxPerClipperMinor: number | null;
  requiredTags: string[];
  autoApprove: boolean;
  postingOpensAt: Date;
  postingClosesAt: Date;
}

/** A submitted clip with where it stands: its checks, its views and what it has earned. */
export interface SubmittedClip {
  submissionId: string;
  creatorUserId: string;
  /** Who made it, for the brand; null for the clipper's own list. */
  creator: { displayName: string; username: string | null; avatarUrl: string | null } | null;
  status: SubmissionStatus;
  submittedAt: Date;
  title: string | null;
  /** The clip's own file, to watch beside the post. */
  videoUrl: string | null;
  posts: { platform: SocialPlatform; url: string }[];
  check: Pick<ClipCheck, 'duplicate' | 'caption' | 'missingTags' | 'flags' | 'checkedAt'> | null;
  /** The brand's last note, e.g. what to change. */
  note: string | null;
  /** Approved by the auto-approve rule. */
  automatic: boolean;
  views: number;
  countedViews: number;
  /** Views still needed before it earns; zero once past the minimum. */
  viewsToGo: number;
  /** By this clip's own views; the cap per clipper and the budget can pay less in all. */
  earnedMinor: number;
}

export interface ClipperView {
  terms: ClipTermsView;
  licence: { agreed: boolean; agreedAt: Date | null };
  allowance: ClipAllowance;
  clips: SubmittedClip[];
}

/** Clipping campaigns as the two sides see them. */
@Injectable()
export class ProgrammeService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly campaigns: CampaignService,
    private readonly organizations: OrganizationService,
    private readonly licences: LicenceService,
    private readonly findClips: FindClipsService,
    private readonly checks: ClipCheckService,
    private readonly metrics: MetricService,
    private readonly settlement: EarningsSettlementService,
    private readonly profiles: CreatorProfileService,
  ) {}

  async forClipper(campaignId: string, creatorUserId: string): Promise<ClipperView> {
    await this.campaigns.getById(campaignId, creatorUserId);
    const campaign = await this.checks.requireProgramme(campaignId);
    const [licence, allowance, clips] = await Promise.all([
      this.licences.find(campaignId, creatorUserId),
      this.findClips.allowance(creatorUserId),
      this.submitted(campaign, creatorUserId),
    ]);
    return {
      terms: termsOf(campaign),
      licence: { agreed: licence !== null, agreedAt: licence?.agreedAt ?? null },
      allowance,
      clips,
    };
  }

  /** Every clip sent in, for the brand's team to review. */
  async forBrand(campaignId: string, requesterId: string): Promise<SubmittedClip[]> {
    const campaign = await this.checks.requireProgramme(campaignId);
    if (!(await this.organizations.isMember(campaign.organizationId, requesterId))) {
      throw new ForbiddenException('You do not have access to this campaign.');
    }
    return this.submitted(campaign);
  }

  private async submitted(campaign: Campaign, creatorUserId?: string): Promise<SubmittedClip[]> {
    const [submissions, checks, clips, views, earned] = await Promise.all([
      this.prisma.submission.findMany({
        where: { campaignId: campaign.id, ...(creatorUserId ? { creatorUserId } : {}) },
        include: {
          revisions: { orderBy: { createdAt: 'desc' }, take: 1, include: { posts: true } },
          reviews: { orderBy: { createdAt: 'desc' }, take: 1 },
        },
        orderBy: { createdAt: 'desc' },
      }),
      this.checks.forCampaign(campaign.id, creatorUserId),
      this.prisma.clip.findMany({
        where: { campaignId: campaign.id, submissionId: { not: null } },
        select: { submissionId: true, title: true, exportUrl: true },
      }),
      this.metrics.latestViewsBySubmission(campaign.id),
      this.settlement.clipEarnings(campaign),
    ]);
    const creators = creatorUserId
      ? null
      : await this.profiles.summariesByUserIds([
          ...new Set(submissions.map((submission) => submission.creatorUserId)),
        ]);
    const checkOf = new Map(checks.map((check) => [check.submissionId, check]));
    const clipOf = new Map(clips.map((clip) => [clip.submissionId, clip]));
    return submissions.map((submission) => {
      const check = checkOf.get(submission.id);
      const clip = clipOf.get(submission.id);
      const revision = submission.revisions[0];
      const review = submission.reviews[0];
      const seen = views.get(submission.id) ?? { views: 0, countedViews: 0 };
      return {
        submissionId: submission.id,
        creatorUserId: submission.creatorUserId,
        creator: toCreator(creators?.get(submission.creatorUserId)),
        status: submission.status,
        submittedAt: submission.createdAt,
        title: clip?.title ?? null,
        videoUrl:
          clip?.exportUrl ?? (revision?.contentType === 'UPLOAD' ? revision.contentUrl : null),
        posts: (revision?.posts ?? []).map(({ platform, url }) => ({ platform, url })),
        check: check
          ? {
              duplicate: check.duplicate,
              caption: check.caption,
              missingTags: check.missingTags,
              flags: check.flags,
              checkedAt: check.checkedAt,
            }
          : null,
        note: review?.note ?? null,
        automatic: review?.automatic ?? false,
        ...seen,
        viewsToGo: Math.max(0, (campaign.minViewsPerClip ?? 0) - seen.countedViews),
        earnedMinor: earned.get(submission.id) ?? 0,
      };
    });
  }
}

function termsOf(campaign: Campaign): ClipTermsView {
  return {
    currencyCode: campaign.currencyCode,
    ratePerThousandMinor: campaign.rewardAmount ?? 0,
    minViewsPerClip: campaign.minViewsPerClip ?? 0,
    maxPerClipMinor: campaign.maxRewardPerClipAmount,
    maxPerClipperMinor: campaign.maxRewardPerCreatorAmount,
    requiredTags: requiredTags(campaign),
    autoApprove: campaign.autoApproveClips,
    postingOpensAt: campaign.postingOpensAt ?? campaign.startDate,
    postingClosesAt: campaign.postingClosesAt ?? campaign.endDate,
  };
}

function toCreator(summary: CreatorSummary | undefined): SubmittedClip['creator'] {
  if (!summary) return null;
  const { displayName, username, avatarUrl } = summary;
  return { displayName, username, avatarUrl };
}
