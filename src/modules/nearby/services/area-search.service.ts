import { HttpStatus, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Area, AreaSearch } from '@platform/geo';
import { TooManyRequestsException } from '@platform/http/too-many-requests.exception';
import { City, searchCities } from '../domain/cities';
import { AreaSearchDto } from '../dto/nearby.dto';
import { NearbyException } from './nearby.exception';

/** Searches one creator may make in a minute: plenty for typing, costly for a script. */
export const MAX_SEARCHES_PER_MINUTE = 60;
const MINUTE_MS = 60_000;

/** A match: exactly one of `cityId` and `placeId` is set, to send to PUT /me/location. */
export interface AreaMatch {
  cityId: string | null;
  placeId: string | null;
  name: string;
  detail: string;
}

export interface AreaResults {
  /** GOOGLE results must be shown with Google's name; LIST is our own list of cities. */
  provider: 'GOOGLE' | 'LIST';
  results: AreaMatch[];
}

/** Finds the city or district a creator lives in, falling back to the list of cities. */
@Injectable()
export class AreaSearchService {
  private readonly logger = new Logger(AreaSearchService.name);
  // Per process, which is enough to stop one account running up the Google bill.
  private readonly windows = new Map<string, number>();
  private windowStart = 0;

  constructor(private readonly areas: AreaSearch) {}

  async search(userId: string, { q, lang, session }: AreaSearchDto): Promise<AreaResults> {
    this.countSearch(userId);
    if (this.areas.enabled) {
      try {
        const found = await this.areas.suggest(q, lang, session);
        return {
          provider: 'GOOGLE',
          results: found.map((area) => ({ cityId: null, ...area })),
        };
      } catch (error) {
        this.logger.warn(`Area search failed, using the city list: ${String(error)}`);
      }
    }
    return { provider: 'LIST', results: searchCities(q).map((city) => cityMatch(city, lang)) };
  }

  /** The chosen place, looked up again here so a client can't make up its coordinates. */
  async resolve(placeId: string, session?: string): Promise<Area> {
    let area: Area | null;
    try {
      area = await this.areas.resolve(placeId, session);
    } catch (error) {
      this.logger.warn(`Area lookup failed: ${String(error)}`);
      throw new NearbyException(
        HttpStatus.SERVICE_UNAVAILABLE,
        'AREA_LOOKUP_FAILED',
        "We couldn't look up that place. Try again in a moment.",
      );
    }
    if (!area) {
      throw new NotFoundException('Place not found. Choose a city or district.');
    }
    return area;
  }

  private countSearch(userId: string): void {
    const now = Date.now();
    if (now - this.windowStart >= MINUTE_MS) {
      this.windows.clear();
      this.windowStart = now;
    }
    const count = (this.windows.get(userId) ?? 0) + 1;
    this.windows.set(userId, count);
    if (count > MAX_SEARCHES_PER_MINUTE) {
      throw new TooManyRequestsException('Too many searches. Try again in a minute.');
    }
  }
}

function cityMatch(city: City, lang: 'en' | 'ar'): AreaMatch {
  return {
    cityId: city.id,
    placeId: null,
    name: lang === 'ar' ? city.nameAr : city.nameEn,
    detail: new Intl.DisplayNames([lang], { type: 'region' }).of(city.countryCode) ?? '',
  };
}
