/** Where the speaker's face is, as a share of the frame's width (0 left, 1 right). */
export interface FaceSample {
  at: number;
  centre: number | null;
}

export interface Pan {
  /** Seconds into the clip the move starts. */
  at: number;
  /** Left edge of the crop after the move, in source pixels. */
  x: number;
}

export interface Reframe {
  cropWidth: number;
  cropHeight: number;
  startX: number;
  pans: Pan[];
}

const TARGET_RATIO = 9 / 16;
/** The crop stays put until the face drifts this far (share of the crop's width). */
const DEAD_ZONE = 0.18;
/** A new position must hold this long before the crop follows it, so it never twitches. */
const SETTLE_SAMPLES = 2;
export const PAN_SECONDS = 0.4;

const even = (value: number): number => Math.max(2, Math.round(value / 2) * 2);

/**
 * How to cut a vertical 9:16 window out of a wider frame. It follows the speaker's face,
 * holding still while they move a little, and stays in the centre when no face is found.
 */
export function planReframe(width: number, height: number, samples: FaceSample[]): Reframe {
  if (width / height <= TARGET_RATIO) {
    // Already vertical (or taller): trim the top and bottom instead.
    return { cropWidth: even(width), cropHeight: even(width / TARGET_RATIO), startX: 0, pans: [] };
  }
  const cropWidth = even(height * TARGET_RATIO);
  const leftFor = (centre: number): number =>
    Math.round(Math.min(width - cropWidth, Math.max(0, centre * width - cropWidth / 2)));
  const found = samples.filter((sample) => sample.centre !== null) as {
    at: number;
    centre: number;
  }[];
  const base = { cropWidth, cropHeight: even(height) };
  if (found.length === 0) return { ...base, startX: leftFor(0.5), pans: [] };

  let current = leftFor(found[0].centre);
  const reframe: Reframe = { ...base, startX: current, pans: [] };
  let waiting: { at: number; x: number }[] = [];
  for (const { at, centre } of found.slice(1)) {
    const x = leftFor(centre);
    if (Math.abs(x - current) <= cropWidth * DEAD_ZONE) {
      waiting = [];
      continue;
    }
    if (waiting.length > 0 && Math.abs(x - waiting[0].x) > cropWidth * DEAD_ZONE) waiting = [];
    waiting.push({ at, x });
    if (waiting.length >= SETTLE_SAMPLES) {
      current = x;
      reframe.pans.push({ at: waiting[0].at, x });
      waiting = [];
    }
  }
  return reframe;
}

/** The ffmpeg crop for a plan: a start position plus one eased step for every pan. */
export function cropFilter(plan: Reframe): string {
  let previous = plan.startX;
  const steps = plan.pans.map(({ at, x }) => {
    const step = `${x - previous}*clip((t-${at.toFixed(2)})/${PAN_SECONDS},0,1)`;
    previous = x;
    return step;
  });
  const x = [String(plan.startX), ...steps].join('+').replace(/\+-/g, '-');
  return `crop=${plan.cropWidth}:min(ih\\,${plan.cropHeight}):x='${x}':y='(ih-oh)/2'`;
}
