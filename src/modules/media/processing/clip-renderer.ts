import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Injectable } from '@nestjs/common';
import { ClipCaptionStyle } from '@prisma/client';
import { CAPTION_STRIP, paintCaption, paintNothing, paintWatermark } from './caption-painter';
import { TimedWord, toCaptionLines } from './captions';
import { FaceFinder } from './face-finder';
import { Ffmpeg } from './ffmpeg';
import { FINGERPRINT_FILTER, toFingerprint } from './fingerprint';
import { SOUND } from './sound-print';
import { cropFilter, planReframe } from './reframe';

export interface RenderInput {
  /** File path or URL of the source. */
  source: string;
  startSeconds: number;
  endSeconds: number;
  /** With times from the clip's own start. */
  words: TimedWord[];
  captionStyle: ClipCaptionStyle;
  quality: 'PREVIEW' | 'EXPORT';
  watermark: boolean;
  outputPath: string;
}

const SIZE = {
  PREVIEW: { width: 540, height: 960, crf: 28, preset: 'veryfast' },
  EXPORT: { width: 1080, height: 1920, crf: 20, preset: 'fast' },
} as const;
const FRAME_RATE = 30;
/** Captions sit in the lower third, clear of the platforms' own buttons. */
const CAPTION_TOP = 0.62;

/** Turns a moment of a wide source into a vertical clip with captions burned in. */
@Injectable()
export class ClipRenderer {
  constructor(
    private readonly ffmpeg: Ffmpeg,
    private readonly faces: FaceFinder,
  ) {}

  async render(input: RenderInput): Promise<void> {
    const work = await mkdtemp(join(tmpdir(), 'zeyoo-clip-'));
    try {
      const duration = input.endSeconds - input.startSeconds;
      const info = await this.ffmpeg.probe(input.source);
      const samples = await this.faces.track(input.source, input.startSeconds, duration, info);
      const crop = cropFilter(planReframe(info.width, info.height, samples));
      const size = SIZE[input.quality];

      const inputs = ['-ss', String(input.startSeconds), '-t', String(duration), '-i', input.source];
      const filters = [
        `[0:v]setpts=PTS-STARTPTS,fps=${FRAME_RATE},${crop},` +
          `scale=${size.width}:${size.height}:force_original_aspect_ratio=increase,` +
          `crop=${size.width}:${size.height},setsar=1[base]`,
      ];
      let last = 'base';
      let next = 1;
      if (input.captionStyle !== 'NONE' && input.words.length > 0) {
        const list = await this.paintTrack(input.words, input.captionStyle, duration, work);
        inputs.push('-f', 'concat', '-safe', '0', '-i', list);
        const height = Math.round((CAPTION_STRIP.height * size.width) / CAPTION_STRIP.width);
        filters.push(
          `[${next}:v]fps=${FRAME_RATE},format=rgba,scale=${size.width}:${height}[captions]`,
          `[${last}][captions]overlay=0:${Math.round(size.height * CAPTION_TOP)}:eof_action=pass[captioned]`,
        );
        last = 'captioned';
        next += 1;
      }
      if (input.watermark) {
        const mark = join(work, 'mark.png');
        await writeFile(mark, paintWatermark());
        inputs.push('-i', mark);
        filters.push(
          `[${next}:v]scale=${Math.round(size.width * 0.2)}:-1[mark]`,
          `[${last}][mark]overlay=W-w-${Math.round(size.width * 0.04)}:${Math.round(size.height * 0.05)}[marked]`,
        );
        last = 'marked';
      }
      await this.ffmpeg.run([
        ...inputs,
        ...['-filter_complex', filters.join(';'), '-map', `[${last}]`, '-map', '0:a?'],
        ...['-t', String(duration), '-c:v', 'libx264', '-preset', size.preset],
        ...['-crf', String(size.crf), '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k'],
        ...['-movflags', '+faststart', input.outputPath],
      ]);
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }

  async fingerprint(source: string, startSeconds?: number, duration?: number): Promise<string> {
    const range = { start: startSeconds, duration };
    const { hasAudio } = await this.ffmpeg.probe(source);
    const [pixels, pcm] = await Promise.all([
      this.ffmpeg.frames(source, { filter: FINGERPRINT_FILTER, pixelFormat: 'gray', ...range }),
      hasAudio ? this.ffmpeg.samples(source, { rate: SOUND.sampleRate, ...range }) : null,
    ]);
    return toFingerprint(pixels, pcm);
  }

  /** One image per caption line (or per spoken word), listed with how long each shows. */
  private async paintTrack(
    words: TimedWord[],
    style: Exclude<ClipCaptionStyle, 'NONE'>,
    duration: number,
    work: string,
  ): Promise<string> {
    const nothing = join(work, 'nothing.png');
    await writeFile(nothing, paintNothing());
    const entries: string[] = [];
    let at = 0;
    let shown = nothing;
    const show = (file: string, until: number): void => {
      const seconds = Math.min(until, duration) - at;
      if (seconds <= 0) return;
      entries.push(`file '${file}'`, `duration ${seconds.toFixed(3)}`);
      at += seconds;
      shown = file;
    };
    let painted = 0;
    const paint = async (line: TimedWord[], spoken: number | null): Promise<string> => {
      const file = join(work, `caption-${(painted += 1)}.png`);
      await writeFile(file, paintCaption(line, style, spoken));
      return file;
    };
    for (const line of toCaptionLines(words)) {
      show(nothing, line.start);
      if (style !== 'HIGHLIGHT') {
        show(await paint(line.words, null), line.end);
        continue;
      }
      for (let index = 0; index < line.words.length; index += 1) {
        const until = line.words[index + 1]?.start ?? line.end;
        show(await paint(line.words, index), until);
      }
    }
    show(nothing, duration);
    // The concat reader ignores the last duration unless the file is named once more.
    entries.push(`file '${shown}'`);
    const list = join(work, 'captions.txt');
    await writeFile(list, `ffconcat version 1.0\n${entries.join('\n')}\n`);
    return list;
  }
}
