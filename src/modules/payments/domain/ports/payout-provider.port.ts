export const PAYOUT_PROVIDERS = 'PayoutProviders';

export type PayoutSpeed = 'STANDARD' | 'INSTANT';

export interface SendPayoutInput {
  withdrawalId: string;
  creatorUserId: string;
  /** What the creator receives, after any instant fee (minor units). */
  amountMinor: number;
  currencyCode: string;
  speed: PayoutSpeed;
  /** The creator's Stripe connected account, when they have one. */
  stripeAccountId: string | null;
}

/**
 * One way of sending a creator's money to them. Stripe Connect is the default route;
 * a local SAR provider (Moyasar or Tap) can take instant SAR payouts to Saudi banks,
 * which Stripe Instant Payouts does not cover.
 */
export interface PayoutProvider {
  /** Stored on the withdrawal as payoutProvider. */
  readonly key: string;
  /** Whether this provider is switched on and can take this payout. */
  canPay(input: Pick<SendPayoutInput, 'currencyCode' | 'speed'>): boolean;
  send(input: SendPayoutInput): Promise<{ reference: string }>;
}
