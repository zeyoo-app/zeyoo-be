import { ExecutionContext, HttpException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ApiKey } from '@prisma/client';
import { EventEmitter } from 'node:events';
import { ApiScope } from '../scopes';
import { ApiAccessService } from '../services/api-access.service';
import { ApiKeysService } from '../services/api-keys.service';
import { RateLimiterService } from '../services/rate-limiter.service';
import { RequestLogService } from '../services/request-log.service';
import { ApiRequest } from './api-key-context';
import { ApiKeyGuard, presentedKey } from './api-key.guard';

const KEY = 'zk_live_abc_secret';

function key(overrides: Partial<ApiKey> = {}): ApiKey {
  return {
    id: 'key-1',
    organizationId: 'org-1',
    name: 'CI',
    prefix: 'zk_live_abc',
    keyHash: 'hash',
    scopes: [ApiScope.CampaignsRead],
    createdByUserId: 'user-1',
    lastUsedAt: null,
    revokedAt: null,
    createdAt: new Date(),
    ...overrides,
  };
}

describe('ApiKeyGuard', () => {
  let keys: jest.Mocked<Pick<ApiKeysService, 'authenticate' | 'actingUserId' | 'touch'>>;
  let limiter: jest.Mocked<Pick<RateLimiterService, 'hit'>>;
  let log: jest.Mocked<Pick<RequestLogService, 'record'>>;
  let writeAccess: boolean;
  let required: ApiScope[];
  let guard: ApiKeyGuard;

  beforeEach(() => {
    writeAccess = false;
    required = [ApiScope.CampaignsRead];
    keys = {
      authenticate: jest.fn().mockResolvedValue(key()),
      actingUserId: jest.fn().mockResolvedValue('user-1'),
      touch: jest.fn().mockResolvedValue(undefined),
    };
    limiter = {
      hit: jest
        .fn()
        .mockResolvedValue({ allowed: true, limit: 60, remaining: 59, resetSeconds: 30 }),
    };
    log = { record: jest.fn().mockResolvedValue(undefined) };
    const access = new ApiAccessService({
      apiAccessSettings: {
        findUnique: jest.fn(() => Promise.resolve({ writeAccess, enterpriseLimits: false })),
      },
    } as never);
    const reflector = { getAllAndOverride: jest.fn(() => required) } as unknown as Reflector;
    guard = new ApiKeyGuard(
      reflector,
      keys as unknown as ApiKeysService,
      access,
      limiter as unknown as RateLimiterService,
      log as unknown as RequestLogService,
    );
  });

  function run(headers: Record<string, string> = { authorization: `Bearer ${KEY}` }) {
    const request = {
      headers,
      method: 'GET',
      path: '/public/v1/campaigns',
      route: { path: '/public/v1/campaigns' },
    } as unknown as ApiRequest;
    const response = Object.assign(new EventEmitter(), {
      statusCode: 200,
      headers: {} as Record<string, string>,
      setHeader(name: string, value: string) {
        this.headers[name] = value;
      },
    });
    const context = {
      switchToHttp: () => ({ getRequest: () => request, getResponse: () => response }),
      getHandler: () => undefined,
      getClass: () => undefined,
    } as unknown as ExecutionContext;
    return { request, response, result: guard.canActivate(context) };
  }

  const codeOf = async (promise: Promise<unknown>): Promise<[number, string]> => {
    try {
      await promise;
    } catch (error) {
      const http = error as HttpException;
      return [http.getStatus(), (http.getResponse() as { code: string }).code];
    }
    throw new Error('expected a rejection');
  };

  it('reads the key from a Bearer header or X-Api-Key', () => {
    expect(presentedKey({ headers: { authorization: `Bearer ${KEY}` } } as ApiRequest)).toBe(KEY);
    expect(presentedKey({ headers: { 'x-api-key': KEY } } as unknown as ApiRequest)).toBe(KEY);
    expect(presentedKey({ headers: {} } as ApiRequest)).toBeNull();
  });

  it('lets a valid key with the scope through and attaches its context', async () => {
    const { request, response, result } = run();
    await expect(result).resolves.toBe(true);
    expect(request.apiKey).toEqual({
      apiKeyId: 'key-1',
      organizationId: 'org-1',
      scopes: [ApiScope.CampaignsRead],
      actingUserId: 'user-1',
    });
    expect(response.headers['X-RateLimit-Remaining']).toBe('59');
  });

  it('refuses a missing or unknown key with 401', async () => {
    expect(await codeOf(run({}).result)).toEqual([401, 'INVALID_API_KEY']);
    keys.authenticate.mockResolvedValueOnce(null);
    expect(await codeOf(run().result)).toEqual([401, 'INVALID_API_KEY']);
  });

  it('refuses a key without the route scope with 403', async () => {
    required = [ApiScope.SubmissionsRead];
    expect(await codeOf(run().result)).toEqual([403, 'INSUFFICIENT_SCOPE']);
  });

  it('refuses write scopes unless the organization has write access', async () => {
    required = [ApiScope.CampaignsWrite];
    keys.authenticate.mockResolvedValue(key({ scopes: [ApiScope.CampaignsWrite] }));
    expect(await codeOf(run().result)).toEqual([403, 'API_WRITE_ACCESS_REQUIRED']);
    writeAccess = true;
    await expect(run().result).resolves.toBe(true);
  });

  it('returns 429 with Retry-After seconds over the limit', async () => {
    limiter.hit.mockResolvedValueOnce({
      allowed: false,
      limit: 60,
      remaining: 0,
      resetSeconds: 17,
    });
    const { result } = run();
    await expect(result).rejects.toMatchObject({
      response: { code: 'RATE_LIMITED', retryAfterSeconds: 17 },
    });
  });

  it('logs every call made with a valid key once the response is sent, refused ones too', async () => {
    required = [ApiScope.SubmissionsRead];
    const { response, result } = run();
    await result.catch(() => undefined);
    response.statusCode = 403;
    response.emit('finish');
    expect(log.record).toHaveBeenCalledWith(
      expect.objectContaining({ apiKeyId: 'key-1', route: '/public/v1/campaigns', status: 403 }),
    );
  });
});
