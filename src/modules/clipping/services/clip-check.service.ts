import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { Campaign, ClipCheck, Prisma, Submission } from '@prisma/client';
import { PrismaService } from '@platform/database/prisma.service';
import { AppPaths } from '@platform/links';
import { CampaignService, isClipProgramme } from '@modules/campaigns/campaigns.public';
import { FraudService } from '@modules/fraud/fraud.public';
import { OrganizationService } from '@modules/iam/iam.public';
import { compareClips, MediaProcessingService, MediaQueue } from '@modules/media/media.public';
import { NotificationService } from '@modules/notifications/notifications.public';
import { ApprovalPayoutService } from '@modules/payments/payments.public';
import {
  MetricService,
  MetricsUnavailableError,
  parsePostUrl,
  PlatformMetricsService,
  UnifiedPostMetrics,
} from '@modules/social/social.public';
import {
  ClipSubmissionGate,
  ReviewService,
  SubmissionLink,
  SubmissionService,
  SubmitContentDto,
} from '@modules/submissions/submissions.public';
import { missingTags } from '../domain/post-caption';
import { LicenceService } from './licence.service';

/** Seconds a post may be longer or shorter than the clip that was checked. */
const LENGTH_TOLERANCE = 3;
/** Anything this long is the raw source, not a clip. */
const MAX_CLIP_SECONDS = 180;
const RAW_SOURCE_SHARE = 0.9;

export type ClipFlag =
  'RAW_SOURCE' | 'LENGTH_MISMATCH' | 'OUTSIDE_WINDOW' | 'UNREADABLE_FILE' | 'LOOKS_ALIKE';

/**
 * What a clip goes through before it earns: it must not copy another clip in the campaign,
 * and its caption must carry the campaign's tags. Clips that pass everything are approved
 * at once when the brand chose that; the rest wait for the brand.
 */
@Injectable()
export class ClipCheckService implements OnModuleInit, ClipSubmissionGate {
  constructor(
    private readonly prisma: PrismaService,
    private readonly campaigns: CampaignService,
    private readonly organizations: OrganizationService,
    private readonly licences: LicenceService,
    private readonly submissions: SubmissionService,
    private readonly reviews: ReviewService,
    private readonly metrics: MetricService,
    private readonly platforms: PlatformMetricsService,
    private readonly processing: MediaProcessingService,
    private readonly queue: MediaQueue,
    private readonly fraud: FraudService,
    private readonly approvals: ApprovalPayoutService,
    private readonly notifications: NotificationService,
  ) {}

  onModuleInit(): void {
    this.submissions.registerClipGate(this);
    this.reviews.registerApprovalGate((submission) => this.assertCanApprove(submission));
    this.metrics.onRecorded((snapshot) => this.recheckCaption(snapshot.submissionId));
    this.queue.register('CHECK_CLIP', {
      run: (submissionId) => this.run(submissionId),
      onFailed: (submissionId) => this.giveUp(submissionId),
    });
  }

  // ---- Submitting ----

  async assertCanSubmit(
    campaign: Campaign,
    creatorUserId: string,
    dto: SubmitContentDto,
    submissionId?: string,
  ): Promise<void> {
    await this.licences.assertActive(campaign, creatorUserId);
    const now = new Date();
    if (campaign.postingOpensAt && now < campaign.postingOpensAt) {
      throw new ConflictException('Posting has not opened for this campaign yet.');
    }
    if (dto.clipId) {
      const clip = await this.prisma.clip.findUnique({ where: { id: dto.clipId } });
      if (!clip || clip.creatorUserId !== creatorUserId || clip.campaignId !== campaign.id) {
        throw new NotFoundException('Clip not found.');
      }
      if (clip.exportStatus !== 'READY') throw new ConflictException('Export the clip first.');
      if (clip.submissionId && clip.submissionId !== submissionId) {
        throw new ConflictException('You already submitted this clip.');
      }
    } else if (dto.contentType !== 'UPLOAD') {
      throw new BadRequestException('Add the clip file, so it can be checked against others.');
    }
    for (const post of dto.posts ?? []) {
      await this.assertNewPost(campaign.id, post.url, submissionId);
    }
  }

