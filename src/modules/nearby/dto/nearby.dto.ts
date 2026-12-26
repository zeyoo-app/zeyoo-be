import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { MAX_PLACES_PER_CAMPAIGN, NEARBY_RANGES_KM, PLACE_RADII_KM } from '../domain/distance';
import { GEOHASH5_PATTERN } from '../domain/geohash';

const geohashSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(GEOHASH5_PATTERN, 'Must be a 5-character geohash.');

const rangeKmSchema = z.coerce
  .number()
  .int()
  .refine((value) => (NEARBY_RANGES_KM as readonly number[]).includes(value), {
    message: `Must be one of ${NEARBY_RANGES_KM.join(', ')} km.`,
  });

const placeIdSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_-]{10,512}$/, 'Not a place id.');

const searchSessionSchema = z.string().uuid();

const radiusMetersSchema = z
  .number()
  .int()
  .refine((value) => (PLACE_RADII_KM as readonly number[]).map((km) => km * 1000).includes(value), {
    message: `Must be one of ${PLACE_RADII_KM.join(', ')} km, in metres.`,
  });

/**
 * Shares the creator's coarse location: a geohash from the device, or a home city or
 * district.
 * `mocked` is the app's report that Android flagged the fix as coming from a mock
 * location provider; such a location is refused.
 */
export const setLocationSchema = z
  .object({
    source: z.enum(['DEVICE', 'CITY']),
    /** With source DEVICE. */
    geohash: geohashSchema.optional(),
    /** With source DEVICE: Android flagged the fix as mocked. */
    mocked: z.boolean().optional(),
    /** With source CITY: an id from GET /nearby/cities. */
    cityId: z.string().trim().min(1).max(64).optional(),
    /** With source CITY, instead of cityId: a placeId from GET /nearby/areas. */
    placeId: placeIdSchema.optional(),
    /** The `session` used to search for that place. */
    session: searchSessionSchema.optional(),
    rangeKm: rangeKmSchema.optional(),
    alertsEnabled: z.boolean().optional(),
  })
  .refine((value) => value.source !== 'DEVICE' || value.geohash !== undefined, {
    message: 'A device location needs its geohash.',
    path: ['geohash'],
  })
  .refine(
    (value) =>
      value.source !== 'CITY' || (value.cityId === undefined) !== (value.placeId === undefined),
    {
      message: 'Choose a city or district.',
      path: ['cityId'],
    },
  );

export const updateLocationSettingsSchema = z
  .object({
    rangeKm: rangeKmSchema.optional(),
    alertsEnabled: z.boolean().optional(),
  })
  .refine((value) => value.rangeKm !== undefined || value.alertsEnabled !== undefined, {
    message: 'Nothing to change.',
  });

export const nearbyQuerySchema = z.object({
  /** Defaults to the range saved with the creator's location. */
  rangeKm: rangeKmSchema.optional(),
  kind: z.enum(['ALL', 'CASH', 'PERK']).default('ALL'),
});

/** Searches cities and districts by name. */
export const areaSearchSchema = z.object({
  q: z.string().trim().min(2).max(100),
  lang: z.enum(['en', 'ar']).default('en'),
  /** One UUID per choice, sent with each search and then with PUT /me/location. */
  session: searchSessionSchema.optional(),
});

const placeSchema = z.object({
  label: z.string().trim().min(1).max(120),
  address: z.string().trim().min(1).max(500),
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  radiusMeters: radiusMetersSchema,
  googlePlaceId: z.string().trim().max(512).optional(),
});

/** Replaces the campaign's places with this list (empty removes them all). */
export const replacePlacesSchema = z.object({
  places: z.array(placeSchema).max(MAX_PLACES_PER_CAMPAIGN),
});

/**
 * A Local-only join check. The app takes a fresh location and sends its geohash; with
 * none (web), the creator's saved home city is used.
 */
export const joinCheckSchema = z.object({
  geohash: geohashSchema.optional(),
  mocked: z.boolean().optional(),
});

export class SetLocationDto extends createZodDto(setLocationSchema) {}
export class UpdateLocationSettingsDto extends createZodDto(updateLocationSettingsSchema) {}
export class NearbyQueryDto extends createZodDto(nearbyQuerySchema) {}
export class AreaSearchDto extends createZodDto(areaSearchSchema) {}
export class ReplacePlacesDto extends createZodDto(replacePlacesSchema) {}
export class JoinCheckDto extends createZodDto(joinCheckSchema) {}
