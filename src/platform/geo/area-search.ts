export type AreaLanguage = 'en' | 'ar';

/** A city or district matching what someone typed. */
export interface AreaSuggestion {
  placeId: string;
  name: string;
  /** Where it is, e.g. "Riyadh Saudi Arabia"; may be empty. */
  detail: string;
}

/** A city or district and its centre. */
export interface Area {
  placeId: string;
  nameEn: string;
  nameAr: string;
  /** ISO 3166-1 alpha-2. */
  countryCode: string;
  lat: number;
  lng: number;
}

/**
 * Finds cities and districts by name, never street addresses. Bound by GeoModule: the
 * Google adapter when GOOGLE_MAPS_API_KEY is set, otherwise one that is not `enabled`.
 * `session` ties the searches for one choice together, as Google bills them as one.
 */
export abstract class AreaSearch {
  abstract readonly enabled: boolean;
  abstract suggest(
    input: string,
    language: AreaLanguage,
    session?: string,
  ): Promise<AreaSuggestion[]>;
  /** Null when the place does not exist or is not a city or district. */
  abstract resolve(placeId: string, session?: string): Promise<Area | null>;
}

export class DisabledAreaSearch extends AreaSearch {
  readonly enabled = false;
  suggest(): Promise<AreaSuggestion[]> {
    return Promise.resolve([]);
  }
  resolve(): Promise<Area | null> {
    return Promise.resolve(null);
  }
}