  async onSubmitted(
    tx: Prisma.TransactionClient,
    submission: Submission,
    dto: SubmitContentDto,
  ): Promise<void> {
    const asset = dto.clipId
      ? null
      : await tx.mediaAsset.findFirst({
          where: { ownerUserId: submission.creatorUserId, sourceUrl: dto.contentUrl },
          select: { id: true },
        });
    const file = { clipId: dto.clipId ?? null, assetId: asset?.id ?? null };
    // A revision may bring a different clip, so it starts its checks again.
    const fresh = {
      ...file,
      fingerprint: null,
      duplicate: 'PENDING',
      duplicateOfId: null,
      caption: 'PENDING',
      missingTags: [],
      flags: [],
      checkedAt: null,
    } as const;
    await tx.clipCheck.upsert({
      where: { submissionId: submission.id },
      create: {
        submissionId: submission.id,
        campaignId: submission.campaignId,
        creatorUserId: submission.creatorUserId,
        ...file,
      },
      update: { ...fresh, missingTags: [], flags: [] },
    });
    // The clip belongs to this submission now and is kept for good.
    await tx.clip.updateMany({
      where: { submissionId: submission.id, NOT: { id: dto.clipId ?? undefined } },
      data: { submissionId: null },
    });
    if (dto.clipId) {
      await tx.clip.update({
        where: { id: dto.clipId },
        data: { submissionId: submission.id, expiresAt: null },
      });
    }
  }

  startChecks(submission: Submission): Promise<void> {
    return this.queue.add('CHECK_CLIP', submission.id);
  }

  /** The clipper fixed the caption on the platform, or the brand wants a fresh look. */
  async checkAgain(submissionId: string, requesterId: string): Promise<ClipCheck> {
    const submission = await this.submissions.requireSubmission(submissionId);
    if (submission.creatorUserId !== requesterId) {
      const campaign = await this.campaigns.requireCampaign(submission.campaignId);
      if (!(await this.organizations.isMember(campaign.organizationId, requesterId))) {
        throw new ForbiddenException('You do not have access to this submission.');
      }
    }
    if (submission.status !== 'PENDING' && submission.status !== 'APPROVED') {
      throw new ConflictException('Send the clip in again to have it checked.');
    }
    const check = await this.prisma.clipCheck.findUnique({ where: { submissionId } });
    if (!check) throw new NotFoundException('This submission has no clip checks.');
    await this.queue.add('CHECK_CLIP', submissionId);
    return check;
  }

  // ---- Checking ----

  private async run(submissionId: string): Promise<void> {
    const check = await this.prisma.clipCheck.findUnique({ where: { submissionId } });
    if (!check) return;
    // Pending until this run is through: a check of an earlier copy may finish meanwhile and
    // mark this one a duplicate, which the result below must not undo.
    await this.prisma.clipCheck.update({
      where: { submissionId },
      data: { duplicate: 'PENDING', duplicateOfId: null },
    });
    const [campaign, link] = await Promise.all([
      this.campaigns.requireCampaign(check.campaignId),
      this.submissions.withLatestLink(submissionId),
    ]);
    const file = await this.inspectFile(check);
    const flags = new Set<ClipFlag>();
    let duplicateOfId: string | null = null;
    if (file) {
      if (await this.isRawSource(campaign.id, file.durationSeconds)) flags.add('RAW_SOURCE');
      await this.prisma.clipCheck.update({
        where: { submissionId },
        data: { fingerprint: file.fingerprint },
      });
      const copies = await this.compare(submissionId, campaign, file.fingerprint);
      duplicateOfId = copies.originalId;
      if (copies.alike) flags.add('LOOKS_ALIKE');
    }

    const posts = await this.readPosts(link);
    for (const { metrics } of posts) {
      if (!metrics) continue;
      if (isOutsideWindow(campaign, metrics.publishedAt ?? null)) flags.add('OUTSIDE_WINDOW');
      const length = metrics.durationSeconds ?? null;
      if (file && length !== null && Math.abs(length - file.durationSeconds) > LENGTH_TOLERANCE) {
        flags.add('LENGTH_MISMATCH');
      }
    }
    const caption = captionResult(
      posts.map(({ metrics }) => metrics?.caption ?? null),
      campaign,
    );
    await this.prisma.clipCheck.updateMany({
      where: { submissionId, duplicate: 'PENDING' },
      data: { duplicate: !file ? 'UNKNOWN' : duplicateOfId ? 'FAILED' : 'PASSED', duplicateOfId },
    });
    if (!file) flags.add('UNREADABLE_FILE');
    const updated = await this.prisma.clipCheck.update({
      where: { submissionId },
      data: {
        caption: caption.result,
        missingTags: caption.missing,
        flags: [...flags],
        checkedAt: new Date(),
      },
    });
    await this.decide(campaign, updated, link);
  }

