/** The ranges a creator can pick for the Nearby tab, in km. */
export const NEARBY_RANGES_KM = [5, 10, 25, 50] as const;
export type NearbyRangeKm = (typeof NEARBY_RANGES_KM)[number];
export const DEFAULT_NEARBY_RANGE_KM: NearbyRangeKm = 25;

/** The radii a brand can give a place, in km. */
export const PLACE_RADII_KM = [1, 5, 10, 25, 50] as const;
export const MAX_PLACES_PER_CAMPAIGN = 20;

/**
 * A distance as creators see it: "about N km". The creator's side is only known to a
 * ~5 km cell, so anything finer would be false precision: whole km up to 10 km, then the
 * nearest 5 km; never below 1.
 */
export function approximateKm(meters: number): number {
  const km = meters / 1000;
  if (km < 10) {
    return Math.max(1, Math.round(km));
  }
  return Math.round(km / 5) * 5;
}
