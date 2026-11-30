import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Stripe from 'stripe';
import { Env } from '@platform/config/env.schema';
import {
  BillingEvent,
  BillingGatewayPort,
  BillingSubscriptionState,
  CardSetupCheckoutInput,
  SavedCard,
  SavedCardSubscriptionInput,
  SavedCardSubscriptionResult,
  SubscriptionCheckoutInput,
} from '../ports/billing-gateway.port';

const STATE_BY_STRIPE_STATUS: Partial<
  Record<Stripe.Subscription.Status, BillingSubscriptionState>
> = {
  active: 'ACTIVE',
  trialing: 'ACTIVE',
  past_due: 'PAST_DUE',
  unpaid: 'CANCELED',
  canceled: 'CANCELED',
  incomplete_expired: 'CANCELED',
  incomplete: 'INCOMPLETE',
};

@Injectable()
export class StripeBillingGateway implements BillingGatewayPort {
  private readonly stripe: Stripe;
  private readonly webhookSecret: string;

  constructor(config: ConfigService<Env, true>) {
    this.stripe = new Stripe(config.get('STRIPE_SECRET_KEY', { infer: true }));
    this.webhookSecret =
      config.get('STRIPE_BILLING_WEBHOOK_SECRET', { infer: true }) ??
      config.get('STRIPE_WEBHOOK_SECRET', { infer: true });
  }

  async createSubscriptionCheckout(input: SubscriptionCheckoutInput): Promise<{ url: string }> {
    const metadata = { organizationId: input.organizationId, planKey: input.planKey };
    const session = await this.stripe.checkout.sessions.create({
      mode: 'subscription',
      line_items: [{ price: input.priceId, quantity: 1 }],
      success_url: input.successUrl,
      cancel_url: input.cancelUrl,
      metadata,
      // Copied onto the subscription so renewals' invoices name the organization.
      subscription_data: { metadata },
    });
    if (!session.url) {
      throw new Error('Stripe did not return a checkout URL.');
    }
    return { url: session.url };
  }

  async subscribeWithSavedCard(
    input: SavedCardSubscriptionInput,
  ): Promise<SavedCardSubscriptionResult> {
    const subscription = await this.stripe.subscriptions.create({
      customer: input.customerId,
      items: [{ price: input.priceId }],
      default_payment_method: input.paymentMethodId,
      // Stripe tries the card now; if the bank wants 3-D Secure the subscription waits
      // as `incomplete` and the app confirms it with the payment's client secret.
      payment_behavior: 'allow_incomplete',
      metadata: { organizationId: input.organizationId, planKey: input.planKey },
      expand: ['latest_invoice.payment_intent'],
    });
    if (subscription.status === 'active' || subscription.status === 'trialing') {
      return { outcome: 'ACTIVE', stripeSubscriptionId: subscription.id };
    }
    const intent = paymentIntentOf(subscription);
    if (intent?.status === 'requires_action' && intent.client_secret) {
      return {
        outcome: 'REQUIRES_ACTION',
        stripeSubscriptionId: subscription.id,
        clientSecret: intent.client_secret,
        confirmUrl: hostedInvoiceUrlOf(subscription),
      };
    }
    // Declined: don't leave an incomplete subscription behind to retry later.
    await this.stripe.subscriptions.cancel(subscription.id).catch(() => undefined);
    return {
      outcome: 'DECLINED',
      message: intent?.last_payment_error?.message ?? 'Your card was declined.',
    };
  }

  async pendingConfirmation(
    stripeSubscriptionId: string,
  ): Promise<{ clientSecret: string; confirmUrl: string | null } | null> {
    const subscription = await this.stripe.subscriptions.retrieve(stripeSubscriptionId, {
      expand: ['latest_invoice.payment_intent'],
    });
    if (subscription.status !== 'incomplete') {
      return null;
    }
    const intent = paymentIntentOf(subscription);
    return intent?.status === 'requires_action' && intent.client_secret
      ? { clientSecret: intent.client_secret, confirmUrl: hostedInvoiceUrlOf(subscription) }
      : null;
  }

  async cancelAtPeriodEnd(stripeSubscriptionId: string): Promise<Date> {
    const subscription = await this.stripe.subscriptions.update(stripeSubscriptionId, {
      cancel_at_period_end: true,
    });
    const endsAt = subscription.cancel_at ?? subscription.current_period_end;
    if (!endsAt) {
      throw new Error('Stripe did not report when the subscription ends.');
    }
    return new Date(endsAt * 1000);
  }

  async resume(stripeSubscriptionId: string): Promise<void> {
    await this.stripe.subscriptions.update(stripeSubscriptionId, { cancel_at_period_end: false });
  }

