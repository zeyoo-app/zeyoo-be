import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Response } from 'express';
import { apiErrors } from '../errors';
import { ApiScope } from '../scopes';
import { ApiAccessService } from '../services/api-access.service';
import { ApiKeysService } from '../services/api-keys.service';
import { RateLimiterService } from '../services/rate-limiter.service';
import { RequestLogService } from '../services/request-log.service';
import { ApiRequest } from './api-key-context';
import { REQUIRED_SCOPES_KEY } from './require-scopes.decorator';

const BEARER = /^Bearer\s+(.+)$/i;

/** The key from "Authorization: Bearer zk_live_..." (or an X-Api-Key header). */
export function presentedKey(request: ApiRequest): string | null {
  const header = request.headers.authorization;
  const bearer = typeof header === 'string' ? BEARER.exec(header.trim())?.[1] : undefined;
  const alt = request.headers['x-api-key'];
  const key = bearer ?? (typeof alt === 'string' ? alt : undefined);
  return key?.trim() || null;
}

/**
 * Authenticates an Open API call: a live key, within its per-minute limit, holding the
 * route's scopes (and the organization's write access for write and review scopes).
 * Every call made with a valid key is written to the request log once the response is
 * sent, refused ones included.
 */
@Injectable()
export class ApiKeyGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly keys: ApiKeysService,
    private readonly access: ApiAccessService,
    private readonly limiter: RateLimiterService,
    private readonly log: RequestLogService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<ApiRequest>();
    const response = context.switchToHttp().getResponse<Response>();
    const plaintext = presentedKey(request);
    const key = plaintext ? await this.keys.authenticate(plaintext) : null;
    if (!key) {
      throw apiErrors.invalidKey();
    }

    const startedAt = Date.now();
    const route = (request.route as { path?: string } | undefined)?.path ?? request.path;
    response.once('finish', () => {
      void this.log.record({
        apiKeyId: key.id,
        organizationId: key.organizationId,
        method: request.method,
        route,
        status: response.statusCode,
        durationMs: Date.now() - startedAt,
      });
    });

    const access = await this.access.forOrganization(key.organizationId);
    const rate = await this.limiter.hit(key.id, access.requestsPerMinute);
    response.setHeader('X-RateLimit-Limit', String(rate.limit));
    response.setHeader('X-RateLimit-Remaining', String(rate.remaining));
    response.setHeader('X-RateLimit-Reset', String(rate.resetSeconds));
    if (!rate.allowed) {
      throw apiErrors.rateLimited(rate.resetSeconds);
    }

    const required =
      this.reflector.getAllAndOverride<ApiScope[]>(REQUIRED_SCOPES_KEY, [
        context.getHandler(),
        context.getClass(),
      ]) ?? [];
    const missing = required.filter((scope) => !key.scopes.includes(scope));
    if (missing.length > 0) {
      throw apiErrors.insufficientScope(missing);
    }
    if (this.access.blockedScopes(access, required).length > 0) {
      throw apiErrors.writeAccessRequired();
    }

    const actingUserId = await this.keys.actingUserId(key);
    if (!actingUserId) {
      throw apiErrors.invalidKey();
    }
    request.apiKey = {
      apiKeyId: key.id,
      organizationId: key.organizationId,
      scopes: key.scopes as ApiScope[],
      actingUserId,
    };
    void this.keys.touch(key.id).catch(() => undefined);
    return true;
  }
}
