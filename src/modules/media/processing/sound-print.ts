/**
 * A fingerprint of a clip's sound: 32 bits for every 46 ms, each telling whether the energy
 * between two neighbouring pitch bands rose or fell (Haitsma and Kalker, 2002). The same
 * sound keeps most of its bits after re-encoding; different speech agrees on about half.
 */
export const SOUND = {
  sampleRate: 5_512,
  window: 2_048,
  hop: 256,
  bands: 33,
  lowestHz: 300,
  highestHz: 2_000,
  /** Share of bits that may differ in the same sound. */
  maxBitError: 0.35,
  /** Shorter matches than this say little; about five seconds. */
  minFrames: 108,
} as const;

/** Average level below which a moment counts as silence. */
const SILENCE = 60;

const HANN = Float64Array.from(
  { length: SOUND.window },
  (_, at) => 0.5 - 0.5 * Math.cos((2 * Math.PI * at) / SOUND.window),
);

/** First FFT bin of each band, evenly spaced to the ear. */
const BAND_EDGES = Array.from({ length: SOUND.bands + 1 }, (_, band) => {
  const hertz = SOUND.lowestHz * (SOUND.highestHz / SOUND.lowestHz) ** (band / SOUND.bands);
  return Math.round((hertz * SOUND.window) / SOUND.sampleRate);
});

/** One hash per step; null where it is silent. `pcm` is 16-bit mono at `SOUND.sampleRate`. */
export function hashSound(pcm: Buffer): (number | null)[] {
  const count = Math.floor(pcm.length / 2);
  const hashes: (number | null)[] = [];
  let previous: number[] | null = null;
  for (let start = 0; start + SOUND.window <= count; start += SOUND.hop) {
    const real = new Float64Array(SOUND.window);
    let level = 0;
    for (let at = 0; at < SOUND.window; at += 1) {
      const sample = pcm.readInt16LE((start + at) * 2);
      level += Math.abs(sample);
      real[at] = sample * HANN[at];
    }
    const energies = bandEnergies(real);
    const silent = level / SOUND.window < SILENCE;
    hashes.push(previous && !silent ? hashStep(energies, previous) : null);
    previous = energies;
  }
  return hashes;
}

/** Whether the shorter sound is, for most of its length, part of the longer one. */
export function isSameSound(
  first: (number | null)[],
  second: (number | null)[],
  minShare: number,
): boolean {
  const [short, long] = first.length <= second.length ? [first, second] : [second, first];
  const needed = Math.max(SOUND.minFrames, Math.ceil(short.length * minShare));
  for (let shift = needed - short.length; shift <= long.length - needed; shift += 1) {
    let compared = 0;
    let wrong = 0;
    for (let at = Math.max(0, -shift); at < short.length && at + shift < long.length; at += 1) {
      const left = short[at];
      const right = long[at + shift];
      if (left === null || right === null) continue;
      compared += 1;
      wrong += countBits(left ^ right);
    }
    if (compared >= SOUND.minFrames && wrong / (compared * 32) <= SOUND.maxBitError) return true;
  }
  return false;
}

function hashStep(now: number[], before: number[]): number {
  let hash = 0;
  for (let band = 0; band < SOUND.bands - 1; band += 1) {
    const rise = now[band] - now[band + 1] - (before[band] - before[band + 1]);
    hash = (hash << 1) | (rise > 0 ? 1 : 0);
  }
  return hash >>> 0;
}

function bandEnergies(real: Float64Array): number[] {
  const imaginary = new Float64Array(real.length);
  transform(real, imaginary);
  return Array.from({ length: SOUND.bands }, (_, band) => {
    let energy = 0;
    const last = Math.max(BAND_EDGES[band] + 1, BAND_EDGES[band + 1]);
    for (let bin = BAND_EDGES[band]; bin < last; bin += 1) {
      energy += real[bin] ** 2 + imaginary[bin] ** 2;
    }
    return energy;
  });
}

/** Radix-2 fast Fourier transform, in place. */
function transform(real: Float64Array, imaginary: Float64Array): void {
  const size = real.length;
  for (let at = 1, swap = 0; at < size; at += 1) {
    let bit = size >> 1;
    for (; swap & bit; bit >>= 1) swap ^= bit;
    swap ^= bit;
    if (at < swap) {
      [real[at], real[swap]] = [real[swap], real[at]];
      [imaginary[at], imaginary[swap]] = [imaginary[swap], imaginary[at]];
    }
  }
  for (let length = 2; length <= size; length <<= 1) {
    const angle = (-2 * Math.PI) / length;
    for (let start = 0; start < size; start += length) {
      for (let at = 0; at < length / 2; at += 1) {
        const cos = Math.cos(angle * at);
        const sin = Math.sin(angle * at);
        const even = start + at;
        const odd = even + length / 2;
        const re = real[odd] * cos - imaginary[odd] * sin;
        const im = real[odd] * sin + imaginary[odd] * cos;
        real[odd] = real[even] - re;
        imaginary[odd] = imaginary[even] - im;
        real[even] += re;
        imaginary[even] += im;
      }
    }
  }
}

function countBits(value: number): number {
  let bits = value - ((value >>> 1) & 0x55555555);
  bits = (bits & 0x33333333) + ((bits >>> 2) & 0x33333333);
  return (((bits + (bits >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}
