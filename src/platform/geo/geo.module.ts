import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Env } from '@platform/config/env.schema';
import { DisabledGeocoder, Geocoder } from './geocoder';
import { GoogleGeocoder } from './google.geocoder';

/** Binds the {@link Geocoder} port: Google when GOOGLE_MAPS_API_KEY is set. */
@Global()
@Module({
  providers: [
    {
      provide: Geocoder,
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>): Geocoder => {
        const key = config.get('GOOGLE_MAPS_API_KEY', { infer: true });
        return key ? new GoogleGeocoder(key) : new DisabledGeocoder();
      },
    },
  ],
  exports: [Geocoder],
})
export class GeoModule {}
