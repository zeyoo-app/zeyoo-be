import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MediaKind, MediaStatus } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { Env } from '@platform/config/env.schema';
import { PrismaService } from '@platform/database/prisma.service';
import { SOURCE_VIDEO_MAX_BYTES, VIDEO_MAX_BYTES } from '@platform/http/image-upload.constants';
import {
  StartVideoUploadDto,
  UploadedImageDto,
  UploadedVideoDto,
  VideoUploadTicketDto,
} from '../dto/media.dto';
import { ImageStorage } from '../storage/image-storage';

/**
 * Formats the mobile picker can hand us. The extension is derived from the
 * detected type, never from the client-supplied file name, so a caller cannot
 * talk the server into writing an executable extension.
 */
const IMAGE_EXTENSIONS: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/heic': '.heic',
};

/** Names some phones and browsers use for the same formats. */
const IMAGE_TYPE_ALIASES: Record<string, string> = {
  'image/jpg': 'image/jpeg',
  'image/pjpeg': 'image/jpeg',
  'image/heif': 'image/heic',
};

const VIDEO_EXTENSIONS: Record<StartVideoUploadDto['contentType'], string> = {
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
  'video/webm': '.webm',
};

/** Long enough for a large video on a slow phone connection, and a 4 GB source on any. */
const VIDEO_UPLOAD_TTL_SECONDS = { SUBMISSION: 60 * 60, SOURCE: 12 * 60 * 60 } as const;
const MAX_BYTES = { SUBMISSION: VIDEO_MAX_BYTES, SOURCE: SOURCE_VIDEO_MAX_BYTES } as const;
const FOLDER = { SUBMISSION: 'videos', SOURCE: 'sources' } as const;

/**
 * Stores uploaded images in object storage (Cloudflare R2) and hands back a public
 * URL. The asset is also recorded as a MediaAsset so ownership and future cleanup
 * have a trail.
 */
@Injectable()
export class UploadsService {
  private readonly publicBaseUrl: string;

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: ImageStorage,
    config: ConfigService<Env, true>,
  ) {
    this.publicBaseUrl = config.get('PUBLIC_ASSET_BASE_URL', { infer: true }).replace(/\/+$/, '');
  }

  async storeImage(
    ownerUserId: string,
    file: Express.Multer.File | undefined,
  ): Promise<UploadedImageDto> {
    if (!file) {
      throw new BadRequestException('Attach an image in the "file" field.');
    }
    const contentType = IMAGE_TYPE_ALIASES[file.mimetype] ?? file.mimetype;
    const extension = IMAGE_EXTENSIONS[contentType];
    if (!extension) {
      throw new BadRequestException('Images must be JPEG, PNG, WebP or HEIC.');
    }

    const key = `${randomUUID()}${extension}`;
    await this.storage.put(key, file.buffer, contentType);

    const url = `${this.publicBaseUrl}/${key}`;
    const asset = await this.prisma.mediaAsset.create({
      data: {
        ownerUserId,
        kind: MediaKind.IMAGE,
        status: MediaStatus.READY,
        sourceUrl: url,
      },
    });

    return {
      id: asset.id,
      url,
      key,
      contentType,
      size: file.size,
    };
  }

  /**
   * Step 1 of a video upload (contract §1.3, "upload or link"): reserve a key, record a
   * PENDING asset and hand back a signed URL. The client sends the bytes straight to
   * storage, so a large video never passes through the API.
   */
  async startVideoUpload(
    ownerUserId: string,
    dto: StartVideoUploadDto,
  ): Promise<VideoUploadTicketDto> {
    if (dto.size > MAX_BYTES[dto.purpose]) {
      throw new BadRequestException(
        `Videos can be up to ${dto.purpose === 'SOURCE' ? '4 GB' : `${Math.round(VIDEO_MAX_BYTES / (1024 * 1024))} MB`}.`,
      );
    }
    const ttlSeconds = VIDEO_UPLOAD_TTL_SECONDS[dto.purpose];
    const key = `${FOLDER[dto.purpose]}/${randomUUID()}${VIDEO_EXTENSIONS[dto.contentType]}`;
    const url = `${this.publicBaseUrl}/${key}`;
    const uploadUrl = await this.storage.presignPut(
      key,
      dto.contentType,
      dto.size,
      ttlSeconds,
    );
    const asset = await this.prisma.mediaAsset.create({
      data: { ownerUserId, kind: MediaKind.VIDEO, status: MediaStatus.PENDING, sourceUrl: url },
    });
    return {
      id: asset.id,
      uploadUrl,
      uploadHeaders: { 'Content-Type': dto.contentType },
      url,
      expiresAt: new Date(Date.now() + ttlSeconds * 1_000).toISOString(),
    };
  }

  /** Step 2: confirm the bytes really arrived (and are a video within the limit), then mark it ready. */
  async completeVideoUpload(ownerUserId: string, assetId: string): Promise<UploadedVideoDto> {
    const asset = await this.prisma.mediaAsset.findUnique({ where: { id: assetId } });
    if (!asset || asset.kind !== MediaKind.VIDEO) {
      throw new NotFoundException('Video upload not found.');
    }
    if (asset.ownerUserId !== ownerUserId) {
      throw new ForbiddenException('This upload belongs to someone else.');
    }
    const key = this.keyOf(asset.sourceUrl);
    const stored = await this.storage.stat(key);
    if (!stored) {
      throw new ConflictException('The video has not finished uploading yet.');
    }
    const contentType = stored.contentType ?? '';
    const limit = key.startsWith(`${FOLDER.SOURCE}/`) ? SOURCE_VIDEO_MAX_BYTES : VIDEO_MAX_BYTES;
    if (stored.size > limit || !(contentType in VIDEO_EXTENSIONS)) {
      await this.prisma.mediaAsset.update({
        where: { id: asset.id },
        data: { status: MediaStatus.FAILED },
      });
      throw new BadRequestException('That file is not a supported video.');
    }
    if (asset.status !== MediaStatus.READY) {
      await this.prisma.mediaAsset.update({
        where: { id: asset.id },
        data: { status: MediaStatus.READY },
      });
    }
    return { id: asset.id, url: asset.sourceUrl, contentType, size: stored.size };
  }

  /**
   * An uploaded submission must be the submitter's own video that finished uploading,
   * so nobody can submit someone else's file or an arbitrary URL as an "upload".
   */
  async assertOwnReadyVideo(ownerUserId: string, url: string): Promise<void> {
    const asset = await this.prisma.mediaAsset.findFirst({
      where: { ownerUserId, sourceUrl: url, kind: MediaKind.VIDEO, status: MediaStatus.READY },
      select: { id: true },
    });
    if (!asset) {
      throw new BadRequestException('Upload the video first, then submit it.');
    }
  }

  private keyOf(url: string): string {
    return url.slice(this.publicBaseUrl.length + 1);
  }
}