  async createCardSetupCheckout(input: CardSetupCheckoutInput): Promise<{ url: string }> {
    const session = await this.stripe.checkout.sessions.create({
      mode: 'setup',
      currency: 'usd',
      payment_method_types: ['card'],
      success_url: input.successUrl,
      cancel_url: input.cancelUrl,
      metadata: { organizationId: input.organizationId },
    });
    if (!session.url) {
      throw new Error('Stripe did not return a checkout URL.');
    }
    return { url: session.url };
  }

  async describeSavedCard(setupIntentId: string): Promise<SavedCard> {
    const intent = await this.stripe.setupIntents.retrieve(setupIntentId, {
      expand: ['payment_method'],
    });
    const method = intent.payment_method;
    if (!method || typeof method === 'string' || !method.card) {
      throw new Error('Setup intent has no saved card.');
    }
    return {
      brand: method.card.brand ?? null,
      last4: method.card.last4,
      paymentMethodId: method.id,
    };
  }

  async attachCardToCustomer(input: {
    organizationId: string;
    customerId: string | null;
    paymentMethodId: string;
  }): Promise<string> {
    const customerId =
      input.customerId ??
      (await this.stripe.customers.create({ metadata: { organizationId: input.organizationId } }))
        .id;
    await this.stripe.paymentMethods.attach(input.paymentMethodId, { customer: customerId });
    await this.stripe.customers.update(customerId, {
      invoice_settings: { default_payment_method: input.paymentMethodId },
    });
    return customerId;
  }

  parseWebhookEvent(payload: Buffer, signature: string): BillingEvent {
    const event = this.stripe.webhooks.constructEvent(payload, signature, this.webhookSecret);
    if (event.type === 'checkout.session.completed') {
      const session = event.data.object as Stripe.Checkout.Session;
      if (session.mode === 'setup') {
        return {
          kind: 'CARD_SAVED',
          organizationId: session.metadata?.organizationId ?? '',
          setupIntentId: String(session.setup_intent),
        };
      }
      if (session.mode !== 'subscription') {
        return { kind: 'IGNORED' };
      }
      return {
        kind: 'SUBSCRIPTION_ACTIVATED',
        organizationId: session.metadata?.organizationId ?? '',
        stripeSubscriptionId: String(session.subscription),
      };
    }
    if (event.type === 'customer.subscription.deleted') {
      return {
        kind: 'SUBSCRIPTION_CANCELED',
        stripeSubscriptionId: (event.data.object as Stripe.Subscription).id,
      };
    }
    if (event.type === 'customer.subscription.updated') {
      const subscription = event.data.object as Stripe.Subscription;
      const state = STATE_BY_STRIPE_STATUS[subscription.status];
      return state
        ? { kind: 'SUBSCRIPTION_STATE_CHANGED', stripeSubscriptionId: subscription.id, state }
        : { kind: 'IGNORED' };
    }
    if (event.type === 'invoice.paid') {
      const invoice = event.data.object as Stripe.Invoice;
      const subscriptionId = idOf(invoice.subscription);
      if (!subscriptionId || !invoice.id) {
        return { kind: 'IGNORED' };
      }
      return {
        kind: 'INVOICE_PAID',
        stripeInvoiceId: invoice.id,
        stripeSubscriptionId: subscriptionId,
        organizationId: invoice.subscription_details?.metadata?.organizationId ?? null,
        amountPaid: invoice.amount_paid,
        currencyCode: invoice.currency.toUpperCase(),
        description: 'Zeyoo Perks — monthly plan',
        paidAt: new Date((invoice.status_transitions?.paid_at ?? invoice.created) * 1000),
      };
    }
    if (event.type === 'invoice.payment_failed') {
      const subscriptionId = idOf((event.data.object as Stripe.Invoice).subscription);
      return subscriptionId
        ? { kind: 'INVOICE_PAYMENT_FAILED', stripeSubscriptionId: subscriptionId }
        : { kind: 'IGNORED' };
    }
    return { kind: 'IGNORED' };
  }
}

function idOf(value: string | { id: string } | null | undefined): string | null {
  if (!value) return null;
  return typeof value === 'string' ? value : value.id;
}

function paymentIntentOf(subscription: Stripe.Subscription): Stripe.PaymentIntent | null {
  const invoice = subscription.latest_invoice;
  if (!invoice || typeof invoice === 'string') return null;
  const intent = invoice.payment_intent;
  return intent && typeof intent !== 'string' ? intent : null;
}

function hostedInvoiceUrlOf(subscription: Stripe.Subscription): string | null {
  const invoice = subscription.latest_invoice;
  return invoice && typeof invoice !== 'string' ? (invoice.hosted_invoice_url ?? null) : null;
}
