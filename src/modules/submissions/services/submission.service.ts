import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  Campaign,
  Prisma,
  Review,
  SocialPlatform,
  Submission,
  SubmissionContentType,
  SubmissionPost,
  SubmissionRevision,
  SubmissionStatus,
} from '@prisma/client';
import { PrismaService } from '@platform/database/prisma.service';
import { AppPaths } from '@platform/links';
import { ApplicationService } from '@modules/applications/applications.public';
import { CampaignService, isClipProgramme } from '@modules/campaigns/campaigns.public';
import { OrganizationService } from '@modules/iam/iam.public';
import { CreatorProfileService, CreatorSummary } from '@modules/creators/creators.public';
import { UploadsService } from '@modules/media/media.public';
import { NotificationService } from '@modules/notifications/notifications.public';
import { parsePostUrl } from '@modules/social/social.public';
import { SubmitContentDto } from '../dto/submit-content.dto';

export type RevisionWithPosts = SubmissionRevision & { posts: SubmissionPost[] };
export type SubmissionWithRevisions = Submission & { revisions: RevisionWithPosts[] };
export type SubmissionDetail = SubmissionWithRevisions & { reviews: Review[] };

/** A creator's own submission, with the campaign and brand it belongs to for their list. */
export type OwnSubmission = SubmissionWithRevisions & {
  campaign: {
    title: string;
    minViewsPerClip: number | null;
    organization: { name: string; logoUrl: string | null };
  };
};

/** A submission as a brand sees it: who made it, and whether those accounts are verified. */
export type SubmissionForReview = SubmissionWithRevisions & {
  creator: Pick<CreatorSummary, 'displayName' | 'username' | 'avatarUrl'> | null;
  /** Every post is on a platform the creator proved they own by signing in to it. */
  accountVerified: boolean;
  /** The latest posts' platforms the creator has a verified account on. */
  verifiedPlatforms: SocialPlatform[];
};

/** Posts come back in a fixed order (oldest first) so clients list them consistently. */
const REVISIONS_WITH_POSTS = {
  orderBy: { createdAt: 'asc' },
  include: { posts: { orderBy: { createdAt: 'asc' } } },
} as const;

interface PostInput {
  platform: SocialPlatform;
  url: string;
}

/** An approved post as other creators see it on a campaign's community page. */
export interface CommunitySubmission {
  id: string;
  creatorUserId: string;
  creator: Pick<CreatorSummary, 'displayName' | 'username' | 'avatarUrl'> | null;
  posts: { platform: SocialPlatform; url: string }[];
  approvedAt: Date;
}

/**
 * How the perks module takes part in submitting to a Perk campaign, registered at
 * start-up (perks depends on submissions, not the other way round). A creator must hold
 * a spot to submit, and the hold moves on in the same transaction as the submission.
 */
export interface PerkSubmissionGate {
  assertCanSubmit(campaign: Campaign, creatorUserId: string): Promise<void>;
  onSubmitted(tx: Prisma.TransactionClient, submission: Submission): Promise<void>;
  assertCanResubmit(submission: Submission): Promise<void>;
  onResubmitted(tx: Prisma.TransactionClient, submission: Submission): Promise<void>;
}

/**
 * How the clipping module takes part in submitting to a Clipping campaign: the clipper must
 * have agreed to the licence and send the clip itself, which is then checked.
 */
export interface ClipSubmissionGate {
  assertCanSubmit(
    campaign: Campaign,
    creatorUserId: string,
    dto: SubmitContentDto,
    submissionId?: string,
  ): Promise<void>;
  /** Runs with the submission's own transaction, on a first submission and on a revision. */
  onSubmitted(
    tx: Prisma.TransactionClient,
    submission: Submission,
    dto: SubmitContentDto,
  ): Promise<void>;
  startChecks(submission: Submission): Promise<void>;
}

/** Runs after a creator submits content (the Open API sends submission.created). */
export type SubmittedListener = (submission: Submission) => Promise<void>;

@Injectable()
export class SubmissionService {
  private readonly logger = new Logger(SubmissionService.name);
  private perkGate: PerkSubmissionGate | null = null;
  private clipGate: ClipSubmissionGate | null = null;
  private readonly submittedListeners: SubmittedListener[] = [];

