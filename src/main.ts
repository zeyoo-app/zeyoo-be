import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import type { NextFunction, Request, Response } from 'express';
import { ZodValidationPipe } from 'nestjs-zod';
import { AppModule } from './app.module';
import { useLocalDisk } from './modules/media/media.module';
import {
  LOCAL_ASSETS_DIR,
  LOCAL_ASSETS_ROUTE,
  LOCAL_UPLOADS_ROUTE,
  receiveLocalUpload,
} from './modules/media/storage/local-disk-image-storage';
import { Env } from './platform/config/env.schema';
import { AllExceptionsFilter } from './platform/http/all-exceptions.filter';
import { API_PREFIX, applyGlobalPrefix } from './platform/http/global-prefix';
import { patchSwaggerForZod, setupSwagger } from './platform/openapi/setup-swagger';

async function bootstrap(): Promise<void> {
  patchSwaggerForZod();

  // rawBody is required so the Stripe webhook can verify the request signature.
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    rawBody: true,
  });
  applyGlobalPrefix(app);
  app.useGlobalPipes(new ZodValidationPipe());
  app.useGlobalFilters(new AllExceptionsFilter());
  app.enableShutdownHooks();

  // The web app calls the API straight from the browser, so cross-origin requests
  // (and their preflights) must be allowed for the configured origins.
  const settings = app.get<ConfigService<Env, true>>(ConfigService);
  const origins = [
    settings.get('APP_WEB_URL', { infer: true }),
    ...settings.get('CORS_ORIGINS', { infer: true }).split(','),
  ]
    .map((origin) => origin.trim().replace(/\/$/, ''))
    .filter((origin) => origin.length > 0);
  app.enableCors({ origin: origins, credentials: true });

  setupSwagger(app);

  // Development without R2: uploads are saved to disk and served from here.
  if (useLocalDisk(settings)) {
    app.use(LOCAL_UPLOADS_ROUTE, receiveLocalUpload);
    app.use(LOCAL_ASSETS_ROUTE, (request: Request, response: Response, next: NextFunction) => {
      const { download } = request.query;
      if (typeof download === 'string') response.attachment(download);
      next();
    });
    app.useStaticAssets(LOCAL_ASSETS_DIR, { prefix: LOCAL_ASSETS_ROUTE });
  }

  const config = app.get<ConfigService<Env, true>>(ConfigService);
  const port = config.get('PORT', { infer: true });
  await app.listen(port);

  Logger.log(
    `Zeyoo API listening on port ${port} (prefix /${API_PREFIX}, Open API /public/v1)`,
    'Bootstrap',
  );
}

void bootstrap();