  private async decide(campaign: Campaign, check: ClipCheck, link: SubmissionLink): Promise<void> {
    if (link.status !== 'PENDING') return;
    const failed = check.duplicate === 'FAILED' || check.caption === 'FAILED';
    if (failed) await this.tellClipper(campaign, check);
    const clean =
      check.duplicate === 'PASSED' && check.caption === 'PASSED' && check.flags.length === 0;
    if (clean && campaign.autoApproveClips && campaign.status === 'PUBLISHED') {
      const paused = await this.fraud.pausedCreatorIds(campaign.id);
      if (!paused.has(check.creatorUserId)) {
        await this.approvals.approveAutomatically(check.submissionId);
        return;
      }
    }
    // A clip that failed waits for its clipper; anything else is the brand's to review.
    if (!failed) {
      await this.submissions.tellBrandTeam(campaign.id, check.creatorUserId, 'sent a clip for');
    }
  }

  private async inspectFile(
    check: ClipCheck,
  ): Promise<{ fingerprint: string; durationSeconds: number } | null> {
    if (check.clipId) {
      const clip = await this.prisma.clip.findUnique({ where: { id: check.clipId } });
      return clip?.exportUrl ? this.processing.inspect(clip.exportUrl) : null;
    }
    const asset = check.assetId
      ? await this.prisma.mediaAsset.findUnique({ where: { id: check.assetId } })
      : null;
    return asset ? this.processing.inspect(asset.sourceUrl) : null;
  }

