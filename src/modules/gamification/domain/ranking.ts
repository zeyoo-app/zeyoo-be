export interface Scored {
  userId: string;
  score: number;
  /** When the score was reached. */
  reachedAt: Date;
}

/** Highest score first; ties go to whoever reached the score first. Ranks from 1. */
export function rankScores<T extends Scored>(entries: T[]): (T & { rank: number })[] {
  return [...entries]
    .sort(
      (a, b) =>
        b.score - a.score ||
        a.reachedAt.getTime() - b.reachedAt.getTime() ||
        a.userId.localeCompare(b.userId),
    )
    .map((entry, index) => ({ ...entry, rank: index + 1 }));
}

const BASIS_POINTS = 10_000;

/**
 * What each place wins from the pool, best place first, for the places that are filled.
 * The share of an empty place is not handed to the others: it goes back to whoever paid
 * for the prizes. Cents lost to rounding go to first place.
 */
export function splitPrizes(poolMinor: number, splitBps: number[], filledPlaces: number): number[] {
  const shares = splitBps.map((bps) => Math.floor((poolMinor * bps) / BASIS_POINTS));
  const total = splitBps.reduce((sum, bps) => sum + bps, 0);
  if (shares.length > 0 && total === BASIS_POINTS) {
    shares[0] += poolMinor - shares.reduce((sum, share) => sum + share, 0);
  }
  return shares.slice(0, filledPlaces);
}
