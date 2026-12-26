import type { TimedWord } from '@modules/media/media.public';

/** One sentence (or breath) of a transcript; clips are made of whole ones. */
export interface TranscriptLine {
  text: string;
  start: number;
  end: number;
}

export interface Range {
  start: number;
  end: number;
}

export interface PickedMoment {
  /** Line numbers in the transcript, first and last included. */
  fromLine: number;
  toLine: number;
  hook: string;
  reason: string;
  postCaption: string;
  /** 1 to 100. */
  score: number;
}

export const CLIP_LENGTH = { min: 15, max: 60, suggestions: 10 } as const;

const PAUSE = 0.8;
const MAX_LINE_WORDS = 28;
const SENTENCE_END = /[.!?؟]["'»)]*$/;
/** Room around the words so a clip does not start or stop mid-breath. */
const PADDING = 0.15;

export function toLines(words: TimedWord[]): TranscriptLine[] {
  const lines: TranscriptLine[] = [];
  let current: TimedWord[] = [];
  words.forEach((word, index) => {
    current.push(word);
    const next = words[index + 1];
    if (
      !next ||
      SENTENCE_END.test(word.text) ||
      next.start - word.end > PAUSE ||
      current.length >= MAX_LINE_WORDS
    ) {
      lines.push({
        text: current.map(({ text }) => text).join(' '),
        start: current[0].start,
        end: word.end,
      });
      current = [];
    }
  });
  return lines;
}

/** Splits a long transcript into parts that fit one model call, keeping line numbers. */
export function toChunks(
  lines: TranscriptLine[],
  maxCharacters: number,
): { first: number; lines: TranscriptLine[] }[] {
  const chunks: { first: number; lines: TranscriptLine[] }[] = [];
  let size = 0;
  lines.forEach((line, index) => {
    if (chunks.length === 0 || size + line.text.length > maxCharacters) {
      chunks.push({ first: index, lines: [] });
      size = 0;
    }
    chunks[chunks.length - 1].lines.push(line);
    size += line.text.length + 16;
  });
  return chunks;
}

/**
 * The picked moments as real clips, best first: whole lines, 15 to 60 seconds, not
 * overlapping each other or a moment that is already posted.
 */
export function toClips(
  lines: TranscriptLine[],
  picked: PickedMoment[],
  taken: Range[],
): (PickedMoment & Range)[] {
  const clips: (PickedMoment & Range)[] = [];
  for (const moment of [...picked].sort((a, b) => b.score - a.score)) {
    if (clips.length >= CLIP_LENGTH.suggestions) break;
    const range = fitLength(lines, moment.fromLine, moment.toLine);
    if (range && ![...taken, ...clips].some((other) => overlapShare(range, other) > 0.4)) {
      clips.push({ ...moment, ...range });
    }
  }
  return clips;
}

function fitLength(lines: TranscriptLine[], from: number, to: number): Range | null {
  if (!lines[from] || to < from) return null;
  let last = Math.min(to, lines.length - 1);
  const length = (until: number): number => lines[until].end - lines[from].start;
  while (last > from && length(last) > CLIP_LENGTH.max) last -= 1;
  while (last < lines.length - 1 && length(last) < CLIP_LENGTH.min) last += 1;
  if (length(last) < CLIP_LENGTH.min || length(last) > CLIP_LENGTH.max) return null;
  return { start: Math.max(0, lines[from].start - PADDING), end: lines[last].end + PADDING };
}

/** How much of the shorter range the two share. */
export function overlapShare(a: Range, b: Range): number {
  const shared = Math.min(a.end, b.end) - Math.max(a.start, b.start);
  return Math.max(0, shared) / Math.min(a.end - a.start, b.end - b.start);
}
