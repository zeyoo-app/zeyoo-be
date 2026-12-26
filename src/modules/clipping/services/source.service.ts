import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Campaign, CampaignSource, MediaAsset } from '@prisma/client';
import { Env } from '@platform/config/env.schema';
import { PrismaService } from '@platform/database/prisma.service';
import { urlProblem } from '@platform/http/public-url';
import { CampaignService, isClipProgramme } from '@modules/campaigns/campaigns.public';
import { OrganizationService } from '@modules/iam/iam.public';
import { MediaProcessingService, MediaQueue, SpeechToText } from '@modules/media/media.public';
import { AddSourceDto, UpdateSourceDto } from '../dto/clipping.dto';
import { LicenceService } from './licence.service';

export interface SourceView {
  id: string;
  title: string;
  notes: string | null;
  /** VIDEO plays and is cut in Zeyoo; LINK opens on its own site. */
  kind: 'VIDEO' | 'LINK';
  status: 'PROCESSING' | 'READY' | 'FAILED' | 'BLOCKED';
  durationSeconds: number | null;
  previewUrl: string | null;
  externalUrl: string | null;
  /** Whether "Find clips" can work on it: up to two hours, and speech to text is set up. */
  canFindClips: boolean;
  createdAt: Date;
}

export type AdminSourceView = SourceView & { blockedReason: string | null };

/** A source a clipper may work on, with its footage. */
export interface WorkableSource {
  source: CampaignSource;
  asset: MediaAsset;
  campaign: Campaign;
}

export const MAX_SOURCE_SECONDS = 2 * 60 * 60;
const MAX_SOURCES = 50;

type SourceWithAsset = CampaignSource & { asset: MediaAsset | null };

/** A Clipping campaign's library of long videos. */
@Injectable()
export class SourceService implements OnModuleInit {
  private readonly production: boolean;

  constructor(
    private readonly prisma: PrismaService,
    private readonly campaigns: CampaignService,
    private readonly organizations: OrganizationService,
    private readonly licences: LicenceService,
    private readonly queue: MediaQueue,
    private readonly processing: MediaProcessingService,
    private readonly speech: SpeechToText,
    config: ConfigService<Env, true>,
  ) {
    this.production = config.get('NODE_ENV', { infer: true }) === 'production';
  }

  onModuleInit(): void {
    // A link that turns out not to be a video file simply stays a link.
    this.queue.register('IMPORT_SOURCE', { run: (sourceId) => this.importLinked(sourceId) });
  }

  /** The library, for the brand's team and for anyone who may see the campaign. */
  async list(campaignId: string, requesterId: string): Promise<SourceView[]> {
    await this.campaigns.getById(campaignId, requesterId);
    const campaign = await this.campaigns.requireCampaign(campaignId);
    const isTeam = await this.organizations.isMember(campaign.organizationId, requesterId);
    const sources = await this.prisma.campaignSource.findMany({
      where: { campaignId, removedAt: null },
      include: { asset: true },
      orderBy: [{ position: 'asc' }, { createdAt: 'asc' }],
    });
    const views = sources.map((source) => this.toView(source));
    if (isTeam) return views;
    // The licence ends with the campaign, so the footage is no longer handed out.
    if (campaign.status !== 'PUBLISHED') return [];
    return views.filter((view) => view.status === 'READY');
  }

  /** Everything in the library, footage of blocked videos included, for staff to judge. */
  async listForStaff(campaignId: string): Promise<AdminSourceView[]> {
    const sources = await this.prisma.campaignSource.findMany({
      where: { campaignId, removedAt: null },
      include: { asset: true },
      orderBy: [{ position: 'asc' }, { createdAt: 'asc' }],
    });
    return sources.map((source) => ({
      ...this.toView(source),
      previewUrl: source.asset?.sourceUrl ?? null,
      blockedReason: source.asset?.blockedReason ?? null,
    }));
  }

  async add(campaignId: string, requesterId: string, dto: AddSourceDto): Promise<SourceView> {
    const campaign = await this.requireManaged(campaignId, requesterId);
    if (campaign.contentType !== 'CLIPPING') {
      throw new BadRequestException('Only Clipping campaigns have source videos.');
    }
    if (campaign.status === 'CLOSED') {
      throw new ConflictException('A closed campaign can no longer be edited.');
    }
    const count = await this.prisma.campaignSource.count({
      where: { campaignId, removedAt: null },
    });
    if (count >= MAX_SOURCES) {
      throw new ConflictException(`A campaign can have up to ${MAX_SOURCES} source videos.`);
    }
    if (dto.assetId) await this.assertUsableAsset(dto.assetId, requesterId);
    if (dto.url) {
      const problem = urlProblem(dto.url, this.production);
      if (problem) throw new BadRequestException(problem);
    }
    const source = await this.prisma.campaignSource.create({
      data: {
        campaignId,
        title: dto.title,
        notes: dto.notes || null,
        assetId: dto.assetId,
        externalUrl: dto.url,
        position: count,
      },
      include: { asset: true },
    });
    if (dto.assetId) await this.queue.add('PROBE_ASSET', dto.assetId);
    else await this.queue.add('IMPORT_SOURCE', source.id);
    return this.toView(source);
  }

  async update(
    campaignId: string,
    sourceId: string,
    requesterId: string,
    dto: UpdateSourceDto,
  ): Promise<SourceView> {
    await this.requireManaged(campaignId, requesterId);
    await this.requireSource(campaignId, sourceId);
    const source = await this.prisma.campaignSource.update({
      where: { id: sourceId },
      data: dto,
      include: { asset: true },
    });
    return this.toView(source);
  }

