import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

export const createOrganizationSchema = z.object({
  name: z.string().min(2).max(120),
  website: z.string().url().max(2048).optional(),
  industry: z.string().min(2).max(120).optional(),
  logoUrl: z.string().url().max(2048).optional(),
});

export class CreateOrganizationDto extends createZodDto(createOrganizationSchema) {}

export const updateOrganizationSchema = createOrganizationSchema.partial();

export class UpdateOrganizationDto extends createZodDto(updateOrganizationSchema) {}

/**
 * The company's store (Business Info). The address is geocoded on save; a client may
 * also send the coordinates itself (a pin dropped on a map), which wins when present.
 */
export const updateStoreLocationSchema = z
  .object({
    address: z.string().trim().min(3).max(300),
    city: z.string().trim().min(2).max(120),
    countryCode: z
      .string()
      .trim()
      .length(2)
      .transform((value) => value.toUpperCase()),
    lat: z.number().min(-90).max(90).optional(),
    lng: z.number().min(-180).max(180).optional(),
    timezone: z.string().trim().min(3).max(64).optional(),
  })
  .refine((value) => (value.lat === undefined) === (value.lng === undefined), {
    message: 'Send both lat and lng, or neither.',
    path: ['lat'],
  });

export class UpdateStoreLocationDto extends createZodDto(updateStoreLocationSchema) {}
