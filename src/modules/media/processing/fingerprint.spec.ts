import { compareClips, FINGERPRINT, toFingerprint } from './fingerprint';
import { SOUND } from './sound-print';

const FRAME = FINGERPRINT.columns * FINGERPRINT.rows;
const SECONDS = 12;

/** Repeatable noise, so a failing test fails every time. */
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state / 2_147_483_648;
  };
}

/** Frames that all differ, or one frame held still. */
function picture(seed: number, still = false): Buffer {
  const next = random(seed);
  const frame = (): number[] => Array.from({ length: FRAME }, () => Math.floor(next() * 256));
  const held = frame();
  const count = SECONDS * FINGERPRINT.framesPerSecond;
  return Buffer.from(Array.from({ length: count }, () => (still ? held : frame())).flat());
}

/** Tones that change five times a second, like speech; `volume` stands in for re-encoding. */
function sound(seed: number, volume = 8_000): Buffer {
  const next = random(seed);
  const pcm = Buffer.alloc(SECONDS * SOUND.sampleRate * 2);
  let tones: number[] = [];
  for (let at = 0; at < SECONDS * SOUND.sampleRate; at += 1) {
    if (at % 1_100 === 0) tones = Array.from({ length: 4 }, () => 300 + next() * 1_700);
    const wave = tones.reduce(
      (sum, hertz) => sum + Math.sin((2 * Math.PI * hertz * at) / SOUND.sampleRate),
      0,
    );
    pcm.writeInt16LE(Math.round((wave / 4) * volume), at * 2);
  }
  return pcm;
}

describe('compareClips', () => {
  it('recognises the same clip, louder or quieter', () => {
    const first = toFingerprint(picture(1), sound(1));
    expect(compareClips(first, toFingerprint(picture(1), sound(1, 3_000)))).toBe('SAME');
  });

  it('tells two moments of an unchanging shot apart by their sound', () => {
    const first = toFingerprint(picture(1, true), sound(1));
    expect(compareClips(first, toFingerprint(picture(1, true), sound(2)))).toBe('DIFFERENT');
    expect(compareClips(first, toFingerprint(picture(1, true), sound(1)))).toBe('SAME');
  });

  it('recognises a distinctive picture without sound, and asks a person if the sound differs', () => {
    const first = toFingerprint(picture(1), sound(1));
    expect(compareClips(first, toFingerprint(picture(1), sound(2)))).toBe('SIMILAR');
    expect(compareClips(first, toFingerprint(picture(1), null))).toBe('SAME');
  });

  it('leaves the same music under different pictures to a person', () => {
    const first = toFingerprint(picture(1), sound(1));
    expect(compareClips(first, toFingerprint(picture(2), sound(1)))).toBe('SIMILAR');
  });

  it('leaves an unchanging shot without sound to a person', () => {
    const first = toFingerprint(picture(1, true), null);
    expect(compareClips(first, toFingerprint(picture(1, true), sound(1)))).toBe('SIMILAR');
  });

  it('says different clips are different', () => {
    const first = toFingerprint(picture(1), sound(1));
    expect(compareClips(first, toFingerprint(picture(2), sound(2)))).toBe('DIFFERENT');
  });
});
