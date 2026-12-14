import { CITIES, findCity } from './cities';
import { approximateKm } from './distance';
import { cellHalfDiagonalMeters, decodeGeohash, encodeGeohash } from './geohash';

describe('geohash', () => {
  it('encodes a known point', () => {
    // Reference value for (57.64911, 10.40744), the classic example.
    expect(encodeGeohash(57.64911, 10.40744, 11)).toBe('u4pruydqqvj');
    expect(encodeGeohash(57.64911, 10.40744)).toBe('u4pru');
  });

  it('decodes to a cell that contains the original point', () => {
    const riyadh = findCity('riyadh')!;
    const cell = decodeGeohash(encodeGeohash(riyadh.lat, riyadh.lng));
    expect(Math.abs(cell.lat - riyadh.lat)).toBeLessThanOrEqual(cell.latSpan / 2);
    expect(Math.abs(cell.lng - riyadh.lng)).toBeLessThanOrEqual(cell.lngSpan / 2);
  });

  it('gives a 5-character cell about 5 km across, so a ~3.5 km half-diagonal', () => {
    const cell = decodeGeohash('th3jx'); // Riyadh
    const halfDiagonal = cellHalfDiagonalMeters(cell);
    expect(halfDiagonal).toBeGreaterThan(3000);
    expect(halfDiagonal).toBeLessThan(3600);
  });

  it('refuses characters outside the geohash alphabet', () => {
    expect(() => decodeGeohash('abcde')).toThrow();
  });
});

describe('approximateKm', () => {
  it.each([
    [200, 1],
    [1_400, 1],
    [2_600, 3],
    [9_400, 9],
    [12_000, 10],
    [13_000, 15],
    [48_000, 50],
  ])('%d m reads as about %d km', (meters, km) => {
    expect(approximateKm(meters)).toBe(km);
  });
});

describe('cities', () => {
  it('have unique ids and names in both languages', () => {
    expect(new Set(CITIES.map((city) => city.id)).size).toBe(CITIES.length);
    for (const city of CITIES) {
      expect(city.nameEn).not.toBe('');
      expect(city.nameAr).not.toBe('');
    }
  });
});
