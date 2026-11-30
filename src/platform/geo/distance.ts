const EARTH_RADIUS_KM = 6371;

export interface LatLng {
  lat: number;
  lng: number;
}

/** Great-circle distance between two points, in kilometres. */
export function distanceKm(a: LatLng, b: LatLng): number {
  const toRad = (degrees: number): number => (degrees * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.sqrt(h));
}

/**
 * Reads the creator's position from the `X-Client-Location: <lat>,<lng>` header. It is
 * rounded to about 100 m and used only for this request: never stored or logged.
 */
export function parseClientLocation(header: string | undefined): LatLng | null {
  if (!header) return null;
  const [latText, lngText] = header.split(',');
  const lat = Number(latText);
  const lng = Number(lngText);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    return null;
  }
  const round = (value: number): number => Math.round(value * 1000) / 1000;
  return { lat: round(lat), lng: round(lng) };
}

/** Where a store's day ends when the address gave no timezone. */
const TIMEZONE_BY_COUNTRY: Record<string, string> = {
  SA: 'Asia/Riyadh',
  AE: 'Asia/Dubai',
  KW: 'Asia/Kuwait',
  QA: 'Asia/Qatar',
  BH: 'Asia/Bahrain',
  OM: 'Asia/Muscat',
  EG: 'Africa/Cairo',
  JO: 'Asia/Amman',
  GB: 'Europe/London',
};

export function defaultTimezone(countryCode: string): string {
  return TIMEZONE_BY_COUNTRY[countryCode.toUpperCase()] ?? 'UTC';
}

/**
 * The instant a calendar day ends in a timezone (the start of the next day there), as
 * UTC. Used for a perk's redeem-by date, which is a day in the store's local time.
 */
export function endOfDayIn(day: Date, timezone: string): Date {
  const next = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate() + 1);
  return new Date(next - offsetMs(new Date(next), timezone));
}

// How far ahead of UTC the zone's wall clock is at this instant.
function offsetMs(at: Date, timezone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(at);
  const get = (type: string): number => Number(parts.find((part) => part.type === type)?.value);
  const wall = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour'),
    get('minute'),
    get('second'),
  );
  return wall - at.getTime();
}
