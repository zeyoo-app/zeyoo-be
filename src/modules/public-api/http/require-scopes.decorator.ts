import { SetMetadata } from '@nestjs/common';
import { ApiScope } from '../scopes';

export const REQUIRED_SCOPES_KEY = 'publicApi:requiredScopes';

/** The scopes an Open API key needs for this route (all of them). */
export const RequireScopes = (...scopes: ApiScope[]): MethodDecorator & ClassDecorator =>
  SetMetadata(REQUIRED_SCOPES_KEY, scopes);
