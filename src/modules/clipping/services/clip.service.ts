import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { Campaign, Clip, Prisma } from '@prisma/client';
import { PrismaService } from '@platform/database/prisma.service';
import { CampaignService } from '@modules/campaigns/campaigns.public';
import { PlatformSettingsService } from '@modules/entitlements/entitlements.public';
import {
  MediaProcessingService,
  MediaQueue,
  PermanentJobError,
  TimedWord,
  wordsWithin,
} from '@modules/media/media.public';
import { withRequiredTags } from '../domain/post-caption';
import { CutClipDto, EditClipDto, MANUAL_CLIP_SECONDS } from '../dto/clipping.dto';
import { LicenceService } from './licence.service';
import { SourceService } from './source.service';

export interface ClipView {
  id: string;
  campaignId: string;
  sourceId: string;
  sourceTitle: string;
  /** The source's length and footage, for the trimming screen. */
  sourceSeconds: number | null;
  sourceUrl: string | null;
  origin: Clip['origin'];
  title: string | null;
  reason: string | null;
  startSeconds: number;
  endSeconds: number;
  captionStyle: Clip['captionStyle'];
  /** Words and times from the start of the source. */
  words: TimedWord[];
  postCaption: string;
  preview: { status: Clip['status']; url: string | null };
  /** NONE until the clipper exports; an edit makes the export out of date. */
  export: { status: Clip['status'] | 'NONE'; url: string | null };
  failureReason: string | null;
  submissionId: string | null;
  /** When the files are deleted; null once the clip is submitted. */
  expiresAt: Date | null;
  createdAt: Date;
}

export const CLIP_KEPT_DAYS = 30;
const MAX_UNSUBMITTED_CLIPS = 100;
const EXPIRED_BATCH = 100;

export function clipExpiry(now = new Date()): Date {
  return new Date(now.getTime() + CLIP_KEPT_DAYS * 24 * 60 * 60 * 1000);
}

