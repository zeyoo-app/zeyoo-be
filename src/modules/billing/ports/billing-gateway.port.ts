export const BILLING_GATEWAY = 'BillingGatewayPort';

export interface SubscriptionCheckoutInput {
  organizationId: string;
  planKey: string;
  priceId: string;
  successUrl: string;
  cancelUrl: string;
}

export interface CardSetupCheckoutInput {
  organizationId: string;
  successUrl: string;
  cancelUrl: string;
}

export interface SavedCardSubscriptionInput {
  organizationId: string;
  planKey: string;
  priceId: string;
  customerId: string;
  paymentMethodId: string;
}

/**
 * How charging the saved card went: paid (the plan is live), the bank wants the
 * cardholder to confirm (3-D Secure, finished in the app with `clientSecret`), or the
 * card was declined (nothing is left open at Stripe).
 */
export type SavedCardSubscriptionResult =
  | { outcome: 'ACTIVE'; stripeSubscriptionId: string }
  | {
      outcome: 'REQUIRES_ACTION';
      stripeSubscriptionId: string;
      clientSecret: string;
      /** Stripe's hosted invoice page, where the cardholder can confirm without a Stripe SDK. */
      confirmUrl: string | null;
    }
  | { outcome: 'DECLINED'; message: string };

export interface SavedCard {
  brand: string | null;
  last4: string;
  paymentMethodId: string;
}

/** Stripe subscription states the product acts on. */
export type BillingSubscriptionState = 'ACTIVE' | 'PAST_DUE' | 'CANCELED' | 'INCOMPLETE';

export type BillingEvent =
  | { kind: 'SUBSCRIPTION_ACTIVATED'; organizationId: string; stripeSubscriptionId: string }
  | { kind: 'CARD_SAVED'; organizationId: string; setupIntentId: string }
  | { kind: 'SUBSCRIPTION_CANCELED'; stripeSubscriptionId: string }
  | {
      kind: 'SUBSCRIPTION_STATE_CHANGED';
      stripeSubscriptionId: string;
      state: BillingSubscriptionState;
    }
  | {
      kind: 'INVOICE_PAID';
      stripeInvoiceId: string;
      stripeSubscriptionId: string;
      /** From the subscription's metadata, when Stripe includes it. */
      organizationId: string | null;
      amountPaid: number;
      currencyCode: string;
      description: string;
      paidAt: Date;
    }
  | { kind: 'INVOICE_PAYMENT_FAILED'; stripeSubscriptionId: string }
  | { kind: 'IGNORED' };

export interface BillingGatewayPort {
  createSubscriptionCheckout(input: SubscriptionCheckoutInput): Promise<{ url: string }>;
  /** Starts the plan on the company's saved card, without leaving the app. */
  subscribeWithSavedCard(input: SavedCardSubscriptionInput): Promise<SavedCardSubscriptionResult>;
  /** How to confirm a subscription still waiting for the cardholder, if it is. */
  pendingConfirmation(
    stripeSubscriptionId: string,
  ): Promise<{ clientSecret: string; confirmUrl: string | null } | null>;
  /** Ends the subscription when the paid period runs out; returns that date. */
  cancelAtPeriodEnd(stripeSubscriptionId: string): Promise<Date>;
  /** Undoes a scheduled cancellation, so the subscription renews as before. */
  resume(stripeSubscriptionId: string): Promise<void>;
  /** Hosted page where the brand enters a card; the card never reaches our servers. */
  createCardSetupCheckout(input: CardSetupCheckoutInput): Promise<{ url: string }>;
  /** Display details and id of the card saved by a completed setup. */
  describeSavedCard(setupIntentId: string): Promise<SavedCard>;
  /**
   * Attaches the card to the company's Stripe customer (created when there is none) and
   * makes it the default, so the plan can be charged to it. Returns the customer id.
   */
  attachCardToCustomer(input: {
    organizationId: string;
    customerId: string | null;
    paymentMethodId: string;
  }): Promise<string>;
  parseWebhookEvent(payload: Buffer, signature: string): BillingEvent;
}
