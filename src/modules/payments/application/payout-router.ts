import { Inject, Injectable } from '@nestjs/common';
import {
  PAYOUT_PROVIDERS,
  PayoutProvider,
  SendPayoutInput,
} from '../domain/ports/payout-provider.port';

/**
 * Picks the provider for a payout: the first switched-on provider that can take it, in
 * the registered order (local providers first, Stripe last as the catch-all).
 */
@Injectable()
export class PayoutRouter {
  constructor(@Inject(PAYOUT_PROVIDERS) private readonly providers: PayoutProvider[]) {}

  pick(input: Pick<SendPayoutInput, 'currencyCode' | 'speed'>): PayoutProvider {
    const provider = this.providers.find((candidate) => candidate.canPay(input));
    if (!provider) {
      throw new Error(`No payout provider can pay ${input.currencyCode} (${input.speed}).`);
    }
    return provider;
  }
}
