import { spawn } from 'node:child_process';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Env } from '@platform/config/env.schema';

export interface VideoInfo {
  durationSeconds: number;
  /** Size as shown, after any rotation the phone recorded. */
  width: number;
  height: number;
  hasAudio: boolean;
}

/** The file is not a video ffmpeg can read; trying again will not help. */
export class UnreadableVideoError extends Error {}

interface ProbeOutput {
  streams?: {
    codec_type?: string;
    width?: number;
    height?: number;
    side_data_list?: { rotation?: number }[];
  }[];
  format?: { duration?: string };
}

const MINUTE = 60_000;
const STDERR_KEPT = 2_000;

/** Runs ffmpeg and ffprobe. Inputs are file paths or URLs ffmpeg reads in ranges. */
@Injectable()
export class Ffmpeg {
  private readonly ffmpeg: string;
  private readonly ffprobe: string;

  constructor(config: ConfigService<Env, true>) {
    this.ffmpeg = config.get('FFMPEG_PATH', { infer: true });
    this.ffprobe = config.get('FFPROBE_PATH', { infer: true });
  }

  async probe(input: string): Promise<VideoInfo> {
    let output: ProbeOutput;
    try {
      const raw = await this.exec(this.ffprobe, [
        ...['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams'],
        input,
      ]);
      output = JSON.parse(raw.toString('utf8')) as ProbeOutput;
    } catch (error) {
      throw new UnreadableVideoError(`Could not read the video: ${(error as Error).message}`);
    }
    const video = output.streams?.find((stream) => stream.codec_type === 'video');
    const durationSeconds = Number(output.format?.duration);
    if (!video?.width || !video.height || !(durationSeconds > 0)) {
      throw new UnreadableVideoError('The file has no video in it.');
    }
    const rotation = Math.abs(video.side_data_list?.find((data) => data.rotation)?.rotation ?? 0);
    const sideways = rotation % 180 === 90;
    return {
      durationSeconds,
      width: sideways ? video.height : video.width,
      height: sideways ? video.width : video.height,
      hasAudio: Boolean(output.streams?.some((stream) => stream.codec_type === 'audio')),
    };
  }

  /** The sound only, small enough to send to a speech service. */
  async extractAudio(input: string, outputPath: string): Promise<void> {
    await this.run([
      ...['-i', input, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '48k', outputPath],
    ]);
  }

  /** Raw frames at a small size, for fingerprints and face finding. */
  frames(
    input: string,
    options: { filter: string; pixelFormat: 'gray' | 'rgb24'; start?: number; duration?: number },
  ): Promise<Buffer> {
    return this.exec(this.ffmpeg, [
      ...['-v', 'error', '-nostdin'],
      ...rangeArgs(input, options),
      ...['-an', '-vf', options.filter, '-f', 'rawvideo', '-pix_fmt', options.pixelFormat, 'pipe:1'],
    ]);
  }

  /** The sound as raw 16-bit mono samples, for fingerprints. */
  samples(
    input: string,
    options: { rate: number; start?: number; duration?: number },
  ): Promise<Buffer> {
    return this.exec(this.ffmpeg, [
      ...['-v', 'error', '-nostdin'],
      ...rangeArgs(input, options),
      ...['-vn', '-ac', '1', '-ar', String(options.rate), '-f', 's16le', 'pipe:1'],
    ]);
  }

  async run(args: string[]): Promise<void> {
    await this.exec(this.ffmpeg, ['-v', 'error', '-nostdin', '-y', ...args]);
  }

  private exec(command: string, args: string[], timeoutMs = 30 * MINUTE): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
      const chunks: Buffer[] = [];
      let stderr = '';
      const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
      child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
      child.stderr.on('data', (chunk: Buffer) => {
        stderr = (stderr + chunk.toString('utf8')).slice(-STDERR_KEPT);
      });
      child.on('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve(Buffer.concat(chunks));
        else reject(new Error(`${command} stopped with ${code ?? 'a timeout'}: ${stderr.trim()}`));
      });
    });
  }
}

function rangeArgs(input: string, range: { start?: number; duration?: number }): string[] {
  return [
    ...(range.start !== undefined ? ['-ss', String(range.start)] : []),
    ...['-i', input],
    ...(range.duration !== undefined ? ['-t', String(range.duration)] : []),
  ];
}
