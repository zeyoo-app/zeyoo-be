import { INestApplication, RequestMethod } from '@nestjs/common';

/** Internal API routes live under /v1. */
export const API_PREFIX = 'v1';
/** The Open API carries its own version in its path (/public/v1) instead. */
export const PUBLIC_API_PATH = 'public';

export function applyGlobalPrefix(app: INestApplication): void {
  app.setGlobalPrefix(API_PREFIX, {
    exclude: [
      { path: PUBLIC_API_PATH, method: RequestMethod.ALL },
      { path: `${PUBLIC_API_PATH}/{*path}`, method: RequestMethod.ALL },
    ],
  });
}
