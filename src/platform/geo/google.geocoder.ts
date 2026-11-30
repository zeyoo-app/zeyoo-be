import { Logger } from '@nestjs/common';
import { AddressQuery, GeocodedPlace, Geocoder } from './geocoder';

const GEOCODE_URL = 'https://maps.googleapis.com/maps/api/geocode/json';
const TIMEZONE_URL = 'https://maps.googleapis.com/maps/api/timezone/json';

interface GeocodeResponse {
  status: string;
  results: { place_id: string; geometry: { location: { lat: number; lng: number } } }[];
}

interface TimezoneResponse {
  status: string;
  timeZoneId?: string;
}

/** Google Geocoding + Time Zone APIs. */
export class GoogleGeocoder extends Geocoder {
  readonly enabled = true;
  private readonly logger = new Logger(GoogleGeocoder.name);

  constructor(private readonly apiKey: string) {
    super();
  }

  async geocode(query: AddressQuery): Promise<GeocodedPlace | null> {
    const params = new URLSearchParams({
      address: `${query.address}, ${query.city}`,
      components: `country:${query.countryCode}`,
      key: this.apiKey,
    });
    const response = await fetch(`${GEOCODE_URL}?${params.toString()}`);
    if (!response.ok) {
      throw new Error(`Geocoding failed with HTTP ${response.status}.`);
    }
    const body = (await response.json()) as GeocodeResponse;
    const first = body.results[0];
    if (body.status !== 'OK' || !first) {
      return null;
    }
    const { lat, lng } = first.geometry.location;
    return { lat, lng, placeId: first.place_id, timezone: await this.timezoneAt(lat, lng) };
  }

  // A missing timezone is not worth failing the save over; the caller falls back.
  private async timezoneAt(lat: number, lng: number): Promise<string | null> {
    try {
      const params = new URLSearchParams({
        location: `${lat},${lng}`,
        timestamp: String(Math.floor(Date.now() / 1000)),
        key: this.apiKey,
      });
      const response = await fetch(`${TIMEZONE_URL}?${params.toString()}`);
      const body = (await response.json()) as TimezoneResponse;
      return body.status === 'OK' ? (body.timeZoneId ?? null) : null;
    } catch (error) {
      this.logger.warn(`Timezone lookup failed: ${String(error)}`);
      return null;
    }
  }
}
