import { Inject, Injectable } from '@nestjs/common';
import { PAYMENT_GATEWAY, PaymentGatewayPort } from '../../domain/ports/payment-gateway.port';
import { PayoutProvider, SendPayoutInput } from '../../domain/ports/payout-provider.port';

/**
 * The existing route: a Stripe Connect transfer to the creator's connected account. For an
 * instant withdrawal the transfer is simply sent straight away instead of waiting for staff;
 * Stripe Instant Payouts is not offered for Saudi accounts, so the bank leg is unchanged.
 */
@Injectable()
export class StripePayoutProvider implements PayoutProvider {
  readonly key = 'stripe';

  constructor(@Inject(PAYMENT_GATEWAY) private readonly gateway: PaymentGatewayPort) {}

  canPay(): boolean {
    return true;
  }

  async send(input: SendPayoutInput): Promise<{ reference: string }> {
    if (!input.stripeAccountId) {
      throw new Error('The creator has not configured a payout account.');
    }
    const payout = await this.gateway.createPayout({
      amountMinor: input.amountMinor,
      currencyCode: input.currencyCode,
      destinationAccountId: input.stripeAccountId,
      metadata: { withdrawalId: input.withdrawalId, speed: input.speed },
    });
    return { reference: payout.payoutId };
  }
}
