import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  OnModuleInit,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CampaignSource, ClipProject } from '@prisma/client';
import { Env } from '@platform/config/env.schema';
import { PrismaService } from '@platform/database/prisma.service';
import { AppPaths } from '@platform/links';
import { AiAssistantService } from '@modules/ai/ai.public';
import { CampaignService } from '@modules/campaigns/campaigns.public';
import { PlatformSettingsService } from '@modules/entitlements/entitlements.public';
import {
  MediaProcessingService,
  MediaQueue,
  PermanentJobError,
  SpeechToText,
} from '@modules/media/media.public';
import { NotificationService } from '@modules/notifications/notifications.public';
import {
  CLIP_LENGTH,
  PickedMoment,
  Range,
  toChunks,
  toClips,
  toLines,
  TranscriptLine,
} from '../domain/moments';
import { withRequiredTags } from '../domain/post-caption';
import { clipExpiry, ClipService, ClipView, toJson, within } from './clip.service';
import { MAX_SOURCE_SECONDS, SourceService } from './source.service';

export interface ClipAllowance {
  /** Whether "Find clips" is set up on this server. */
  available: boolean;
  monthlyMinutes: number;
  usedMinutes: number;
  leftMinutes: number;
}

export interface ClipProjectView {
  id: string;
  campaignId: string;
  sourceId: string;
  sourceTitle: string;
  language: string;
  stage: ClipProject['stage'];
  failureReason: string | null;
  createdAt: Date;
  clips: ClipView[];
}

/** Riyadh, where months start for everyone. */
const MONTH_OFFSET_MS = 3 * 60 * 60 * 1000;
/** Characters of transcript per model call, small enough for a modest local model. */
const CHUNK_CHARACTERS = 9_000;
const WORKING = ['QUEUED', 'TRANSCRIBING', 'PICKING', 'RENDERING'] as const;

