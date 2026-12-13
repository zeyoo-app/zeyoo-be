import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Env } from '@platform/config/env.schema';
import { PayoutProvider, SendPayoutInput } from '../../domain/ports/payout-provider.port';

/**
 * STUB. Instant SAR payouts to Saudi bank accounts through a local provider (Moyasar or
 * Tap; the Client has not chosen yet), ideally over sarie, the central bank's instant rail.
 * Switched off unless LOCAL_SAR_PAYOUTS_ENABLED=true, and refuses to run in production
 * until the real integration replaces send(). Still needed:
 *  - the provider's API client, credentials (env) and idempotency on withdrawalId;
 *  - collecting and verifying each creator's IBAN / beneficiary (not stored anywhere yet);
 *  - a webhook to confirm or fail the transfer, and moving a failed one back to REQUESTED;
 *  - reconciliation of the provider balance against PLATFORM_PAYOUT_SOURCE.
 */
@Injectable()
export class LocalSarPayoutProvider implements PayoutProvider {
  readonly key = 'local_sar';
  private readonly logger = new Logger(LocalSarPayoutProvider.name);
  private readonly enabled: boolean;
  private readonly production: boolean;

  constructor(config: ConfigService<Env, true>) {
    this.enabled = config.get('LOCAL_SAR_PAYOUTS_ENABLED', { infer: true });
    this.production = config.get('NODE_ENV', { infer: true }) === 'production';
  }

  canPay(input: Pick<SendPayoutInput, 'currencyCode' | 'speed'>): boolean {
    return this.enabled && input.speed === 'INSTANT' && input.currencyCode === 'SAR';
  }

  send(input: SendPayoutInput): Promise<{ reference: string }> {
    if (this.production) {
      return Promise.reject(
        new Error('The local SAR payout provider is a stub and cannot send real money.'),
      );
    }
    this.logger.warn(
      `Stub local SAR payout of ${input.amountMinor} ${input.currencyCode} for withdrawal ${input.withdrawalId}`,
    );
    return Promise.resolve({ reference: `local_stub_${input.withdrawalId}` });
  }
}
