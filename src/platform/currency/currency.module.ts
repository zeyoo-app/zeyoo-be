import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Env } from '@platform/config/env.schema';
import { CurrenciesController } from './currencies.controller';
import { CurrencyPolicy } from './currency-policy';
import { parseSupportedCurrencies } from './stripe-currencies';

/** Binds the {@link CurrencyPolicy} from SUPPORTED_CURRENCIES. */
@Global()
@Module({
  controllers: [CurrenciesController],
  providers: [
    {
      provide: CurrencyPolicy,
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>): CurrencyPolicy =>
        new CurrencyPolicy(
          parseSupportedCurrencies(config.get('SUPPORTED_CURRENCIES', { infer: true })),
        ),
    },
  ],
  exports: [CurrencyPolicy],
})
export class CurrencyModule {}