/** "Find clips": suggests short clips from a long source, ready to edit and export. */
@Injectable()
export class FindClipsService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly campaigns: CampaignService,
    private readonly sources: SourceService,
    private readonly clips: ClipService,
    private readonly queue: MediaQueue,
    private readonly processing: MediaProcessingService,
    private readonly speech: SpeechToText,
    private readonly ai: AiAssistantService,
    private readonly settings: PlatformSettingsService,
    private readonly notifications: NotificationService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  onModuleInit(): void {
    this.queue.register('FIND_CLIPS', {
      run: (projectId) => this.run(projectId),
      onFailed: (projectId, message) => this.fail(projectId, message),
    });
  }

  async allowance(creatorUserId: string, now = new Date()): Promise<ClipAllowance> {
    const [{ clipMonthlyMinutes }, projects] = await Promise.all([
      this.settings.get(),
      this.prisma.clipProject.findMany({
        where: { creatorUserId, createdAt: { gte: monthStart(now) }, sourceMinutes: { gt: 0 } },
        select: { sourceMinutes: true },
      }),
    ]);
    const usedMinutes = projects.reduce((sum, project) => sum + project.sourceMinutes, 0);
    return {
      available: this.speech.isConfigured(),
      monthlyMinutes: clipMonthlyMinutes,
      usedMinutes,
      leftMinutes: Math.max(0, clipMonthlyMinutes - usedMinutes),
    };
  }

  async start(sourceId: string, creatorUserId: string, language: string): Promise<ClipProjectView> {
    if (!this.speech.isConfigured()) {
      throw new ServiceUnavailableException('Finding clips is not set up yet. Cut clips yourself.');
    }
    const workable = await this.sources.requireWorkable(sourceId, creatorUserId);
    const { asset, campaign } = workable;
    if (asset.durationSeconds === null) {
      throw new ConflictException('This video is still being prepared. Try again in a minute.');
    }
    if (asset.durationSeconds > MAX_SOURCE_SECONDS) {
      throw new ConflictException('Clips can be found in videos of up to two hours.');
    }
    const minutes = Math.max(1, Math.ceil(asset.durationSeconds / 60));
    const project = await this.prisma.$transaction(async (tx) => {
      // One at a time per clipper, so two taps cannot both spend the same minutes.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`find-clips:${creatorUserId}`}))`;
      const working = await tx.clipProject.findFirst({
        where: { creatorUserId, stage: { in: [...WORKING] } },
      });
      if (working) throw new ConflictException('Zeyoo is already finding clips for you.');
      const earlier = await tx.clipProject.findFirst({
        where: {
          creatorUserId,
          assetId: asset.id,
          createdAt: { gte: monthStart(new Date()) },
          sourceMinutes: { gt: 0 },
        },
      });
      // Running the same video again this month is free: it is already transcribed.
      const cost = earlier ? 0 : minutes;
      const { leftMinutes } = await this.allowance(creatorUserId);
      if (cost > leftMinutes) {
        throw new ForbiddenException(
          `This video needs ${cost} minutes and you have ${leftMinutes} left this month.`,
        );
      }
      return tx.clipProject.create({
        data: {
          campaignId: campaign.id,
          sourceId,
          assetId: asset.id,
          creatorUserId,
          language,
          sourceMinutes: cost,
        },
      });
    });
    await this.queue.add('FIND_CLIPS', project.id);
    return this.toView(project, workable.source);
  }

  async get(projectId: string, creatorUserId: string): Promise<ClipProjectView> {
    const project = await this.prisma.clipProject.findUnique({ where: { id: projectId } });
    if (!project || project.creatorUserId !== creatorUserId) {
      throw new NotFoundException('Clips not found.');
    }
    return this.toView(project);
  }

  /** The clipper's runs on a campaign, newest first. */
  async list(campaignId: string, creatorUserId: string): Promise<ClipProjectView[]> {
    const projects = await this.prisma.clipProject.findMany({
      where: { campaignId, creatorUserId },
      orderBy: { createdAt: 'desc' },
      take: 20,
    });
    return Promise.all(projects.map((project) => this.toView(project)));
  }

  private async run(projectId: string): Promise<void> {
    const project = await this.prisma.clipProject.findUnique({
      where: { id: projectId },
      include: { clips: { select: { id: true } } },
    });
    if (!project || project.stage === 'DONE' || project.stage === 'FAILED') return;
    if (project.clips.length > 0) {
      // Picked before the worker stopped; only the previews were left to line up.
      for (const { id } of project.clips) await this.queue.add('RENDER_PREVIEW', id);
      return;
    }
    const [asset, source, campaign] = await Promise.all([
      this.prisma.mediaAsset.findUnique({ where: { id: project.assetId } }),
      this.prisma.campaignSource.findUnique({ where: { id: project.sourceId } }),
      this.campaigns.requireCampaign(project.campaignId),
    ]);
    if (!asset || !source || asset.blockedAt || campaign.status !== 'PUBLISHED') {
      throw new PermanentJobError('This video can no longer be used.');
    }

    await this.setStage(projectId, 'TRANSCRIBING');
    const words = await this.processing.transcribe(asset, project.language);
    await this.setStage(projectId, 'PICKING');
    const lines = toLines(words);
    const taken = await this.postedRanges(project.sourceId);
    const picked = await this.pick(project, source, lines, taken, {
      campaignTitle: campaign.title,
      guidelines: campaign.guidelines,
    });
    const moments = toClips(lines, picked, taken);
    if (moments.length === 0) {
      throw new PermanentJobError('No moment in this video stands on its own. Cut one yourself.');
    }

    const now = Date.now();
    const created = await this.prisma.$transaction(
      moments.map((moment, index) =>
        this.prisma.clip.create({
          data: {
            assetId: asset.id,
            campaignId: campaign.id,
            sourceId: source.id,
            projectId,
            creatorUserId: project.creatorUserId,
            origin: 'AI',
            startSeconds: moment.start,
            endSeconds: Math.min(moment.end, asset.durationSeconds ?? moment.end),
            title: moment.hook,
            reason: moment.reason,
            postCaption: withRequiredTags(moment.postCaption, campaign),
            captionWords: toJson(within(words, moment.start, moment.end)),
            expiresAt: clipExpiry(),
            // Keeps the best first.
            createdAt: new Date(now + index),
          },
        }),
      ),
    );
    await this.setStage(projectId, 'RENDERING');
    for (const clip of created) await this.queue.add('RENDER_PREVIEW', clip.id);
    await this.notifications.notify({
      userId: project.creatorUserId,
      type: 'CLIPS_READY',
      title: `${created.length} clips found`,
      body: `We found clips in "${source.title}". Trim them, fix the captions and export.`,
      ar: {
        title: `تم العثور على ${created.length} مقاطع`,
        body: `وجدنا مقاطع في "${source.title}". قصّها وعدّل نصوصها ثم صدّرها.`,
      },
      link: AppPaths.creatorClips(campaign.id),
    });
  }

  private async pick(
    project: ClipProject,
    source: CampaignSource,
    lines: TranscriptLine[],
    taken: Range[],
    about: { campaignTitle: string; guidelines: string | null },
  ): Promise<PickedMoment[]> {
    if (this.config.get('SPEECH_PROVIDER', { infer: true }) === 'sample') return samplePick(lines);
    const picked: PickedMoment[] = [];
    // One part after another: a long video must not flood the model provider.
    for (const chunk of toChunks(lines, CHUNK_CHARACTERS)) {
      const { clips } = await this.ai.pickClipMoments(
        project.creatorUserId,
        {
          ...about,
          sourceTitle: source.title,
          transcript: chunk.lines
            .map(
              (line, index) =>
                `[${chunk.first + index}] ${clock(line.start)}-${clock(line.end)} ${line.text}`,
            )
            .join('\n'),
          alreadyPosted: taken.map(({ start, end }) => `${clock(start)}-${clock(end)}`),
          language: project.language === 'en' ? 'en' : 'ar',
        },
        { signal: new AbortController().signal },
      );
      picked.push(...clips);
    }
    return picked;
  }

  /** Parts of the source that are already posted, so clippers are not all given the same. */
  private async postedRanges(sourceId: string): Promise<Range[]> {
    const posted = await this.prisma.clip.findMany({
      where: { sourceId, submissionId: { not: null } },
      select: { startSeconds: true, endSeconds: true },
    });
    return posted.map((clip) => ({ start: clip.startSeconds, end: clip.endSeconds }));
  }

  /** A failed run costs the clipper nothing. */
  private async fail(projectId: string, message: string): Promise<void> {
    await this.prisma.clipProject.updateMany({
      where: { id: projectId, stage: { in: [...WORKING] } },
      data: { stage: 'FAILED', failureReason: message, sourceMinutes: 0 },
    });
  }

  private async setStage(id: string, stage: ClipProject['stage']): Promise<void> {
    await this.prisma.clipProject.update({ where: { id }, data: { stage } });
  }

  private async toView(project: ClipProject, known?: CampaignSource): Promise<ClipProjectView> {
    const [source, clips] = await Promise.all([
      known ?? this.prisma.campaignSource.findUnique({ where: { id: project.sourceId } }),
      this.clips.listForProject(project.id),
    ]);
    return {
      id: project.id,
      campaignId: project.campaignId,
      sourceId: project.sourceId,
      sourceTitle: source?.title ?? '',
      language: project.language,
      stage: project.stage,
      failureReason: project.failureReason,
      createdAt: project.createdAt,
      clips,
    };
  }
}

export function monthStart(now: Date): Date {
  const local = new Date(now.getTime() + MONTH_OFFSET_MS);
  return new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), 1) - MONTH_OFFSET_MS);
}

function clock(seconds: number): string {
  const whole = Math.floor(seconds);
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${pad(Math.floor(whole / 60))}:${pad(whole % 60)}`;
}

/** Development only (SPEECH_PROVIDER=sample): evenly spread moments, without a model. */
function samplePick(lines: TranscriptLine[]): PickedMoment[] {
  const count = Math.min(5, Math.max(1, Math.floor(lines.length / 6)));
  return Array.from({ length: count }, (_, index) => {
    const fromLine = Math.floor((index * lines.length) / count);
    let toLine = fromLine;
    while (
      toLine < lines.length - 1 &&
      lines[toLine].end - lines[fromLine].start < CLIP_LENGTH.min + 5
    ) {
      toLine += 1;
    }
    const { text } = lines[fromLine];
    return {
      fromLine,
      toLine,
      hook: text.slice(0, 80),
      reason: text,
      postCaption: text,
      score: 90 - index,
    };
  });
}
