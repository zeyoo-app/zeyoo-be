import { Campaign, CampaignPerk, MetricSnapshot, Submission } from '@prisma/client';

/**
 * What the Open API returns, field by field. Every response goes through one of these,
 * so an internal column never reaches an integrator by accident; creators are limited
 * to their public profile (no email, phone or payout data, ever).
 */

export interface PublicCampaign {
  id: string;
  object: 'campaign';
  title: string;
  description: string;
  goals: string | null;
  audience: string | null;
  guidelines: string | null;
  hashtags: string[];
  mentions: string[];
  referenceMaterials: unknown;
  coverImageUrl: string | null;
  categoryId: string | null;
  kind: string;
  contentType: string;
  visibility: string;
  status: string;
  platforms: string[];
  startDate: Date;
  endDate: Date;
  currencyCode: string;
  budgetAmount: number | null;
  rewardType: string | null;
  rewardAmount: number | null;
  maxRewardPerCreatorAmount: number | null;
  perk: {
    title: string;
    details: string | null;
    quantity: number;
    claimed: number;
    minViews: number | null;
    redeemBy: Date;
  } | null;
  submissionCount?: number;
  pendingSubmissionCount?: number;
  publishedAt: Date | null;
  closedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

type CampaignInput = Campaign & {
  perk?: CampaignPerk | null;
  submissionCount?: number;
  pendingSubmissionCount?: number;
};

export function toPublicCampaign(campaign: CampaignInput): PublicCampaign {
  const perk = campaign.perk;
  return {
    id: campaign.id,
    object: 'campaign',
    title: campaign.title,
    description: campaign.description,
    goals: campaign.goals,
    audience: campaign.audience,
    guidelines: campaign.guidelines,
    hashtags: campaign.hashtags,
    mentions: campaign.mentions,
    referenceMaterials: campaign.referenceMaterials,
    coverImageUrl: campaign.coverImageUrl,
    categoryId: campaign.categoryId,
    kind: campaign.kind,
    contentType: campaign.contentType,
    visibility: campaign.visibility,
    status: campaign.status,
    platforms: campaign.platforms.length > 0 ? campaign.platforms : [campaign.platform],
    startDate: campaign.startDate,
    endDate: campaign.endDate,
    currencyCode: campaign.currencyCode,
    budgetAmount: campaign.budgetAmount,
    rewardType: campaign.rewardType,
    rewardAmount: campaign.rewardAmount,
    maxRewardPerCreatorAmount: campaign.maxRewardPerCreatorAmount,
    perk: perk
      ? {
          title: perk.title,
          details: perk.details,
          quantity: perk.quantity,
          claimed: perk.reservedCount,
          minViews: perk.minViews,
          redeemBy: perk.redeemBy,
        }
      : null,
    ...(campaign.submissionCount !== undefined
      ? {
          submissionCount: campaign.submissionCount,
          pendingSubmissionCount: campaign.pendingSubmissionCount ?? 0,
        }
      : {}),
    publishedAt: campaign.publishedAt,
    closedAt: campaign.closedAt,
    createdAt: campaign.createdAt,
    updatedAt: campaign.updatedAt,
  };
}

export interface PublicPost {
  platform: string;
  url: string;
}

export interface PublicSubmissionRevision {
  id: string;
  contentType: string;
  contentUrl: string | null;
  note: string | null;
  posts: PublicPost[];
  createdAt: Date;
}

export interface PublicSubmission {
  id: string;
  object: 'submission';
  campaignId: string;
  creatorUserId: string;
  status: string;
  creator: { displayName: string; username: string; avatarUrl: string | null } | null;
  accountVerified?: boolean;
  revisions: PublicSubmissionRevision[];
  reviews?: { decision: string; note: string | null; createdAt: Date }[];
  createdAt: Date;
  updatedAt: Date;
}

interface RevisionInput {
  id: string;
  contentType: string;
  contentUrl?: string | null;
  note?: string | null;
  createdAt: Date;
  posts?: { platform: string; url: string }[];
}

type SubmissionInput = Submission & {
  revisions?: RevisionInput[];
  reviews?: { decision: string; note: string | null; createdAt: Date }[];
  creator?: { displayName: string; username: string; avatarUrl: string | null } | null;
  accountVerified?: boolean;
};

export function toPublicSubmission(submission: SubmissionInput): PublicSubmission {
  return {
    id: submission.id,
    object: 'submission',
    campaignId: submission.campaignId,
    creatorUserId: submission.creatorUserId,
    status: submission.status,
    creator: submission.creator
      ? {
          displayName: submission.creator.displayName,
          username: submission.creator.username,
          avatarUrl: submission.creator.avatarUrl,
        }
      : null,
    ...(submission.accountVerified !== undefined
      ? { accountVerified: submission.accountVerified }
      : {}),
    revisions: (submission.revisions ?? []).map((revision) => ({
      id: revision.id,
      contentType: revision.contentType,
      contentUrl: revision.contentUrl ?? null,
      note: revision.note ?? null,
      posts: (revision.posts ?? []).map((post) => ({ platform: post.platform, url: post.url })),
      createdAt: revision.createdAt,
    })),
    ...(submission.reviews
      ? {
          reviews: submission.reviews.map((review) => ({
            decision: review.decision,
            note: review.note,
            createdAt: review.createdAt,
          })),
        }
      : {}),
    createdAt: submission.createdAt,
    updatedAt: submission.updatedAt,
  };
}

export interface PublicCreator {
  id: string;
  object: 'creator';
  displayName: string;
  username: string;
  avatarUrl: string | null;
  headline: string | null;
  bio: string | null;
  country: string | null;
  verified: boolean;
  accounts: { platform: string; handle: string; verified: boolean }[];
  trackRecord?: { campaignsJoined: number; approvedSubmissions: number; memberSince: Date };
}

interface CreatorInput {
  userId: string;
  displayName: string;
  username: string;
  avatarUrl: string | null;
  headline: string | null;
  bio: string | null;
  country: string | null;
  verificationStatus: string;
  socialAccounts: { platform: string; handle: string; verifiedAt: Date | null }[];
  trackRecord?: { campaignsJoined: number; approvedSubmissions: number; memberSince: Date };
}

export function toPublicCreator(profile: CreatorInput): PublicCreator {
  return {
    id: profile.userId,
    object: 'creator',
    displayName: profile.displayName,
    username: profile.username,
    avatarUrl: profile.avatarUrl,
    headline: profile.headline,
    bio: profile.bio,
    country: profile.country,
    verified: profile.verificationStatus === 'VERIFIED',
    accounts: profile.socialAccounts.map((account) => ({
      platform: account.platform,
      handle: account.handle,
      verified: account.verifiedAt !== null,
    })),
    ...(profile.trackRecord
      ? {
          trackRecord: {
            campaignsJoined: profile.trackRecord.campaignsJoined,
            approvedSubmissions: profile.trackRecord.approvedSubmissions,
            memberSince: profile.trackRecord.memberSince,
          },
        }
      : {}),
  };
}

export function toPublicMetrics(snapshot: MetricSnapshot): Record<string, unknown> {
  return {
    object: 'metrics',
    campaignId: snapshot.campaignId,
    submissionId: snapshot.submissionId,
    creatorUserId: snapshot.creatorUserId,
    platform: snapshot.platform,
    source: snapshot.source,
    views: snapshot.views,
    likes: snapshot.likes,
    comments: snapshot.comments,
    shares: snapshot.shares,
    capturedAt: snapshot.capturedAt,
  };
}
