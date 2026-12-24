import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';

// Background-job entrypoint. Shares the application's dependency-injection context and
// runs the video queue (MediaQueue), which the API servers leave alone.
async function bootstrap(): Promise<void> {
  process.env.ZEYOO_PROCESS = 'worker';
  const app = await NestFactory.createApplicationContext(AppModule);
  app.enableShutdownHooks();
  Logger.log('Zeyoo worker started', 'Worker');
}

void bootstrap();
