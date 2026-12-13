import { applyDecorators, Controller, UseGuards, UseInterceptors } from '@nestjs/common';
import { ApiBearerAuth, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Public } from '@platform/auth';
import { ApiKeyGuard } from '../http/api-key.guard';
import { IdempotencyInterceptor } from '../http/idempotency.interceptor';
import { ERROR_SCHEMA } from './openapi-schemas';

/** Where the Open API lives, outside the internal /v1 prefix. */
export const PUBLIC_API_BASE = 'public/v1';
export const API_KEY_SECURITY = 'apiKey';

/**
 * An Open API controller: no user session (the global JWT guard is skipped), an API key
 * instead, and Idempotency-Key support on POST.
 */
export function PublicApiController(path: string, tag: string): ClassDecorator {
  return applyDecorators(
    Controller(path ? `${PUBLIC_API_BASE}/${path}` : PUBLIC_API_BASE),
    Public(),
    UseGuards(ApiKeyGuard),
    UseInterceptors(IdempotencyInterceptor),
    ApiTags(tag),
    ApiBearerAuth(API_KEY_SECURITY),
    ApiResponse({
      status: 401,
      description: 'Missing, unknown or revoked API key.',
      schema: ERROR_SCHEMA,
    }),
    ApiResponse({
      status: 403,
      description:
        'The key lacks a scope (INSUFFICIENT_SCOPE) or the organization lacks write access (API_WRITE_ACCESS_REQUIRED).',
      schema: ERROR_SCHEMA,
    }),
    ApiResponse({
      status: 429,
      description:
        'Over the per-minute limit (RATE_LIMITED). Wait for the Retry-After header, in seconds.',
      schema: ERROR_SCHEMA,
    }),
  );
}