/** A clipper's own clips: cutting, editing, previews and exports. */
@Injectable()
export class ClipService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly campaigns: CampaignService,
    private readonly sources: SourceService,
    private readonly licences: LicenceService,
    private readonly queue: MediaQueue,
    private readonly processing: MediaProcessingService,
    private readonly settings: PlatformSettingsService,
  ) {}

  onModuleInit(): void {
    this.queue.register('RENDER_PREVIEW', {
      run: (clipId) => this.renderPreview(clipId),
      onFailed: (clipId, message) => this.markFailed(clipId, 'status', message),
    });
    this.queue.register('EXPORT_CLIP', {
      run: (clipId) => this.renderExport(clipId),
      onFailed: (clipId, message) => this.markFailed(clipId, 'exportStatus', message),
    });
  }

  async cut(sourceId: string, creatorUserId: string, dto: CutClipDto): Promise<ClipView> {
    const { asset, campaign } = await this.sources.requireWorkable(sourceId, creatorUserId);
    assertRange(dto.startSeconds, dto.endSeconds, asset.durationSeconds);
    const kept = await this.prisma.clip.count({ where: { creatorUserId, submissionId: null } });
    if (kept >= MAX_UNSUBMITTED_CLIPS) {
      throw new ConflictException('Delete some clips you no longer need first.');
    }
    const clip = await this.prisma.clip.create({
      data: {
        assetId: asset.id,
        campaignId: campaign.id,
        sourceId,
        creatorUserId,
        startSeconds: dto.startSeconds,
        endSeconds: dto.endSeconds,
        title: dto.title || null,
        postCaption: withRequiredTags('', campaign),
        captionWords: toJson(
          within(await this.transcriptOf(asset.id), dto.startSeconds, dto.endSeconds),
        ),
        expiresAt: clipExpiry(),
      },
    });
    await this.queue.add('RENDER_PREVIEW', clip.id);
    return this.view(clip);
  }

  async list(creatorUserId: string, campaignId?: string): Promise<ClipView[]> {
    const clips = await this.prisma.clip.findMany({
      where: { creatorUserId, ...(campaignId ? { campaignId } : { campaignId: { not: null } }) },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
    return this.views(clips);
  }

  /** What one "Find clips" run suggested, best first. */
  async listForProject(projectId: string): Promise<ClipView[]> {
    return this.views(
      await this.prisma.clip.findMany({ where: { projectId }, orderBy: { createdAt: 'asc' } }),
    );
  }

  async get(clipId: string, creatorUserId: string): Promise<ClipView> {
    return this.view(await this.requireOwn(clipId, creatorUserId));
  }

  /** Saves an edit. Anything that changes the picture makes a new preview on the server. */
  async edit(clipId: string, creatorUserId: string, dto: EditClipDto): Promise<ClipView> {
    const clip = await this.requireOwn(clipId, creatorUserId);
    if (clip.submissionId) throw new ConflictException('A submitted clip can no longer change.');
    await this.licences.assertActive(await this.campaignOf(clip), creatorUserId);
    const asset = await this.prisma.mediaAsset.findUniqueOrThrow({ where: { id: clip.assetId } });
    const start = dto.startSeconds ?? clip.startSeconds;
    const end = dto.endSeconds ?? clip.endSeconds;
    assertRange(start, end, asset.durationSeconds);

    const before = wordsOf(clip);
    const moved = start !== clip.startSeconds || end !== clip.endSeconds;
    let words = moved
      ? // Fixes made so far are kept when the clip is trimmed or extended.
        withFixes(within(await this.transcriptOf(asset.id), start, end), before)
      : before;
    if (dto.words) words = withFixes(words, dto.words);
    const style = dto.captionStyle ?? clip.captionStyle;
    const redraw =
      moved || style !== clip.captionStyle || JSON.stringify(words) !== JSON.stringify(before);

    const updated = await this.prisma.clip.update({
      where: { id: clip.id },
      data: {
        startSeconds: start,
        endSeconds: end,
        captionStyle: style,
        captionWords: toJson(words),
        ...(dto.title !== undefined ? { title: dto.title || null } : {}),
        ...(dto.postCaption !== undefined ? { postCaption: dto.postCaption } : {}),
        ...(redraw
          ? {
              revision: { increment: 1 },
              status: 'PENDING',
              exportStatus: null,
              exportUrl: null,
              fingerprint: null,
              failureReason: null,
            }
          : {}),
      },
    });
    if (redraw) {
      await this.queue.add('RENDER_PREVIEW', clip.id);
      // The old preview stays on screen until the new one is ready.
      await this.processing.removeFiles([clip.exportUrl]);
    }
    return this.view(updated);
  }

  /** Makes the full-quality file. Asking again while it is being made changes nothing. */
  async export(clipId: string, creatorUserId: string): Promise<ClipView> {
    const clip = await this.requireOwn(clipId, creatorUserId);
    await this.licences.assertActive(await this.campaignOf(clip), creatorUserId);
    if (clip.exportStatus === 'READY' || clip.exportStatus === 'PENDING') return this.view(clip);
    const updated = await this.prisma.clip.update({
      where: { id: clip.id },
      data: { exportStatus: 'PENDING', failureReason: null },
    });
    await this.queue.add('EXPORT_CLIP', clip.id);
    return this.view(updated);
  }

  async downloadUrl(clipId: string, creatorUserId: string): Promise<{ url: string }> {
    const clip = await this.requireOwn(clipId, creatorUserId);
    if (clip.exportStatus !== 'READY' || !clip.exportUrl) {
      throw new ConflictException('Export the clip first.');
    }
    const name = (clip.title ?? 'clip').replace(/[\\/:*?"<>|]+/g, ' ').trim();
    return { url: await this.processing.downloadUrl(clip.exportUrl, `${name || 'clip'}.mp4`) };
  }

  async remove(clipId: string, creatorUserId: string): Promise<void> {
    const clip = await this.requireOwn(clipId, creatorUserId);
    if (clip.submissionId) throw new ConflictException('A submitted clip cannot be deleted.');
    await this.discard(clip);
  }

  /** Deletes clips nobody submitted within 30 days. Returns how many. */
  async removeExpired(now = new Date()): Promise<number> {
    const expired = await this.prisma.clip.findMany({
      where: { submissionId: null, expiresAt: { lte: now } },
      take: EXPIRED_BATCH,
    });
    for (const clip of expired) await this.discard(clip);
    return expired.length;
  }

  /** Erases an account's unfinished clips and agreements; submitted clips stay as records. */
  async deleteAllFor(userId: string): Promise<void> {
    const clips = await this.prisma.clip.findMany({
      where: { creatorUserId: userId, submissionId: null },
    });
    for (const clip of clips) await this.discard(clip);
    await this.prisma.clipProject.deleteMany({ where: { creatorUserId: userId } });
    await this.prisma.clipLicence.deleteMany({ where: { creatorUserId: userId } });
  }

  private async discard(clip: Clip): Promise<void> {
    await this.processing.removeFiles([clip.playbackUrl, clip.exportUrl]);
    await this.prisma.clip.delete({ where: { id: clip.id } });
  }

  private async renderPreview(clipId: string): Promise<void> {
    const clip = await this.prisma.clip.findUnique({
      where: { id: clipId },
      include: { asset: true },
    });
    if (!clip || clip.status === 'READY') return;
    assertNotBlocked(clip.asset);
    const url = await this.processing.render({
      ...renderInput(clip),
      quality: 'PREVIEW',
      watermark: false,
    });
    // An edit made meanwhile has its own render waiting; this one is out of date.
    const { count } = await this.prisma.clip.updateMany({
      where: { id: clipId, revision: clip.revision },
      data: { status: 'READY', playbackUrl: url, failureReason: null },
    });
    await this.processing.removeFiles([count > 0 ? clip.playbackUrl : url]);
    if (count > 0) await this.finishProject(clip.projectId);
  }

  private async renderExport(clipId: string): Promise<void> {
    const clip = await this.prisma.clip.findUnique({
      where: { id: clipId },
      include: { asset: true },
    });
    if (!clip || clip.exportStatus !== 'PENDING') return;
    assertNotBlocked(clip.asset);
    const { clipWatermark } = await this.settings.get();
    const url = await this.processing.render({
      ...renderInput(clip),
      quality: 'EXPORT',
      watermark: clipWatermark,
    });
    const { count } = await this.prisma.clip.updateMany({
      where: { id: clipId, revision: clip.revision },
      data: { exportStatus: 'READY', exportUrl: url, failureReason: null },
    });
    if (count === 0) await this.processing.removeFiles([url]);
  }

  private async markFailed(
    clipId: string,
    field: 'status' | 'exportStatus',
    message: string,
  ): Promise<void> {
    const { count } = await this.prisma.clip.updateMany({
      where: { id: clipId, [field]: 'PENDING' },
      data: { [field]: 'FAILED', failureReason: message },
    });
    if (count === 0 || field !== 'status') return;
    const clip = await this.prisma.clip.findUnique({ where: { id: clipId } });
    await this.finishProject(clip?.projectId ?? null);
  }

  /** A "Find clips" run is done once every preview is ready or has failed. */
  private async finishProject(projectId: string | null): Promise<void> {
    if (!projectId) return;
    const waiting = await this.prisma.clip.count({ where: { projectId, status: 'PENDING' } });
    if (waiting > 0) return;
    await this.prisma.clipProject.updateMany({
      where: { id: projectId, stage: 'RENDERING' },
      data: { stage: 'DONE' },
    });
  }

  private async transcriptOf(assetId: string): Promise<TimedWord[]> {
    const transcript = await this.prisma.mediaTranscript.findUnique({ where: { assetId } });
    return (transcript?.words ?? []) as unknown as TimedWord[];
  }

  private async requireOwn(clipId: string, creatorUserId: string): Promise<Clip> {
    const clip = await this.prisma.clip.findUnique({ where: { id: clipId } });
    if (!clip || clip.creatorUserId !== creatorUserId || !clip.campaignId) {
      throw new NotFoundException('Clip not found.');
    }
    return clip;
  }

  private campaignOf(clip: Clip): Promise<Campaign> {
    return this.campaigns.requireCampaign(clip.campaignId as string);
  }

  private async view(clip: Clip): Promise<ClipView> {
    return (await this.views([clip]))[0];
  }

  private async views(clips: Clip[]): Promise<ClipView[]> {
    const sources = await this.prisma.campaignSource.findMany({
      where: { id: { in: clips.flatMap((clip) => (clip.sourceId ? [clip.sourceId] : [])) } },
      include: { asset: true },
    });
    const byId = new Map(sources.map((source) => [source.id, source]));
    return clips.map((clip) => {
      const source = byId.get(clip.sourceId ?? '');
      return {
        id: clip.id,
        campaignId: clip.campaignId ?? '',
        sourceId: clip.sourceId ?? '',
        sourceTitle: source?.title ?? '',
        sourceSeconds: source?.asset?.durationSeconds ?? null,
        sourceUrl: source?.asset && !source.asset.blockedAt ? source.asset.sourceUrl : null,
        origin: clip.origin,
        title: clip.title,
        reason: clip.reason,
        startSeconds: clip.startSeconds,
        endSeconds: clip.endSeconds,
        captionStyle: clip.captionStyle,
        words: wordsOf(clip),
        postCaption: clip.postCaption ?? '',
        preview: { status: clip.status, url: clip.playbackUrl },
        export: { status: clip.exportStatus ?? 'NONE', url: clip.exportUrl },
        failureReason: clip.failureReason,
        submissionId: clip.submissionId,
        expiresAt: clip.submissionId ? null : clip.expiresAt,
        createdAt: clip.createdAt,
      };
    });
  }
}

export function wordsOf(clip: Pick<Clip, 'captionWords'>): TimedWord[] {
  return clip.captionWords as unknown as TimedWord[];
}

export function toJson(words: TimedWord[]): Prisma.InputJsonValue {
  return words as unknown as Prisma.InputJsonValue;
}

/** The transcript's words that are said inside the clip, with their source times. */
export function within(words: TimedWord[], start: number, end: number): TimedWord[] {
  return words.filter((word) => word.end > start && word.start < end);
}

/** Puts corrected texts onto words, matched by when they are said. */
function withFixes(words: TimedWord[], fixes: { start: number; text: string }[]): TimedWord[] {
  const texts = new Map(fixes.map(({ start, text }) => [timeKey(start), text]));
  return words.map((word) => ({ ...word, text: texts.get(timeKey(word.start)) ?? word.text }));
}

const timeKey = (seconds: number): number => Math.round(seconds * 100);

function renderInput(clip: Clip & { asset: Prisma.MediaAssetGetPayload<object> }): {
  asset: Prisma.MediaAssetGetPayload<object>;
  startSeconds: number;
  endSeconds: number;
  words: TimedWord[];
  captionStyle: Clip['captionStyle'];
} {
  return {
    asset: clip.asset,
    startSeconds: clip.startSeconds,
    endSeconds: clip.endSeconds,
    words: wordsWithin(wordsOf(clip), clip.startSeconds, clip.endSeconds).filter(
      (word) => word.text !== '',
    ),
    captionStyle: clip.captionStyle,
  };
}

/** Staff can block a video while clips from it are still waiting to be made. */
function assertNotBlocked(asset: { blockedAt: Date | null }): void {
  if (asset.blockedAt) throw new PermanentJobError('This video can no longer be used.');
}

function assertRange(start: number, end: number, sourceSeconds: number | null): void {
  const { min, max } = MANUAL_CLIP_SECONDS;
  const length = end - start;
  if (length < min || length > max) {
    throw new BadRequestException(`A clip lasts ${min} to ${max} seconds.`);
  }
  if (sourceSeconds !== null && end > sourceSeconds + 0.5) {
    throw new BadRequestException('The clip goes past the end of the video.');
  }
}
