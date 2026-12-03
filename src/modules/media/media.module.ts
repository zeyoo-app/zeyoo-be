import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Env } from '@platform/config/env.schema';
import { MediaAssetsController } from './controllers/media-assets.controller';
import { MyMediaController } from './controllers/my-media.controller';
import { UploadsController } from './controllers/uploads.controller';
import { MediaService } from './services/media.service';
import { UploadsService } from './services/uploads.service';
import { ImageStorage } from './storage/image-storage';
import { LOCAL_BUCKET, LocalDiskImageStorage } from './storage/local-disk-image-storage';
import { R2ImageStorage } from './storage/r2-image-storage';

@Module({
  controllers: [MediaAssetsController, MyMediaController, UploadsController],
  providers: [
    MediaService,
    UploadsService,
    {
      provide: ImageStorage,
      inject: [ConfigService],
      // R2 everywhere, except a development server started with R2_BUCKET=local.
      useFactory: (config: ConfigService<Env, true>): ImageStorage =>
        useLocalDisk(config) ? new LocalDiskImageStorage() : new R2ImageStorage(config),
    },
  ],
  exports: [MediaService, UploadsService],
})
export class MediaModule {}

export function useLocalDisk(config: ConfigService<Env, true>): boolean {
  return (
    config.get('NODE_ENV', { infer: true }) !== 'production' &&
    config.get('R2_BUCKET', { infer: true }) === LOCAL_BUCKET
  );
}
