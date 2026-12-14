import { NestFactory } from '@nestjs/core';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AppModule } from '../src/app.module';
import {
  buildOpenApiDocument,
  buildPublicOpenApiDocument,
  patchSwaggerForZod,
} from '../src/platform/openapi/setup-swagger';

const OUTPUT_FILE = join(process.cwd(), 'openapi.json');
/** The Open API (/public/v1) reference, kept apart from the internal spec. */
const PUBLIC_OUTPUT_FILE = join(process.cwd(), 'openapi.public.json');

// Boots the app without a network listener purely to emit the OpenAPI spec,
// which is committed and consumed by the web/mobile client-SDK generators.
async function exportSpec(): Promise<void> {
  patchSwaggerForZod();
  const app = await NestFactory.create(AppModule, { logger: false });
  // No global prefix: the internal spec's paths omit /v1 (the client's base URL carries
  // it), and the Open API's controllers already sit at /public/v1.
  writeFileSync(OUTPUT_FILE, JSON.stringify(buildOpenApiDocument(app), null, 2));
  writeFileSync(PUBLIC_OUTPUT_FILE, JSON.stringify(buildPublicOpenApiDocument(app), null, 2));
  await app.close();
  console.log(`OpenAPI specs written to ${OUTPUT_FILE} and ${PUBLIC_OUTPUT_FILE}`);
}

void exportSpec();