  /** Takes it out of the library. Clips already made from it stay valid. */
  async remove(campaignId: string, sourceId: string, requesterId: string): Promise<void> {
    const campaign = await this.requireManaged(campaignId, requesterId);
    await this.requireSource(campaignId, sourceId);
    if (campaign.status === 'PUBLISHED') {
      const left = await this.prisma.campaignSource.count({
        where: { campaignId, removedAt: null, id: { not: sourceId } },
      });
      if (left === 0) {
        throw new ConflictException('A live campaign needs at least one source video.');
      }
    }
    await this.prisma.campaignSource.update({
      where: { id: sourceId },
      data: { removedAt: new Date() },
    });
  }

  /** A link that saves the footage, for the brand's team and clippers who agreed. */
  async downloadUrl(
    campaignId: string,
    sourceId: string,
    requesterId: string,
  ): Promise<{ url: string }> {
    const campaign = await this.campaigns.requireCampaign(campaignId);
    const source = await this.requireSource(campaignId, sourceId);
    if (!(await this.organizations.isMember(campaign.organizationId, requesterId))) {
      await this.licences.assertActive(campaign, requesterId);
    }
    if (!source.asset || source.asset.blockedAt || source.asset.status !== 'READY') {
      if (source.externalUrl && !source.asset) return { url: source.externalUrl };
      throw new ConflictException('This video is not ready to download.');
    }
    const extension = source.asset.sourceUrl.split('.').pop() ?? 'mp4';
    return {
      url: await this.processing.downloadUrl(
        source.asset.sourceUrl,
        `${source.title.replace(/[\\/:*?"<>|]+/g, ' ').trim()}.${extension}`,
      ),
    };
  }

  /** A source the clipper may cut from in Zeyoo: licensed, ready and not blocked. */
  async requireWorkable(sourceId: string, creatorUserId: string): Promise<WorkableSource> {
    const source = await this.prisma.campaignSource.findUnique({
      where: { id: sourceId },
      include: { asset: true },
    });
    if (!source || source.removedAt) throw new NotFoundException('Source video not found.');
    const campaign = await this.campaigns.requireCampaign(source.campaignId);
    if (!isClipProgramme(campaign)) {
      throw new ConflictException('This campaign does not take clips.');
    }
    await this.licences.assertActive(campaign, creatorUserId);
    const { asset } = source;
    if (!asset) {
      throw new ConflictException('This source is a link; open it on its own site to cut from it.');
    }
    if (asset.blockedAt || asset.status !== 'READY') {
      throw new ConflictException('This video is not ready to cut from.');
    }
    return { source, asset, campaign };
  }

  /** Staff take a video out of use everywhere, or put it back. */
  async setBlocked(sourceId: string, reason: string | null): Promise<SourceView> {
    const source = await this.prisma.campaignSource.findUnique({ where: { id: sourceId } });
    if (!source?.assetId) throw new NotFoundException('Source video not found.');
    await this.prisma.mediaAsset.update({
      where: { id: source.assetId },
      data: { blockedAt: reason ? new Date() : null, blockedReason: reason },
    });
    const updated = await this.prisma.campaignSource.findUniqueOrThrow({
      where: { id: sourceId },
      include: { asset: true },
    });
    return this.toView(updated);
  }

  toView(source: SourceWithAsset): SourceView {
    const { asset } = source;
    const status = statusOf(source);
    const seconds = asset?.durationSeconds ?? null;
    return {
      id: source.id,
      title: source.title,
      notes: source.notes,
      kind: asset ? 'VIDEO' : 'LINK',
      status,
      durationSeconds: seconds,
      previewUrl: status === 'READY' && asset ? asset.sourceUrl : null,
      externalUrl: source.externalUrl,
      canFindClips:
        status === 'READY' &&
        asset !== null &&
        (seconds === null || seconds <= MAX_SOURCE_SECONDS) &&
        this.speech.isConfigured(),
      createdAt: source.createdAt,
    };
  }

  private async importLinked(sourceId: string): Promise<void> {
    const source = await this.prisma.campaignSource.findUnique({
      where: { id: sourceId },
      include: { campaign: { select: { createdByUserId: true } } },
    });
    if (!source?.externalUrl || source.assetId || source.removedAt) return;
    const asset = await this.processing.importVideo(
      source.externalUrl,
      source.campaign.createdByUserId,
    );
    if (asset) {
      await this.prisma.campaignSource.update({
        where: { id: sourceId },
        data: { assetId: asset.id },
      });
    }
  }

  private async assertUsableAsset(assetId: string, requesterId: string): Promise<void> {
    const asset = await this.prisma.mediaAsset.findUnique({ where: { id: assetId } });
    if (!asset || asset.ownerUserId !== requesterId || asset.kind !== 'VIDEO') {
      throw new NotFoundException('Upload the video first, then add it.');
    }
    if (asset.status !== 'READY') {
      throw new ConflictException('The video has not finished uploading yet.');
    }
  }

  private async requireManaged(campaignId: string, requesterId: string): Promise<Campaign> {
    const campaign = await this.campaigns.requireCampaign(campaignId);
    if (!(await this.organizations.isMember(campaign.organizationId, requesterId))) {
      throw new ForbiddenException('You do not have access to this campaign.');
    }
    return campaign;
  }

  private async requireSource(campaignId: string, sourceId: string): Promise<SourceWithAsset> {
    const source = await this.prisma.campaignSource.findUnique({
      where: { id: sourceId },
      include: { asset: true },
    });
    if (!source || source.campaignId !== campaignId || source.removedAt) {
      throw new NotFoundException('Source video not found.');
    }
    return source;
  }
}

function statusOf({ asset }: SourceWithAsset): SourceView['status'] {
  if (!asset) return 'READY';
  if (asset.blockedAt) return 'BLOCKED';
  return asset.status === 'PENDING' ? 'PROCESSING' : asset.status;
}
