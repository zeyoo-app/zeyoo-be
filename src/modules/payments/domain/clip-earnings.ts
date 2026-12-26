export interface ClipTerms {
  /** Minor units per 1,000 counted views. */
  ratePerThousand: number;
  minViews: number;
  maxPerClip: number | null;
  maxPerClipper: number | null;
}

const VIEWS_PER_REWARD_UNIT = 1_000n;

/** What one clip earns: nothing below the minimum, then every view counts, up to its cap. */
export function clipEntitlement(terms: ClipTerms, countedViews: number): number {
  if (countedViews < Math.max(1, terms.minViews)) return 0;
  // BigInt keeps rate x views exact for very large view counts.
  const gross = Number(
    (BigInt(terms.ratePerThousand) * BigInt(countedViews)) / VIEWS_PER_REWARD_UNIT,
  );
  return terms.maxPerClip === null ? gross : Math.min(gross, terms.maxPerClip);
}

/** What a clipper's clips earn together, up to the cap per clipper. */
export function clipperEntitlement(terms: ClipTerms, viewsPerClip: number[]): number {
  const total = viewsPerClip.reduce((sum, views) => sum + clipEntitlement(terms, views), 0);
  return terms.maxPerClipper === null ? total : Math.min(total, terms.maxPerClipper);
}
