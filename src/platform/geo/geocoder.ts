/** A place found for a street address. */
export interface GeocodedPlace {
  lat: number;
  lng: number;
  /** The provider's id for the place, kept so the address can be re-resolved later. */
  placeId: string | null;
  /** IANA timezone of the place, when the provider can tell. */
  timezone: string | null;
}

export interface AddressQuery {
  address: string;
  city: string;
  countryCode: string;
}

/**
 * Turns a store address into coordinates. Bound by GeoModule: the Google adapter when
 * GOOGLE_MAPS_API_KEY is set, otherwise one that finds nothing (the client then sends
 * coordinates picked on a map).
 */
export abstract class Geocoder {
  abstract readonly enabled: boolean;
  abstract geocode(query: AddressQuery): Promise<GeocodedPlace | null>;
}

export class DisabledGeocoder extends Geocoder {
  readonly enabled = false;
  geocode(): Promise<GeocodedPlace | null> {
    return Promise.resolve(null);
  }
}
