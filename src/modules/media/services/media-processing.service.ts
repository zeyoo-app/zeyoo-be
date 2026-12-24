import { createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { randomUUID } from 'node:crypto';
import { Injectable, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ClipCaptionStyle, MediaAsset } from '@prisma/client';
import { Env } from '@platform/config/env.schema';
import { PrismaService } from '@platform/database/prisma.service';
import { SOURCE_VIDEO_MAX_BYTES } from '@platform/http/image-upload.constants';
import { resolvesToPublicAddress, urlProblem } from '@platform/http/public-url';
import { MediaQueue, PermanentJobError } from '../jobs/media-queue.service';
import { TimedWord } from '../processing/captions';
import { ClipRenderer } from '../processing/clip-renderer';
import { Ffmpeg, VideoInfo } from '../processing/ffmpeg';
import { SpeechToText, Transcription } from '../processing/speech-to-text';
import { ImageStorage } from '../storage/image-storage';

export interface RenderClipInput {
  asset: MediaAsset;
  startSeconds: number;
  endSeconds: number;
  /** With times from the clip's own start. */
  words: TimedWord[];
  captionStyle: ClipCaptionStyle;
  quality: 'PREVIEW' | 'EXPORT';
  watermark: boolean;
}

const MAX_REDIRECTS = 5;
const IMPORT_TIMEOUT_MS = 60 * 60_000;
const VIDEO_TYPES: Record<string, string> = {
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
  'video/webm': '.webm',
};

/** The heavy video work, called from worker jobs only: read, transcribe, render, compare. */
@Injectable()
export class MediaProcessingService implements OnModuleInit {
  private readonly publicBaseUrl: string;
  private readonly production: boolean;

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: ImageStorage,
    private readonly queue: MediaQueue,
    private readonly ffmpeg: Ffmpeg,
    private readonly renderer: ClipRenderer,
    private readonly speech: SpeechToText,
    config: ConfigService<Env, true>,
  ) {
    this.publicBaseUrl = config.get('PUBLIC_ASSET_BASE_URL', { infer: true }).replace(/\/+$/, '');
    this.production = config.get('NODE_ENV', { infer: true }) === 'production';
  }

  onModuleInit(): void {
    this.queue.register('PROBE_ASSET', {
      run: async (assetId) => {
        await this.probe(await this.requireAsset(assetId));
      },
      onFailed: async (assetId) => {
        await this.prisma.mediaAsset.update({ where: { id: assetId }, data: { status: 'FAILED' } });
      },
    });
  }

  /** The video's length and size, read once and remembered. */
  async probe(asset: MediaAsset): Promise<MediaAsset> {
    if (asset.durationSeconds !== null) return asset;
    const info = await this.ffmpeg.probe(await this.locationOf(asset.sourceUrl));
    return this.prisma.mediaAsset.update({
      where: { id: asset.id },
      data: { durationSeconds: info.durationSeconds, width: info.width, height: info.height },
    });
  }

  /** What is said in the video. Done once per video and shared by everyone cutting from it. */
  async transcribe(asset: MediaAsset, language: string): Promise<TimedWord[]> {
    const saved = await this.prisma.mediaTranscript.findUnique({ where: { assetId: asset.id } });
    if (saved) return saved.words as unknown as TimedWord[];
    const { durationSeconds } = await this.probe(asset);
    const result = await this.inWorkFolder(async (folder): Promise<Transcription> => {
      const audio = join(folder, 'audio.mp3');
      const location = await this.locationOf(asset.sourceUrl);
      const info = await this.ffmpeg.probe(location);
      if (!info.hasAudio) throw new PermanentJobError('This video has no sound to find clips in.');
      await this.ffmpeg.extractAudio(location, audio);
      return this.speech.transcribe(audio, { language, durationSeconds: durationSeconds ?? 0 });
    });
    if (result.words.length === 0) {
      throw new PermanentJobError('Nobody speaks in this video, so there are no clips to find.');
    }
    const words = result.words as unknown as object[];
    await this.prisma.mediaTranscript.upsert({
      where: { assetId: asset.id },
      create: { assetId: asset.id, language: result.language, provider: result.provider, words },
      update: {},
    });
    return result.words;
  }

  /** Renders the clip, stores it and returns its public URL. */
  render(input: RenderClipInput): Promise<string> {
    return this.inWorkFolder(async (folder) => {
      const outputPath = join(folder, 'clip.mp4');
      const { asset, ...rest } = input;
      await this.renderer.render({
        ...rest,
        source: await this.locationOf(asset.sourceUrl),
        outputPath,
      });
      const key = `clips/${randomUUID()}.mp4`;
      await this.storage.putFile(key, outputPath, 'video/mp4');
      return `${this.publicBaseUrl}/${key}`;
    });
  }

  async inspect(url: string): Promise<VideoInfo & { fingerprint: string }> {
    const location = await this.locationOf(url);
    const [info, fingerprint] = await Promise.all([
      this.ffmpeg.probe(location),
      this.renderer.fingerprint(location),
    ]);
    return { ...info, fingerprint };
  }

  /**
   * Copies a video a brand linked to into Zeyoo's storage, so it can be previewed and cut
   * in the app. Null when the link is a web page rather than a video file.
   */
  async importVideo(url: string, ownerUserId: string): Promise<MediaAsset | null> {
    const response = await this.openPublicUrl(url);
    const contentType = response.headers.get('content-type')?.split(';')[0].trim() ?? '';
    const extension = VIDEO_TYPES[contentType];
    const { body } = response;
    if (!response.ok || !extension || !body) {
      await body?.cancel();
      return null;
    }
    return this.inWorkFolder(async (folder) => {
      const path = join(folder, `source${extension}`);
      await pipeline(
        Readable.fromWeb(body as Parameters<typeof Readable.fromWeb>[0]),
        limitBytes(SOURCE_VIDEO_MAX_BYTES),
        createWriteStream(path),
      );
      const info = await this.ffmpeg.probe(path);
      const key = `sources/${randomUUID()}${extension}`;
      await this.storage.putFile(key, path, contentType);
      return this.prisma.mediaAsset.create({
        data: {
          ownerUserId,
          kind: 'VIDEO',
          status: 'READY',
          sourceUrl: `${this.publicBaseUrl}/${key}`,
          durationSeconds: info.durationSeconds,
          width: info.width,
          height: info.height,
        },
      });
    });
  }

  downloadUrl(url: string, fileName: string): Promise<string> {
    const DOWNLOAD_TTL_SECONDS = 60 * 60;
    return this.storage.downloadUrl(this.keyOf(url), fileName, DOWNLOAD_TTL_SECONDS);
  }

  async removeFiles(urls: (string | null)[]): Promise<void> {
    for (const url of urls) if (url) await this.storage.remove(this.keyOf(url));
  }

  private async requireAsset(assetId: string): Promise<MediaAsset> {
    const asset = await this.prisma.mediaAsset.findUnique({ where: { id: assetId } });
    if (!asset) throw new PermanentJobError('The video no longer exists.');
    return asset;
  }

  /** Follows redirects by hand, so none of them can lead into Zeyoo's own network. */
  private async openPublicUrl(start: string): Promise<Response> {
    const signal = AbortSignal.timeout(IMPORT_TIMEOUT_MS);
    let url = start;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const allowed =
        urlProblem(url, this.production) === null &&
        (await resolvesToPublicAddress(url, this.production));
      if (!allowed) throw new PermanentJobError('The link must point to a public https address.');
      const response = await fetch(url, { redirect: 'manual', signal });
      const next = response.headers.get('location');
      if (response.status < 300 || response.status >= 400 || !next) return response;
      await response.body?.cancel();
      url = new URL(next, url).toString();
    }
    throw new PermanentJobError('The link redirects too many times.');
  }

  private locationOf(url: string): Promise<string> {
    return this.storage.readLocation(this.keyOf(url));
  }

  private keyOf(url: string): string {
    if (!url.startsWith(`${this.publicBaseUrl}/`)) {
      throw new PermanentJobError('The video is not in Zeyoo storage.');
    }
    return url.slice(this.publicBaseUrl.length + 1);
  }

  private async inWorkFolder<T>(work: (folder: string) => Promise<T>): Promise<T> {
    const folder = await mkdtemp(join(tmpdir(), 'zeyoo-media-'));
    try {
      return await work(folder);
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  }
}

function limitBytes(limit: number): Transform {
  let seen = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      seen += chunk.length;
      if (seen > limit) done(new PermanentJobError('The linked video is larger than 4 GB.'));
      else done(null, chunk);
    },
  });
}
