import { INestApplication, Logger } from '@nestjs/common';
import { DocumentBuilder, OpenAPIObject, SwaggerModule } from '@nestjs/swagger';
import { patchNestJsSwagger } from 'nestjs-zod';
import { PUBLIC_API_PATH } from '../http/global-prefix';

export const OPENAPI_PATH = 'docs';
/** The Open API's reference (Swagger UI) and its JSON document. */
export const PUBLIC_OPENAPI_PATH = `${PUBLIC_API_PATH}/v1/docs`;
export const PUBLIC_OPENAPI_JSON_PATH = `${PUBLIC_API_PATH}/v1/openapi.json`;

const PUBLIC_PATH_PREFIX = `/${PUBLIC_API_PATH}/`;

// nestjs-zod enriches the spec with Zod DTO schemas, but its patch depends on
// @nestjs/swagger internals that some versions no longer expose. The spec still
// generates without it, so a failure here must not stop the app from booting.
export function patchSwaggerForZod(): void {
  try {
    patchNestJsSwagger();
  } catch {
    Logger.warn('Zod OpenAPI patch unavailable; request schemas will be less detailed.', 'OpenAPI');
  }
}

function onlyPaths(document: OpenAPIObject, keep: (path: string) => boolean): OpenAPIObject {
  return {
    ...document,
    paths: Object.fromEntries(Object.entries(document.paths).filter(([path]) => keep(path))),
  };
}

/** The internal API used by Zeyoo's own web and mobile apps (the generated api-client). */
export function buildOpenApiDocument(app: INestApplication): OpenAPIObject {
  const config = new DocumentBuilder()
    .setTitle('Zeyoo API')
    .setDescription('Zeyoo backend internal API.')
    .setVersion('1.0')
    .addBearerAuth()
    .build();
  return onlyPaths(
    SwaggerModule.createDocument(app, config),
    (path) => !path.startsWith(PUBLIC_PATH_PREFIX),
  );
}

const PUBLIC_DESCRIPTION = `The Zeyoo Open API lets brands run campaigns from their own tools and pull results.

**Authentication.** Create a key in Zeyoo under Settings → API (organization owners only). Send it as \`Authorization: Bearer zk_live_...\`. Each key carries scopes; read scopes are available to every organization, and \`campaigns:write\` and \`submissions:review\` once Zeyoo enables API write access for your organization.

**Limits.** 60 requests a minute per key (600 on Enterprise). Over the limit returns 429 with a \`Retry-After\` header in seconds. Every response carries \`X-RateLimit-Limit\`, \`X-RateLimit-Remaining\` and \`X-RateLimit-Reset\`.

**Safe retries.** Every POST accepts an \`Idempotency-Key\` header, kept 24 hours. A retry with the same key returns the first response (with \`Idempotent-Replayed: true\`); the same key with a different body returns 422.

**Money.** The API moves no money: it never exposes withdrawals, payout details or wallet top-ups, and campaigns created here stay drafts until their budget is funded in Zeyoo.

**Webhooks.** Events: campaign.published, campaign.closed, submission.created, submission.approved, submission.rejected, metrics.updated. Each delivery is a POST with the event as JSON and a \`Zeyoo-Signature: t=<unix seconds>,v1=<hex>\` header, where v1 is HMAC-SHA256 of \`<t>.<raw body>\` with the endpoint's secret. Compare in constant time and refuse timestamps more than 5 minutes old. Answer with any 2xx within 10 seconds; failures are retried with growing gaps for 24 hours.

**Versions.** Breaking changes only ship in a new version (/public/v2), with at least 6 months' notice before an old version is switched off.

**Errors.** Errors share one shape, with a machine-readable \`code\` (e.g. INVALID_API_KEY, INSUFFICIENT_SCOPE, API_WRITE_ACCESS_REQUIRED, RATE_LIMITED, NOT_FOUND).`;

/** The Open API (/public/v1) on its own, for the public reference. */
export function buildPublicOpenApiDocument(app: INestApplication): OpenAPIObject {
  const config = new DocumentBuilder()
    .setTitle('Zeyoo Open API')
    .setDescription(PUBLIC_DESCRIPTION)
    .setVersion('v1')
    .addBearerAuth({ type: 'http', scheme: 'bearer', bearerFormat: 'zk_live_...' }, 'apiKey')
    .build();
  const document = onlyPaths(SwaggerModule.createDocument(app, config), (path) =>
    path.startsWith(PUBLIC_PATH_PREFIX),
  );
  // Only schemas the public paths use are wanted; drop the internal ones.
  const used = JSON.stringify(document.paths);
  const schemas = document.components?.schemas ?? {};
  return {
    ...document,
    components: {
      ...document.components,
      schemas: Object.fromEntries(
        Object.entries(schemas).filter(([name]) => used.includes(`#/components/schemas/${name}"`)),
      ),
    },
  };
}

export function setupSwagger(app: INestApplication): void {
  SwaggerModule.setup(OPENAPI_PATH, app, buildOpenApiDocument(app));
  SwaggerModule.setup(PUBLIC_OPENAPI_PATH, app, buildPublicOpenApiDocument(app), {
    jsonDocumentUrl: PUBLIC_OPENAPI_JSON_PATH,
    customSiteTitle: 'Zeyoo Open API',
  });
}
