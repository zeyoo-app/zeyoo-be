import { Area, AreaLanguage, AreaSearch, AreaSuggestion } from './area-search';

const PLACES_URL = 'https://places.googleapis.com/v1/places';
const TIMEOUT_MS = 5_000;

// Most specific first: the first match names the area. Google allows five at most.
const DISTRICT_TYPES = ['neighborhood', 'sublocality_level_1', 'sublocality'];
const CITY_TYPES = ['locality', 'postal_town'];
const AREA_TYPES = [...DISTRICT_TYPES, ...CITY_TYPES];

// Middle East first. Without a bias Google favours places near the caller's IP address,
// which here is our server, not the creator.
const LOCATION_BIAS = {
  rectangle: {
    low: { latitude: 12, longitude: 25 },
    high: { latitude: 38, longitude: 60 },
  },
};

interface AutocompleteResponse {
  suggestions?: {
    placePrediction?: {
      placeId: string;
      structuredFormat?: { mainText?: { text: string }; secondaryText?: { text: string } };
    };
  }[];
}

interface AddressComponent {
  longText?: string;
  shortText?: string;
  types?: string[];
}

interface PlaceResponse {
  id: string;
  types?: string[];
  location?: { latitude: number; longitude: number };
  addressComponents?: AddressComponent[];
}

/** Google Places API (New): Autocomplete limited to areas, then Place Details. */
export class GoogleAreaSearch extends AreaSearch {
  readonly enabled = true;

  constructor(private readonly apiKey: string) {
    super();
  }

  async suggest(
    input: string,
    language: AreaLanguage,
    session?: string,
  ): Promise<AreaSuggestion[]> {
    const response = await fetch(`${PLACES_URL}:autocomplete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': this.apiKey },
      body: JSON.stringify({
        input,
        includedPrimaryTypes: AREA_TYPES,
        languageCode: language,
        locationBias: LOCATION_BIAS,
        ...(session ? { sessionToken: session } : {}),
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(`Place search failed with HTTP ${response.status}.`);
    }
    const body = (await response.json()) as AutocompleteResponse;
    return (body.suggestions ?? []).flatMap(({ placePrediction }) => {
      const name = placePrediction?.structuredFormat?.mainText?.text;
      if (!placePrediction || !name) return [];
      return [
        {
          placeId: placePrediction.placeId,
          name,
          detail: placePrediction.structuredFormat?.secondaryText?.text ?? '',
        },
      ];
    });
  }

  async resolve(placeId: string, session?: string): Promise<Area | null> {
    // Only the first request closes the billing session; the second is for the Arabic name.
    const [en, ar] = await Promise.all([
      this.details(placeId, 'en', session),
      this.details(placeId, 'ar'),
    ]);
    const nameEn = areaName(en);
    const country = componentOf(en, ['country'])?.shortText;
    if (!en?.location || !nameEn || !country || !en.types?.some((t) => AREA_TYPES.includes(t))) {
      return null;
    }
    return {
      placeId: en.id,
      nameEn,
      nameAr: areaName(ar, '، ') ?? nameEn,
      countryCode: country,
      lat: en.location.latitude,
      lng: en.location.longitude,
    };
  }

  private async details(
    placeId: string,
    language: AreaLanguage,
    session?: string,
  ): Promise<PlaceResponse | null> {
    const params = new URLSearchParams({
      languageCode: language,
      ...(session ? { sessionToken: session } : {}),
    });
    const response = await fetch(
      `${PLACES_URL}/${encodeURIComponent(placeId)}?${params.toString()}`,
      {
        headers: {
          'X-Goog-Api-Key': this.apiKey,
          'X-Goog-FieldMask': 'id,types,location,addressComponents',
        },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      },
    );
    // Google answers 400 for a malformed id and 404 for one that no longer exists.
    if (response.status === 400 || response.status === 404) {
      return null;
    }
    if (!response.ok) {
      throw new Error(`Place lookup failed with HTTP ${response.status}.`);
    }
    return (await response.json()) as PlaceResponse;
  }
}

function componentOf(place: PlaceResponse | null, types: string[]): AddressComponent | undefined {
  for (const type of types) {
    const found = place?.addressComponents?.find((component) => component.types?.includes(type));
    if (found) return found;
  }
  return undefined;
}

/** "Al Olaya, Riyadh" for a district, "Riyadh" for a city. */
function areaName(place: PlaceResponse | null, separator = ', '): string | null {
  const city = componentOf(place, CITY_TYPES)?.longText;
  const district = componentOf(place, DISTRICT_TYPES)?.longText;
  if (district && city && district !== city) {
    return `${district}${separator}${city}`;
  }
  return district ?? city ?? null;
}
