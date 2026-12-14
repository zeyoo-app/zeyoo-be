/**
 * Geohash helpers. The apps send a 5-character geohash: a cell about 4.9 × 4.9 km at the
 * equator (narrower east–west further from it). The server only ever sees the cell.
 */
const BASE32 = '0123456789bcdefghjkmnpqrstuvwxyz';
const EARTH_RADIUS_M = 6_371_000;

export const GEOHASH_PRECISION = 5;
export const GEOHASH5_PATTERN = /^[0123456789bcdefghjkmnpqrstuvwxyz]{5}$/;

export interface GeohashCell {
  /** Centre of the cell. */
  lat: number;
  lng: number;
  latSpan: number;
  lngSpan: number;
}

export function encodeGeohash(lat: number, lng: number, precision = GEOHASH_PRECISION): string {
  let latRange: [number, number] = [-90, 90];
  let lngRange: [number, number] = [-180, 180];
  let hash = '';
  let bits = 0;
  let value = 0;
  let evenBit = true;
  while (hash.length < precision) {
    const range = evenBit ? lngRange : latRange;
    const coordinate = evenBit ? lng : lat;
    const middle = (range[0] + range[1]) / 2;
    value <<= 1;
    if (coordinate >= middle) {
      value |= 1;
      range[0] = middle;
    } else {
      range[1] = middle;
    }
    if (evenBit) lngRange = range;
    else latRange = range;
    evenBit = !evenBit;
    if (++bits === 5) {
      hash += BASE32[value];
      bits = 0;
      value = 0;
    }
  }
  return hash;
}

export function decodeGeohash(hash: string): GeohashCell {
  const latRange: [number, number] = [-90, 90];
  const lngRange: [number, number] = [-180, 180];
  let evenBit = true;
  for (const char of hash.toLowerCase()) {
    const index = BASE32.indexOf(char);
    if (index < 0) {
      throw new Error(`Invalid geohash character "${char}".`);
    }
    for (let bit = 4; bit >= 0; bit--) {
      const range = evenBit ? lngRange : latRange;
      const middle = (range[0] + range[1]) / 2;
      if ((index >> bit) & 1) range[0] = middle;
      else range[1] = middle;
      evenBit = !evenBit;
    }
  }
  return {
    lat: (latRange[0] + latRange[1]) / 2,
    lng: (lngRange[0] + lngRange[1]) / 2,
    latSpan: latRange[1] - latRange[0],
    lngSpan: lngRange[1] - lngRange[0],
  };
}

/**
 * Distance from the cell's centre to its corner, in metres. A creator anywhere in the
 * cell may be this far from its centre, so radius checks allow this much slack rather
 * than refuse someone standing inside the area.
 */
export function cellHalfDiagonalMeters(cell: GeohashCell): number {
  const toRad = (degrees: number): number => (degrees * Math.PI) / 180;
  const halfHeight = toRad(cell.latSpan / 2) * EARTH_RADIUS_M;
  const halfWidth = toRad(cell.lngSpan / 2) * EARTH_RADIUS_M * Math.cos(toRad(cell.lat));
  return Math.sqrt(halfHeight ** 2 + halfWidth ** 2);
}
