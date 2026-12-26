export interface TimedWord {
  text: string;
  /** Seconds. */
  start: number;
  end: number;
}

export interface CaptionLine {
  words: TimedWord[];
  start: number;
  end: number;
}

const MAX_WORDS = 4;
const MAX_CHARACTERS = 24;
const MAX_SECONDS = 2.6;
/** A pause this long starts a new line. */
const PAUSE = 0.6;
/** A line stays up briefly after its last word, unless the next one is due. */
const LINGER = 0.35;
const SENTENCE_END = /[.!?؟…،,]$/;

/** Splits spoken words into the short lines shown one at a time. */
export function toCaptionLines(words: TimedWord[]): CaptionLine[] {
  const lines: CaptionLine[] = [];
  let current: TimedWord[] = [];
  const flush = (): void => {
    if (current.length === 0) return;
    lines.push({
      words: current,
      start: current[0].start,
      end: current[current.length - 1].end,
    });
    current = [];
  };
  for (const word of words) {
    const last = current[current.length - 1];
    if (last) {
      const length = current.reduce((sum, { text }) => sum + text.length + 1, word.text.length);
      if (
        current.length >= MAX_WORDS ||
        length > MAX_CHARACTERS ||
        word.end - current[0].start > MAX_SECONDS ||
        word.start - last.end > PAUSE ||
        SENTENCE_END.test(last.text)
      ) {
        flush();
      }
    }
    current.push(word);
  }
  flush();
  return lines.map((line, index) => ({
    ...line,
    end: Math.min(line.end + LINGER, lines[index + 1]?.start ?? Infinity),
  }));
}

/** The words inside a clip, with times from the clip's own start. */
export function wordsWithin(words: TimedWord[], start: number, end: number): TimedWord[] {
  return words
    .filter((word) => word.end > start && word.start < end)
    .map((word) => ({
      text: word.text,
      start: Math.max(0, word.start - start),
      end: Math.min(end, word.end) - start,
    }));
}

const RTL = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/;

export const isRightToLeft = (text: string): boolean => RTL.test(text);

/**
 * The order words are drawn from left to right. An Arabic line reads from the right, but
 * neighbouring Latin words or numbers inside it keep their own left-to-right order.
 */
export function visualOrder(words: string[]): number[] {
  const indexes = words.map((_, index) => index);
  if (!words.some(isRightToLeft)) return indexes;
  const runs: number[][] = [];
  for (const index of indexes) {
    const last = runs[runs.length - 1];
    if (last && !isRightToLeft(words[index]) && !isRightToLeft(words[last[last.length - 1]])) {
      last.push(index);
    } else {
      runs.push([index]);
    }
  }
  return runs.reverse().flat();
}
