import { hashSound, isSameSound, SOUND } from './sound-print';

/**
 * A perceptual fingerprint of a video, in two parts. The picture is one 64-bit "difference
 * hash" for every half second, so the same clip is recognised after re-encoding, resizing, a
 * caption style change or a slightly different start; the sound is described in sound-print.
 * The picture alone cannot tell two moments of a podcast apart, as the shot hardly changes,
 * and the sound alone cannot tell two clips with the same music apart. Only the middle 9:16 slice is hashed, above where captions sit,
 * so a wide clip and its vertical crop match too.
 */
export const FINGERPRINT = {
  framesPerSecond: 2,
  /** A frame is 9 x 8 brightness values; each hash bit compares two neighbours. */
  columns: 9,
  rows: 8,
  /** Bits that may differ between two frames that show the same thing. */
  maxBitDistance: 12,
  /** How much of the shorter clip must match for the two to be the same clip. */
  minMatchedShare: 0.7,
  /** Shorter matches than this many frames are coincidence. */
  minFrames: 6,
  /**
   * A picture that also matches itself this well at other times is a still shot, so it is
   * no proof on its own.
   */
  stillShare: 0.5,
  /** Two seconds: closer than this, frames of any clip look alike. */
  stillGap: 4,
} as const;

/** The ffmpeg filter that produces the frames `hashFrames` reads. */
export const FINGERPRINT_FILTER = [
  `fps=${FINGERPRINT.framesPerSecond}`,
  "crop='min(iw,ih*9/16)':'ih*0.62':'(iw-ow)/2':'ih*0.04'",
  `scale=${FINGERPRINT.columns}:${FINGERPRINT.rows}:flags=area`,
].join(',');

const FRAME_SIZE = FINGERPRINT.columns * FINGERPRINT.rows;
/** Frames flatter than this (black, white, a fade) say nothing about the clip. */
const MIN_CONTRAST = 12;
const BLANK = '-';

/** The fingerprint as stored: picture hashes, then sound hashes, in hexadecimal. */
export function toFingerprint(pixels: Buffer, pcm: Buffer | null): string {
  const picture: string[] = [];
  for (let offset = 0; offset + FRAME_SIZE <= pixels.length; offset += FRAME_SIZE) {
    picture.push(hashFrame(pixels.subarray(offset, offset + FRAME_SIZE)));
  }
  const sound = pcm
    ? hashSound(pcm).map((hash) => (hash === null ? BLANK : hash.toString(16)))
    : [];
  return `${picture.join(',')}|${sound.join(',')}`;
}

function hashFrame(frame: Buffer): string {
  if (Math.max(...frame) - Math.min(...frame) < MIN_CONTRAST) return BLANK;
  let hash = 0n;
  for (let row = 0; row < FINGERPRINT.rows; row += 1) {
    for (let column = 0; column < FINGERPRINT.columns - 1; column += 1) {
      const at = row * FINGERPRINT.columns + column;
      hash = (hash << 1n) | (frame[at] > frame[at + 1] ? 1n : 0n);
    }
  }
  return hash.toString(16).padStart(16, '0');
}

/** SAME is certain enough to refuse a clip; SIMILAR needs a person to look. */
export type ClipLikeness = 'SAME' | 'SIMILAR' | 'DIFFERENT';

export function compareClips(first: string, second: string): ClipLikeness {
  const [a, b] = [parse(first), parse(second)];
  const picture = samePicture(a.picture, b.picture);
  const sameSound = isSameSound(a.sound, b.sound, FINGERPRINT.minMatchedShare);
  if (picture !== null && sameSound) return 'SAME';
  if (sameSound) return 'SIMILAR';
  if (picture === null) return 'DIFFERENT';
  const cannotHear = !hasSound(a.sound) || !hasSound(b.sound);
  // A shot that never changes is only told apart by its sound. Any other picture that lines
  // up may be a copy with new sound, or the same looping background under new words.
  if (picture === 'STILL') return cannotHear ? 'SIMILAR' : 'DIFFERENT';
  return cannotHear ? 'SAME' : 'SIMILAR';
}

type Frames = (bigint | null)[];

/** Whether most of the shorter picture lines up with the other, and whether that proves it. */
function samePicture(first: Frames, second: Frames): 'DISTINCT' | 'STILL' | null {
  const [short, long] = first.length <= second.length ? [first, second] : [second, first];
  const needed = Math.max(
    FINGERPRINT.minFrames,
    Math.ceil(short.length * FINGERPRINT.minMatchedShare),
  );
  for (let shift = needed - short.length; shift <= long.length - needed; shift += 1) {
    if (matchedFrames(short, long, shift).matched >= needed) {
      return isStill(short) ? 'STILL' : 'DISTINCT';
    }
  }
  return null;
}

/** Whether a clip looks the same all the way through, as with one person talking. */
function isStill(frames: Frames): boolean {
  let compared = 0;
  let matched = 0;
  for (let shift = FINGERPRINT.stillGap; shift < frames.length; shift += 1) {
    const result = matchedFrames(frames, frames, shift);
    compared += result.compared;
    matched += result.matched;
  }
  return compared === 0 || matched / compared >= FINGERPRINT.stillShare;
}

function matchedFrames(
  short: Frames,
  long: Frames,
  shift: number,
): { compared: number; matched: number } {
  let compared = 0;
  let matched = 0;
  for (let at = 0; at < short.length; at += 1) {
    const left = short[at];
    const right = long[at + shift];
    if (left == null || right == null) continue;
    compared += 1;
    if (bitDistance(left, right) <= FINGERPRINT.maxBitDistance) matched += 1;
  }
  return { compared, matched };
}

function hasSound(sound: (number | null)[]): boolean {
  return sound.filter((hash) => hash !== null).length >= SOUND.minFrames;
}

function parse(fingerprint: string): { picture: Frames; sound: (number | null)[] } {
  const [picture, sound] = fingerprint.split('|');
  const read = <T>(part: string | undefined, toHash: (text: string) => T): (T | null)[] =>
    part ? part.split(',').map((hash) => (hash === BLANK ? null : toHash(hash))) : [];
  return {
    picture: read(picture, (hash) => BigInt(`0x${hash}`)),
    sound: read(sound, (hash) => Number.parseInt(hash, 16)),
  };
}

function bitDistance(first: bigint, second: bigint): number {
  let difference = first ^ second;
  let bits = 0;
  while (difference > 0n) {
    difference &= difference - 1n;
    bits += 1;
  }
  return bits;
}