  constructor(
    private readonly prisma: PrismaService,
    private readonly campaigns: CampaignService,
    private readonly organizations: OrganizationService,
    private readonly applications: ApplicationService,
    private readonly profiles: CreatorProfileService,
    private readonly uploads: UploadsService,
    private readonly notifications: NotificationService,
  ) {}

  async submit(
    campaignId: string,
    creatorUserId: string,
    dto: SubmitContentDto,
  ): Promise<SubmissionWithRevisions> {
    const campaign = await this.campaigns.requireCampaign(campaignId);
    const clipGate = isClipProgramme(campaign) ? this.requireClipGate() : null;
    if (!clipGate) await this.assertNoExistingSubmission(campaignId, creatorUserId);
    await this.assertUploadIsOwn(creatorUserId, dto);
    await clipGate?.assertCanSubmit(campaign, creatorUserId, dto);
    const perkGate = campaign.kind === 'PERK' ? this.requirePerkGate() : null;
    if (perkGate) {
      // A Perk campaign is joined by tapping Participate, which holds a spot.
      await perkGate.assertCanSubmit(campaign, creatorUserId);
    } else {
      // Submitting is how a creator joins; the brand approves or rejects the content.
      await this.applications.joinBySubmitting(campaignId, creatorUserId, dto.acceptedTerms);
    }
    const slot = clipGate ? await this.nextClipSlot(campaignId, creatorUserId) : 0;
    const created = await this.prisma
      .$transaction(async (tx) => {
        const submission = await tx.submission.create({
          data: {
            campaignId,
            creatorUserId,
            slot,
            revisions: { create: toRevisionData(dto, campaign) },
          },
          include: { revisions: REVISIONS_WITH_POSTS },
        });
        await perkGate?.onSubmitted(tx, submission);
        await clipGate?.onSubmitted(tx, submission, dto);
        return submission;
      })
      .catch((error: unknown) => {
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
          throw new ConflictException('You just sent this in. Refresh to see it.');
        }
        throw error;
      });
    if (clipGate) {
      // The brand hears about a clip once its checks are done, and only if it needs them.
      await clipGate.startChecks(created);
    } else {
      await this.tellBrandTeam(campaignId, creatorUserId, 'submitted content to');
    }
    // The submission is saved either way; a follow-up that fails is logged, not surfaced.
    for (const listener of this.submittedListeners) {
      try {
        await listener(created);
      } catch (error) {
        this.logger.error(`After submission ${created.id}: ${String(error)}`);
      }
    }
    return created;
  }

  /** Lets another module act on a new submission (the Open API's webhooks). */
  onSubmitted(listener: SubmittedListener): void {
    this.submittedListeners.push(listener);
  }

  /** Called once at start-up by the perks module. */
  registerPerkGate(gate: PerkSubmissionGate): void {
    this.perkGate = gate;
  }

  /** Called once at start-up by the clipping module. */
  registerClipGate(gate: ClipSubmissionGate): void {
    this.clipGate = gate;
  }

  private requireClipGate(): ClipSubmissionGate {
    if (!this.clipGate) {
      throw new Error('Clipping campaigns need the clipping module, which is not loaded.');
    }
    return this.clipGate;
  }

  private async nextClipSlot(campaignId: string, creatorUserId: string): Promise<number> {
    const { _max } = await this.prisma.submission.aggregate({
      where: { campaignId, creatorUserId },
      _max: { slot: true },
    });
    return (_max.slot ?? 0) + 1;
  }

  private requirePerkGate(): PerkSubmissionGate {
    if (!this.perkGate) {
      throw new Error('Perk campaigns need the perks module, which is not loaded.');
    }
    return this.perkGate;
  }

  async resubmit(
    submissionId: string,
    creatorUserId: string,
    dto: SubmitContentDto,
  ): Promise<SubmissionWithRevisions> {
    const submission = await this.requireSubmission(submissionId);
    if (submission.creatorUserId !== creatorUserId) {
      throw new ForbiddenException('You can only revise your own submission.');
    }
    if (submission.status !== 'NEEDS_CHANGES') {
      throw new ConflictException('A revision can only be submitted when changes are requested.');
    }
    await this.assertUploadIsOwn(creatorUserId, dto);
    const campaign = await this.campaigns.requireCampaign(submission.campaignId);
    const perkGate = campaign.kind === 'PERK' ? this.requirePerkGate() : null;
    const clipGate = isClipProgramme(campaign) ? this.requireClipGate() : null;
    await clipGate?.assertCanSubmit(campaign, creatorUserId, dto, submission.id);
    // A Perk creator has 3 days from the change request to resubmit.
    await perkGate?.assertCanResubmit(submission);
    const revised = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.submission.update({
        where: { id: submission.id },
        data: { status: 'PENDING', revisions: { create: toRevisionData(dto, campaign) } },
        include: { revisions: REVISIONS_WITH_POSTS },
      });
      await perkGate?.onResubmitted(tx, updated);
      await clipGate?.onSubmitted(tx, updated, dto);
      return updated;
    });
    if (clipGate) {
      await clipGate.startChecks(revised);
    } else {
      await this.tellBrandTeam(submission.campaignId, creatorUserId, 'sent a revision for');
    }
    return revised;
  }

  /** New content to review is news for everyone on the brand's team (contract §1.6). */
  async tellBrandTeam(campaignId: string, creatorUserId: string, action: string): Promise<void> {
    const campaign = await this.campaigns.requireCampaign(campaignId);
    const [summary] = (await this.profiles.summariesByUserIds([creatorUserId])).values();
    const memberIds = await this.organizations.memberUserIds(campaign.organizationId);
    await Promise.all(
      memberIds.map((userId) =>
        this.notifications.notify({
          userId,
          type: 'SUBMISSION_RECEIVED',
          title: 'New submission to review',
          body: `${summary?.displayName ?? 'A creator'} ${action} "${campaign.title}".`,
          link: AppPaths.brandCampaign(campaign.id),
        }),
      ),
    );
  }

  async getById(submissionId: string, requesterId: string): Promise<SubmissionDetail> {
    const submission = await this.prisma.submission.findUnique({
      where: { id: submissionId },
      include: { revisions: REVISIONS_WITH_POSTS, reviews: { orderBy: { createdAt: 'asc' } } },
    });
    if (!submission) {
      throw new NotFoundException('Submission not found.');
    }
    await this.assertCanView(submission, requesterId);
    return submission;
  }

  /**
   * The campaign's approved posts as other creators may see them: who made each and
   * where it was posted, and nothing the brand alone should see (review notes, pending
   * or rejected work, earnings). The caller checks that the requester may view the
   * campaign.
   */
  async approvedForCommunity(campaignId: string): Promise<CommunitySubmission[]> {
    const submissions = await this.prisma.submission.findMany({
      where: { campaignId, status: 'APPROVED' },
      include: { revisions: REVISIONS_WITH_POSTS },
      orderBy: { updatedAt: 'desc' },
    });
    const creators = await this.profiles.summariesByUserIds(
      submissions.map((submission) => submission.creatorUserId),
    );
    return submissions.map((submission) => {
      const creator = creators.get(submission.creatorUserId) ?? null;
      return {
        id: submission.id,
        creatorUserId: submission.creatorUserId,
        creator: creator && toPublicCreator(creator),
        posts: latestPosts(submission).map((post) => ({ platform: post.platform, url: post.url })),
        approvedAt: submission.updatedAt,
      };
    });
  }

  async listForCampaign(campaignId: string, requesterId: string): Promise<SubmissionForReview[]> {
    const campaign = await this.campaigns.requireCampaign(campaignId);
    await this.organizations.assertMember(campaign.organizationId, requesterId);
    const submissions = await this.prisma.submission.findMany({
      where: { campaignId },
      include: {
        revisions: REVISIONS_WITH_POSTS,
        // The latest note explains a change request or rejection on the brand's screens too.
        reviews: {
          orderBy: { createdAt: 'asc' },
          select: { decision: true, note: true, createdAt: true },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
    const creators = await this.profiles.summariesByUserIds(
      submissions.map((submission) => submission.creatorUserId),
    );
    return submissions.map((submission) => {
      const creator = creators.get(submission.creatorUserId) ?? null;
      const verifiedPlatforms = verifiedPlatformsOf(submission, creator);
      const posts = latestPosts(submission);
      return {
        ...submission,
        creator: creator && toPublicCreator(creator),
        accountVerified:
          posts.length > 0 && posts.every((post) => verifiedPlatforms.includes(post.platform)),
        verifiedPlatforms,
      };
    });
  }

  // Reviews come along so the creator sees why changes were requested or it was rejected.
  listOwn(creatorUserId: string): Promise<OwnSubmission[]> {
    return this.prisma.submission.findMany({
      where: { creatorUserId },
      include: {
        revisions: REVISIONS_WITH_POSTS,
        campaign: {
          select: {
            title: true,
            minViewsPerClip: true,
            organization: { select: { name: true, logoUrl: true } },
          },
        },
        // Only what the creator needs: not who on the brand's team reviewed it.
        reviews: {
          orderBy: { createdAt: 'asc' },
          select: { decision: true, note: true, createdAt: true },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  async campaignIdsForCreator(creatorUserId: string): Promise<string[]> {
    const submissions = await this.prisma.submission.findMany({
      where: { creatorUserId },
      select: { campaignId: true },
    });
    return submissions.map((submission) => submission.campaignId);
  }

  async summaryForCampaign(campaignId: string): Promise<{ total: number; approved: number }> {
    const [total, approved] = await Promise.all([
      this.prisma.submission.count({ where: { campaignId } }),
      this.prisma.submission.count({ where: { campaignId, status: 'APPROVED' } }),
    ]);
    return { total, approved };
  }

  /** Approved submissions with the posts their creator most recently submitted. */
  async approvedWithLatestLink(campaignId: string): Promise<SubmissionLink[]> {
    const approved = await this.prisma.submission.findMany({
      where: { campaignId, status: 'APPROVED' },
      select: {
        id: true,
        campaignId: true,
        creatorUserId: true,
        revisions: {
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: LATEST_REVISION_FIELDS,
        },
      },
    });
    return approved.map((submission) => toSubmissionLink(submission));
  }

  async withLatestLink(submissionId: string): Promise<SubmissionLink> {
    const submission = await this.prisma.submission.findUnique({
      where: { id: submissionId },
      select: {
        id: true,
        campaignId: true,
        creatorUserId: true,
        status: true,
        revisions: {
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: LATEST_REVISION_FIELDS,
        },
      },
    });
    if (!submission) {
      throw new NotFoundException('Submission not found.');
    }
    return { ...toSubmissionLink(submission), status: submission.status };
  }

  async approvedCreatorIds(campaignId: string): Promise<string[]> {
    const approved = await this.prisma.submission.findMany({
      where: { campaignId, status: 'APPROVED' },
      select: { creatorUserId: true },
    });
    return approved.map((submission) => submission.creatorUserId);
  }

  async requireSubmission(submissionId: string): Promise<Submission> {
    const submission = await this.prisma.submission.findUnique({ where: { id: submissionId } });
    if (!submission) {
      throw new NotFoundException('Submission not found.');
    }
    return submission;
  }

  private async assertNoExistingSubmission(
    campaignId: string,
    creatorUserId: string,
  ): Promise<void> {
    const existing = await this.prisma.submission.findFirst({
      where: { campaignId, creatorUserId },
      select: { id: true },
    });
    if (existing) {
      throw new ConflictException('A submission already exists; submit a revision instead.');
    }
  }

  private async assertCanView(submission: Submission, requesterId: string): Promise<void> {
    if (submission.creatorUserId === requesterId) {
      return;
    }
    const campaign = await this.campaigns.requireCampaign(submission.campaignId);
    if (!(await this.organizations.isMember(campaign.organizationId, requesterId))) {
      throw new ForbiddenException('You do not have access to this submission.');
    }
  }

  /** An "upload" must be a video this creator uploaded through Zeyoo, not any URL. */
  private async assertUploadIsOwn(creatorUserId: string, dto: SubmitContentDto): Promise<void> {
    if (dto.contentType === 'UPLOAD' && dto.contentUrl) {
      await this.uploads.assertOwnReadyVideo(creatorUserId, dto.contentUrl);
    }
  }
}

/**
 * The revision to store: the posts, and for UPLOAD the video that came with them.
 * `contentUrl` stays filled for clients that read one link: the video, or the first post.
 */
function toRevisionData(
  dto: SubmitContentDto,
  campaign: Campaign,
): {
  contentType: SubmitContentDto['contentType'];
  contentUrl: string;
  note: string | null;
  posts: { create: PostInput[] };
} {
  const posts = resolvePosts(dto, campaign);
  return {
    contentType: dto.contentType,
    contentUrl: dto.contentType === 'LINK' ? posts[0].url : (dto.contentUrl as string),
    note: dto.note ?? null,
    posts: { create: posts },
  };
}

/**
 * The posts of a submission, each on one of the campaign's platforms. A link the
 * views sync recognises must be filed under its own platform; one it can't read (a
 * short link, say) is taken on the creator's word. An older client's single
 * `contentUrl` is filed under its recognised platform, or the campaign's main one.
 */
function resolvePosts(dto: SubmitContentDto, campaign: Campaign): PostInput[] {
  if (!dto.posts) {
    const url = dto.contentUrl as string;
    return [{ platform: parsePostUrl(url)?.platform ?? campaign.platform, url }];
  }
  const allowed = campaignPlatforms(campaign);
  return dto.posts.map((post) => {
    if (!allowed.includes(post.platform)) {
      throw new BadRequestException(
        `This campaign does not include ${PLATFORM_NAMES[post.platform]}.`,
      );
    }
    const recognised = parsePostUrl(post.url)?.platform;
    if (recognised && recognised !== post.platform) {
      throw new BadRequestException(
        `The ${PLATFORM_NAMES[post.platform]} link is a post on ${PLATFORM_NAMES[recognised]}.`,
      );
    }
    return { platform: post.platform, url: post.url.trim() };
  });
}

function campaignPlatforms(campaign: Campaign): SocialPlatform[] {
  return campaign.platforms.length > 0 ? campaign.platforms : [campaign.platform];
}

const PLATFORM_NAMES: Record<SocialPlatform, string> = {
  TIKTOK: 'TikTok',
  INSTAGRAM: 'Instagram',
  SNAPCHAT: 'Snapchat',
  YOUTUBE: 'YouTube',
  X: 'X',
  FACEBOOK: 'Facebook',
};

const LATEST_REVISION_FIELDS = {
  contentType: true,
  posts: { select: { platform: true, url: true }, orderBy: { createdAt: 'asc' } },
} as const;

export interface SubmissionLink {
  submissionId: string;
  campaignId: string;
  creatorUserId: string;
  status?: SubmissionStatus;
  /** Whether the latest revision came with an uploaded video. */
  isUpload: boolean;
  /** The published posts in the latest revision (empty only for an old video-only one). */
  posts: PostInput[];
}

function toSubmissionLink(submission: {
  id: string;
  campaignId: string;
  creatorUserId: string;
  revisions: { contentType: SubmissionContentType; posts: PostInput[] }[];
}): SubmissionLink {
  const latest = submission.revisions[0];
  return {
    submissionId: submission.id,
    campaignId: submission.campaignId,
    creatorUserId: submission.creatorUserId,
    isUpload: latest?.contentType === 'UPLOAD',
    posts: latest?.posts ?? [],
  };
}

function latestPosts(submission: SubmissionWithRevisions): SubmissionPost[] {
  return submission.revisions[submission.revisions.length - 1]?.posts ?? [];
}

function toPublicCreator(
  creator: CreatorSummary,
): Pick<CreatorSummary, 'displayName' | 'username' | 'avatarUrl'> {
  return {
    displayName: creator.displayName,
    username: creator.username,
    avatarUrl: creator.avatarUrl,
  };
}

function verifiedPlatformsOf(
  submission: SubmissionWithRevisions,
  creator: CreatorSummary | null,
): SocialPlatform[] {
  if (!creator) {
    return [];
  }
  return latestPosts(submission)
    .map((post) => post.platform)
    .filter((platform) =>
      creator.accounts.some((account) => account.platform === platform && account.verified),
    );
}
