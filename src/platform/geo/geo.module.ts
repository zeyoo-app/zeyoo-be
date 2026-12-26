import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Env } from '@platform/config/env.schema';
import { AreaSearch, DisabledAreaSearch } from './area-search';
import { DisabledGeocoder, Geocoder } from './geocoder';
import { GoogleAreaSearch } from './google.area-search';
import { GoogleGeocoder } from './google.geocoder';

/** Binds the {@link Geocoder} and {@link AreaSearch} ports: Google when GOOGLE_MAPS_API_KEY is set. */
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
    {
      provide: AreaSearch,
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>): AreaSearch => {
        const key = config.get('GOOGLE_MAPS_API_KEY', { infer: true });
        return key ? new GoogleAreaSearch(key) : new DisabledAreaSearch();
      },
    },
  ],
  exports: [Geocoder, AreaSearch],
})
export class GeoModule {}
