import { createParamDecorator, ExecutionContext } from '@nestjs/common';
import { Request } from 'express';
import { ApiScope } from '../scopes';

/** Who is calling the Open API, resolved by ApiKeyGuard from the presented key. */
export interface ApiKeyContext {
  apiKeyId: string;
  organizationId: string;
  scopes: ApiScope[];
  /** The organization member the key acts as when it calls the existing services. */
  actingUserId: string;
}

export type ApiRequest = Request & { apiKey?: ApiKeyContext };

/** The calling key; only on routes behind ApiKeyGuard. */
export const CurrentApiKey = createParamDecorator(
  (_data: unknown, context: ExecutionContext): ApiKeyContext => {
    const request = context.switchToHttp().getRequest<ApiRequest>();
    if (!request.apiKey) {
      throw new Error('CurrentApiKey used on a route without ApiKeyGuard.');
    }
    return request.apiKey;
  },
);
