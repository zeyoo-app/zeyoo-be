import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';
import { ALL_SCOPES, ALL_WEBHOOK_EVENTS } from '../scopes';

const scopeSchema = z.enum(ALL_SCOPES as [string, ...string[]]);
const eventSchema = z.enum(ALL_WEBHOOK_EVENTS as [string, ...string[]]);

export const createApiKeySchema = z.object({
  name: z.string().trim().min(2).max(80),
  scopes: z.array(scopeSchema).min(1),
});
export class CreateApiKeyDto extends createZodDto(createApiKeySchema) {}

export const createWebhookEndpointSchema = z.object({
  url: z.string().trim().url().max(2000),
  description: z.string().trim().max(200).nullish(),
  events: z.array(eventSchema).min(1),
});
export class CreateWebhookEndpointDto extends createZodDto(createWebhookEndpointSchema) {}

export const updateWebhookEndpointSchema = z.object({
  url: z.string().trim().url().max(2000).optional(),
  description: z.string().trim().max(200).nullish(),
  events: z.array(eventSchema).min(1).optional(),
  enabled: z.boolean().optional(),
});
export class UpdateWebhookEndpointDto extends createZodDto(updateWebhookEndpointSchema) {}

const positiveInt = z.coerce.number().int().positive();

export const deliveriesQuerySchema = z.object({
  endpointId: z.string().uuid().optional(),
  status: z.enum(['PENDING', 'SUCCEEDED', 'FAILED']).optional(),
  page: positiveInt.optional(),
  pageSize: positiveInt.max(100).optional(),
});
export class DeliveriesQueryDto extends createZodDto(deliveriesQuerySchema) {}

export const updateApiAccessSchema = z.object({
  writeAccess: z.boolean().optional(),
  enterpriseLimits: z.boolean().optional(),
});
export class UpdateApiAccessDto extends createZodDto(updateApiAccessSchema) {}

export const adminApiKeysQuerySchema = z.object({
  organizationId: z.string().uuid().optional(),
  status: z.enum(['active', 'revoked']).optional(),
  search: z.string().trim().max(100).optional(),
  page: positiveInt.optional(),
  pageSize: positiveInt.max(100).optional(),
});
export class AdminApiKeysQueryDto extends createZodDto(adminApiKeysQuerySchema) {}

export const pageQuerySchema = z.object({
  page: positiveInt.optional(),
  pageSize: positiveInt.max(100).optional(),
});
export class PageQueryDto extends createZodDto(pageQuerySchema) {}

/** Open API list paging: ?limit=&offset=. */
export const listQuerySchema = z.object({
  limit: positiveInt.max(100).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});
export class ListQueryDto extends createZodDto(listQuerySchema) {}