  /**
   * Finds an earlier copy of the clip in the campaign. Whichever was sent in first counts,
   * so if this one is the earlier, the copies already checked become the duplicates.
   */
  private async compare(
    submissionId: string,
    campaign: Campaign,
    fingerprint: string,
  ): Promise<{ originalId: string | null; alike: boolean }> {
    const others = await this.prisma.clipCheck.findMany({
      where: {
        campaignId: campaign.id,
        submissionId: { not: submissionId },
        fingerprint: { not: null },
      },
      select: { submissionId: true, fingerprint: true },
    });
    const likeness = others.map((other) => compareClips(fingerprint, other.fingerprint as string));
    const same = others.filter((_, index) => likeness[index] === 'SAME');
    const alike = likeness.includes('SIMILAR');
    if (same.length === 0) return { originalId: null, alike };
    const rows = await this.prisma.submission.findMany({
      where: { id: { in: [submissionId, ...same.map((other) => other.submissionId)] } },
      select: { id: true, createdAt: true, status: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    const own = rows.findIndex((row) => row.id === submissionId);
    const original = rows.slice(0, own).find((row) => row.status !== 'REJECTED');
    if (original) return { originalId: original.id, alike };
    const copies = await this.prisma.clipCheck.updateManyAndReturn({
      where: {
        submissionId: { in: rows.slice(own + 1).map((row) => row.id) },
        duplicate: { not: 'FAILED' },
      },
      data: { duplicate: 'FAILED', duplicateOfId: submissionId },
    });
    for (const copy of copies) await this.tellClipper(campaign, copy);
    return { originalId: null, alike };
  }

  private async isRawSource(campaignId: string, seconds: number): Promise<boolean> {
    if (seconds > MAX_CLIP_SECONDS) return true;
    const sources = await this.prisma.campaignSource.findMany({
      where: { campaignId, asset: { durationSeconds: { not: null } } },
      select: { asset: { select: { durationSeconds: true } } },
    });
    return sources.some(({ asset }) => {
      const source = asset?.durationSeconds ?? 0;
      return source > 60 && seconds >= source * RAW_SOURCE_SHARE && seconds <= source * 1.1;
    });
  }

  private async readPosts(link: SubmissionLink): Promise<{ metrics: UnifiedPostMetrics | null }[]> {
    return Promise.all(
      link.posts.map(async (post) => {
        try {
          return await this.platforms.fetchForPost(post.url, link.creatorUserId);
        } catch (error) {
          if (error instanceof MetricsUnavailableError) return { metrics: null };
          throw error;
        }
      }),
    );
  }

  /** Each view read brings the caption too, so a tag removed later stops the earnings. */
  private async recheckCaption(submissionId: string | null): Promise<void> {
    if (!submissionId) return;
    const check = await this.prisma.clipCheck.findUnique({ where: { submissionId } });
    if (!check || check.caption === 'PENDING') return;
    const [campaign, posts] = await Promise.all([
      this.campaigns.requireCampaign(check.campaignId),
      this.prisma.trackedPost.findMany({ where: { submissionId }, select: { caption: true } }),
    ]);
    const { result, missing } = captionResult(
      posts.map((post) => post.caption),
      campaign,
    );
    if (result === 'UNKNOWN' || result === check.caption) return;
    const updated = await this.prisma.clipCheck.update({
      where: { submissionId },
      data: { caption: result, missingTags: missing, checkedAt: new Date() },
    });
    if (result === 'FAILED') await this.tellClipper(campaign, updated);
  }

  /** The file could not be read even after retrying: a person has to look. */
  private async giveUp(submissionId: string): Promise<void> {
    const check = await this.prisma.clipCheck.update({
      where: { submissionId },
      data: {
        duplicate: 'UNKNOWN',
        caption: 'UNKNOWN',
        flags: ['UNREADABLE_FILE'],
        checkedAt: new Date(),
      },
    });
    await this.submissions.tellBrandTeam(check.campaignId, check.creatorUserId, 'sent a clip for');
  }

  // ---- Approving ----

  private async assertCanApprove(submission: Submission): Promise<void> {
    const check = await this.prisma.clipCheck.findUnique({
      where: { submissionId: submission.id },
    });
    if (!check) return;
    if (check.duplicate === 'PENDING') {
      throw new ConflictException('This clip is still being checked. Try again in a minute.');
    }
    if (check.duplicate === 'FAILED') {
      throw new ConflictException(
        'This is a copy of a clip that was sent in earlier, so it cannot be approved.',
      );
    }
    if (check.duplicate === 'UNKNOWN') {
      throw new ConflictException('The clip file could not be read. Ask for it to be sent again.');
    }
    if (check.caption === 'FAILED') {
      throw new ConflictException(
        `The post's caption is missing ${check.missingTags.join(' ')}. Ask the creator to add it.`,
      );
    }
  }

  private async assertNewPost(
    campaignId: string,
    url: string,
    submissionId?: string,
  ): Promise<void> {
    const post = parsePostUrl(url);
    if (!post) {
      throw new BadRequestException('Paste the full link to the post, not a short one.');
    }
    const existing = await this.prisma.submissionPost.findMany({
      where: {
        platform: post.platform,
        url: { contains: post.postId },
        revision: {
          submission: { campaignId, ...(submissionId ? { id: { not: submissionId } } : {}) },
        },
      },
      select: { url: true },
      take: 20,
    });
    if (existing.some((other) => parsePostUrl(other.url)?.postId === post.postId)) {
      throw new ConflictException('This post was already sent in for this campaign.');
    }
  }

  private async tellClipper(campaign: Campaign, check: ClipCheck): Promise<void> {
    const copy = check.duplicate === 'FAILED';
    const tags = check.missingTags.join(' ');
    await this.notifications.notify({
      userId: check.creatorUserId,
      type: 'CLIP_CHECK_FAILED',
      title: copy ? 'Your clip was already posted' : 'Your caption is missing something',
      body: copy
        ? `Someone sent the same clip in for "${campaign.title}" first, so this one does not earn.`
        : `Add ${tags} to your post for "${campaign.title}", then check it again. Until then it does not earn.`,
      ar: copy
        ? {
            title: 'مقطعك منشور من قبل',
            body: `أرسل صانع محتوى آخر المقطع نفسه في حملة "${campaign.title}" قبلك، لذلك لا يربح هذا المقطع.`,
          }
        : {
            title: 'ينقص نص منشورك شيء',
            body: `أضف ${tags} إلى منشورك في حملة "${campaign.title}" ثم أعد الفحص. لن يربح المقطع قبل ذلك.`,
          },
      link: AppPaths.creatorClips(campaign.id),
    });
  }

  /** The brand's list and the clipper's own list read checks through here. */
  forCampaign(campaignId: string, creatorUserId?: string): Promise<ClipCheck[]> {
    return this.prisma.clipCheck.findMany({
      where: { campaignId, ...(creatorUserId ? { creatorUserId } : {}) },
    });
  }

  async requireProgramme(campaignId: string): Promise<Campaign> {
    const campaign = await this.campaigns.requireCampaign(campaignId);
    if (!isClipProgramme(campaign)) {
      throw new ConflictException('This campaign does not take clips.');
    }
    return campaign;
  }
}

/** All captions must carry every tag; one that could not be read leaves it unknown. */
export function captionResult(
  captions: (string | null)[],
  rules: Pick<Campaign, 'hashtags' | 'mentions' | 'requiredCaption'>,
): { result: 'PASSED' | 'FAILED' | 'UNKNOWN'; missing: string[] } {
  const missing = [
    ...new Set(
      captions.flatMap((caption) => (caption === null ? [] : missingTags(caption, rules))),
    ),
  ];
  if (missing.length > 0) return { result: 'FAILED', missing };
  const allRead = captions.length > 0 && captions.every((caption) => caption !== null);
  return { result: allRead ? 'PASSED' : 'UNKNOWN', missing: [] };
}

const DAY_MS = 24 * 60 * 60 * 1000;

function isOutsideWindow(campaign: Campaign, postedAt: Date | null): boolean {
  if (!postedAt) return false;
  const opens = campaign.postingOpensAt ?? campaign.startDate;
  const closes = campaign.postingClosesAt ?? new Date(campaign.endDate.getTime() + DAY_MS);
  return postedAt < opens || postedAt > closes;
}
