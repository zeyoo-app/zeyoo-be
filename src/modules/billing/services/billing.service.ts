import {
  ConflictException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Plan, Subscription } from '@prisma/client';
import { ConfigService } from '@nestjs/config';
import { Env } from '@platform/config/env.schema';
import { PrismaService } from '@platform/database/prisma.service';
import { AppPaths, returnUrl, type ReturnClient } from '@platform/links';
import { CampaignService } from '@modules/campaigns/campaigns.public';
import { EntitlementsService, PERKS_PLAN_KEY } from '@modules/entitlements/entitlements.public';
import { MembershipService, OrganizationService } from '@modules/iam/iam.public';
import { NotificationService } from '@modules/notifications/notifications.public';
import { WalletService, type OrganizationLedgerEntryView } from '@modules/payments/payments.public';
import {
  BILLING_GATEWAY,
  BillingGatewayPort,
  BillingSubscriptionState,
} from '../ports/billing-gateway.port';

export type PerksPlanState = 'NONE' | 'ACTIVE' | 'PAST_DUE';

export interface BrandBillingView {
  /** The Zeyoo Perks plan: NONE until subscribed; PAST_DUE while Stripe retries a failed renewal. */
  perksPlan: PerksPlanState;
  /** Monthly price of the Perks plan (USD). */
  perksPrice: { minorUnits: number; currency: string };
  monthlySpend: { minorUnits: number; currency: string };
  totalFunded: { minorUnits: number; currency: string };
  paymentMethodLast4?: string;
  paymentMethodBrand?: string;
  /** Set once the company cancels: the plan runs until this date. */
  planEndsAt?: string;
  /** Prepaid wallet balance companies can spend on Cash campaigns (USD). */
  walletBalance: { minorUnits: number; currency: string };
  /** Zeyoo's fee added to each Cash campaign budget, in basis points (500 = 5%). */
  cashFeeBps: number;
}

/** A line in the company's wallet activity: ledger movements plus Perks plan charges. */
export interface BillingActivityEntry {
  id: string;
  kind: OrganizationLedgerEntryView['kind'] | 'subscription';
  code: OrganizationLedgerEntryView['code'] | 'perks_subscription';
  description: string;
  amount: { minorUnits: number; currency: string };
  date: string;
}

/**
 * What Subscribe & Publish did: published (plan paid, campaign live), the bank wants
 * the cardholder to confirm in the app (`clientSecret`, then the campaign goes live when
 * Stripe confirms), or no usable saved card (`checkoutUrl`, hosted Stripe page).
 */
export type SubscribeAndPublishResult =
  | { status: 'PUBLISHED'; campaignId: string }
  | {
      status: 'REQUIRES_ACTION';
      campaignId: string;
      clientSecret: string;
      /** Stripe's hosted page for confirming the payment, for clients without a Stripe SDK. */
      confirmUrl: string | null;
    }
  | { status: 'CHECKOUT'; campaignId: string; checkoutUrl: string };

const DEFAULT_PRICE_MINOR = 4900;

@Injectable()
export class BillingService {
  private readonly logger = new Logger(BillingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly organizations: OrganizationService,
    private readonly memberships: MembershipService,
    private readonly wallet: WalletService,
    private readonly entitlements: EntitlementsService,
    private readonly campaigns: CampaignService,
    private readonly notifications: NotificationService,
    private readonly config: ConfigService<Env, true>,
    @Inject(BILLING_GATEWAY) private readonly gateway: BillingGatewayPort,
  ) {}

  listPlans(): Promise<Plan[]> {
    return this.prisma.plan.findMany({ orderBy: { priceMinor: 'asc' } });
  }

  async getSubscription(organizationId: string, requesterId: string): Promise<Subscription | null> {
    await this.organizations.assertMember(organizationId, requesterId);
    return this.prisma.subscription.findUnique({ where: { organizationId } });
  }

  /** Subscribes to Zeyoo Perks through Stripe's hosted page (Profile › Perks Subscription). */
  async startCheckout(
    organizationId: string,
    requesterId: string,
    client: ReturnClient = 'web',
  ): Promise<{ url: string }> {
    await this.memberships.assertOwner(organizationId, requesterId);
    await this.assertNotSubscribed(organizationId);
    const base = this.config.get('APP_WEB_URL', { infer: true });
    const page = AppPaths.brandSubscription;
    return this.openCheckout(
      organizationId,
      returnUrl(base, `${page}?checkout=success`, client),
      returnUrl(base, `${page}?checkout=cancel`, client),
    );
  }

  /**
   * Publishes a Perk campaign, subscribing the company to Zeyoo Perks first if it is
   * not subscribed (P17). The saved card is charged in place; when the bank asks for
   * 3-D Secure the app confirms it and the campaign goes live when Stripe reports the
   * payment. Without a usable saved card the company goes through hosted Checkout.
   * Either way the campaign is published by {@link activate}, the one path that turns
   * the plan on, so a retried request or a late webhook publishes it exactly once.
   */
  async subscribeAndPublish(
    campaignId: string,
    requesterId: string,
    client: ReturnClient = 'web',
  ): Promise<SubscribeAndPublishResult> {
    const campaign = await this.campaigns.requireCampaign(campaignId);
    const organizationId = campaign.organizationId;
    await this.memberships.assertOwner(organizationId, requesterId);

    const plan = await this.entitlements.forOrganization(organizationId);
    if (plan.canPublishPerks) {
      await this.campaigns.publish(campaignId, requesterId);
      return { status: 'PUBLISHED', campaignId };
    }
    await this.campaigns.requestPerkPublish(campaignId, requesterId);

    // A payment already waiting for the cardholder: hand the same confirmation back.
    const current = await this.prisma.subscription.findUnique({ where: { organizationId } });
    if (current?.status === 'INCOMPLETE' && current.stripeSubscriptionId) {
      const pending = await this.gateway.pendingConfirmation(current.stripeSubscriptionId);
      if (pending) {
        return { status: 'REQUIRES_ACTION', campaignId, ...pending };
      }
    }

    const card = await this.prisma.billingPaymentMethod.findUnique({ where: { organizationId } });
    if (!card?.stripeCustomerId || !card.stripePaymentMethodId) {
      const base = this.config.get('APP_WEB_URL', { infer: true });
      const page = AppPaths.brandCampaign(campaignId);
      const { url } = await this.openCheckout(
        organizationId,
        returnUrl(base, `${page}?subscription=success`, client),
        returnUrl(base, `${page}?subscription=cancel`, client),
      );
      return { status: 'CHECKOUT', campaignId, checkoutUrl: url };
    }

    const perks = await this.requirePerksPlan();
    const result = await this.gateway.subscribeWithSavedCard({
      organizationId,
      planKey: PERKS_PLAN_KEY,
      priceId: perks.stripePriceId as string,
      customerId: card.stripeCustomerId,
      paymentMethodId: card.stripePaymentMethodId,
    });
    if (result.outcome === 'DECLINED') {
      throw new HttpException(
        {
          statusCode: HttpStatus.PAYMENT_REQUIRED,
          code: 'CARD_DECLINED',
          message: `${result.message} Update your card and try again.`,
        },
        HttpStatus.PAYMENT_REQUIRED,
      );
    }
    await this.prisma.subscription.upsert({
      where: { organizationId },
      update: {
        planKey: PERKS_PLAN_KEY,
        status: 'INCOMPLETE',
        stripeSubscriptionId: result.stripeSubscriptionId,
      },
      create: {
        organizationId,
        planKey: PERKS_PLAN_KEY,
        status: 'INCOMPLETE',
        stripeSubscriptionId: result.stripeSubscriptionId,
      },
    });
    if (result.outcome === 'REQUIRES_ACTION') {
      return {
        status: 'REQUIRES_ACTION',
        campaignId,
        clientSecret: result.clientSecret,
        confirmUrl: result.confirmUrl,
      };
    }
    await this.activate(organizationId, result.stripeSubscriptionId);
    return { status: 'PUBLISHED', campaignId };
  }

  /** Ends the Perks plan at the end of the period already paid for. */
  async cancel(organizationId: string, requesterId: string): Promise<{ planEndsAt: string }> {
    await this.memberships.assertOwner(organizationId, requesterId);
    const current = await this.requireActiveSubscription(organizationId);
    const endsAt = await this.gateway.cancelAtPeriodEnd(current.stripeSubscriptionId as string);
    await this.prisma.subscription.update({
      where: { organizationId },
      data: { cancelAt: endsAt },
    });
    return { planEndsAt: endsAt.toISOString() };
  }

  /** Keeps a plan the company had cancelled, so it renews as before. */
  async resume(organizationId: string, requesterId: string): Promise<void> {
    await this.memberships.assertOwner(organizationId, requesterId);
    const current = await this.requireActiveSubscription(organizationId);
    if (!current.cancelAt) {
      throw new ConflictException('This plan is not set to end.');
    }
    await this.gateway.resume(current.stripeSubscriptionId as string);
    await this.prisma.subscription.update({ where: { organizationId }, data: { cancelAt: null } });
  }

  /** The billing summary on the subscription and wallet screens (P1, P21). */
  async getBilling(organizationId: string, requesterId: string): Promise<BrandBillingView> {
    await this.organizations.assertMember(organizationId, requesterId);
    const [subscription, paymentMethod, totals, perks, entitlements] = await Promise.all([
      this.prisma.subscription.findUnique({ where: { organizationId } }),
      this.prisma.billingPaymentMethod.findUnique({ where: { organizationId } }),
      this.wallet.organizationTotals(organizationId),
      this.prisma.plan.findUnique({ where: { key: PERKS_PLAN_KEY } }),
      this.entitlements.forOrganization(organizationId),
    ]);
    const perksPlan: PerksPlanState =
      subscription?.status === 'ACTIVE'
        ? 'ACTIVE'
        : subscription?.status === 'PAST_DUE'
          ? 'PAST_DUE'
          : 'NONE';
    return {
      perksPlan,
      perksPrice: {
        minorUnits: perks?.priceMinor ?? DEFAULT_PRICE_MINOR,
        currency: perks?.currencyCode ?? 'USD',
      },
      planEndsAt:
        perksPlan !== 'NONE' && subscription?.cancelAt
          ? subscription.cancelAt.toISOString()
          : undefined,
      monthlySpend: totals.monthlySpend,
      totalFunded: totals.totalFunded,
      walletBalance: totals.walletBalance,
      paymentMethodLast4: paymentMethod?.last4,
      paymentMethodBrand: paymentMethod?.brand ?? undefined,
      cashFeeBps: entitlements.cashFeeBps,
    };
  }

  /** Wallet activity: top-ups and campaign money from the ledger, plus Perks plan charges. */
  async getActivity(organizationId: string, requesterId: string): Promise<BillingActivityEntry[]> {
    const [ledger, invoices] = await Promise.all([
      this.wallet.getOrganizationLedger(organizationId, requesterId),
      this.prisma.billingInvoice.findMany({
        where: { organizationId },
        orderBy: { paidAt: 'desc' },
        take: 100,
      }),
    ]);
    const charges: BillingActivityEntry[] = invoices.map((invoice) => ({
      id: invoice.id,
      kind: 'subscription',
      code: 'perks_subscription',
      description: invoice.description,
      amount: { minorUnits: -invoice.amountPaid, currency: invoice.currencyCode },
      date: invoice.paidAt.toISOString(),
    }));
    return [...ledger, ...charges].sort((a, b) => b.date.localeCompare(a.date));
  }

  /** Starts the hosted card-save flow; the client opens the returned URL. */
  async startCardSetup(
    organizationId: string,
    requesterId: string,
    client: ReturnClient = 'web',
  ): Promise<{ url: string }> {
    await this.memberships.assertOwner(organizationId, requesterId);
    const base = this.config.get('APP_WEB_URL', { infer: true });
    const page = AppPaths.brandPaymentMethod;
    return this.gateway.createCardSetupCheckout({
      organizationId,
      successUrl: returnUrl(base, `${page}?card=saved`, client),
      cancelUrl: returnUrl(base, `${page}?card=cancel`, client),
    });
  }

  /** Keeps the saved card's display details and attaches it to the company's Stripe customer. */
  async saveCard(organizationId: string, setupIntentId: string): Promise<void> {
    const card = await this.gateway.describeSavedCard(setupIntentId);
    const existing = await this.prisma.billingPaymentMethod.findUnique({
      where: { organizationId },
    });
    const customerId = await this.gateway.attachCardToCustomer({
      organizationId,
      customerId: existing?.stripeCustomerId ?? null,
      paymentMethodId: card.paymentMethodId,
    });
    const data = {
      brand: card.brand,
      last4: card.last4,
      stripeCustomerId: customerId,
      stripePaymentMethodId: card.paymentMethodId,
    };
    await this.prisma.billingPaymentMethod.upsert({
      where: { organizationId },
      update: data,
      create: { organizationId, ...data },
    });
  }

  /**
   * Turns the Perks plan on: the subscription becomes active, the Perk drafts the
   * company asked to publish go live, and Perk campaigns paused by a lapsed plan resume.
   * Safe to call more than once (Checkout return, saved-card charge, webhook).
   */
  async activate(organizationId: string, stripeSubscriptionId: string): Promise<void> {
    await this.prisma.subscription.upsert({
      where: { organizationId },
      update: { planKey: PERKS_PLAN_KEY, status: 'ACTIVE', stripeSubscriptionId, cancelAt: null },
      create: {
        organizationId,
        planKey: PERKS_PLAN_KEY,
        status: 'ACTIVE',
        stripeSubscriptionId,
      },
    });
    const [published, resumed] = await Promise.all([
      this.campaigns.publishPendingPerks(organizationId),
      this.campaigns.resumePerkCampaigns(organizationId),
    ]);
    if (published + resumed > 0) {
      this.logger.log(
        `Perks plan active for ${organizationId}: published ${published}, resumed ${resumed}.`,
      );
    }
  }

  /** The plan ended: live Perk campaigns are paused; issued vouchers stay valid. */
  async cancelByStripeId(stripeSubscriptionId: string): Promise<void> {
    const subscription = await this.prisma.subscription.findUnique({
      where: { stripeSubscriptionId },
    });
    if (!subscription) return;
    await this.prisma.subscription.update({
      where: { id: subscription.id },
      data: { status: 'CANCELED' },
    });
    await this.campaigns.pausePerkCampaigns(subscription.organizationId);
  }

  /** Follows Stripe's view of the subscription after renewals, retries and recoveries. */
  async applyState(stripeSubscriptionId: string, state: BillingSubscriptionState): Promise<void> {
    const subscription = await this.prisma.subscription.findUnique({
      where: { stripeSubscriptionId },
    });
    if (!subscription) return;
    if (state === 'ACTIVE') {
      await this.activate(subscription.organizationId, stripeSubscriptionId);
    } else if (state === 'CANCELED') {
      await this.cancelByStripeId(stripeSubscriptionId);
    } else if (state === 'PAST_DUE') {
      // Stripe keeps retrying the card; live campaigns keep running meanwhile.
      await this.prisma.subscription.update({
        where: { id: subscription.id },
        data: { status: 'PAST_DUE' },
      });
    }
  }

  /** A paid invoice: shown in wallet activity, and proof the plan is on. */
  async recordInvoicePaid(invoice: {
    stripeInvoiceId: string;
    stripeSubscriptionId: string;
    organizationId: string | null;
    amountPaid: number;
    currencyCode: string;
    description: string;
    paidAt: Date;
  }): Promise<void> {
    const subscription = await this.prisma.subscription.findUnique({
      where: { stripeSubscriptionId: invoice.stripeSubscriptionId },
    });
    const organizationId = subscription?.organizationId ?? invoice.organizationId;
    if (!organizationId) {
      this.logger.warn(`Paid invoice ${invoice.stripeInvoiceId} matches no organization.`);
      return;
    }
    await this.prisma.billingInvoice.upsert({
      where: { stripeInvoiceId: invoice.stripeInvoiceId },
      update: {},
      create: {
        organizationId,
        stripeInvoiceId: invoice.stripeInvoiceId,
        amountPaid: invoice.amountPaid,
        currencyCode: invoice.currencyCode,
        description: invoice.description,
        paidAt: invoice.paidAt,
      },
    });
    if (subscription?.status !== 'ACTIVE') {
      await this.activate(organizationId, invoice.stripeSubscriptionId);
    }
  }

  /** A renewal failed: tell the owners so the card can be fixed before the plan lapses. */
  async notifyPaymentFailed(stripeSubscriptionId: string): Promise<void> {
    const subscription = await this.prisma.subscription.findUnique({
      where: { stripeSubscriptionId },
    });
    if (!subscription || subscription.status === 'INCOMPLETE') return;
    const ownerIds = await this.memberships.ownerUserIds(subscription.organizationId);
    await Promise.all(
      ownerIds.map((userId) =>
        this.notifications.notify({
          userId,
          type: 'BILLING_PAYMENT_FAILED',
          title: 'Your Zeyoo Perks payment failed',
          body: 'Update your card to keep your Perk campaigns live.',
          link: AppPaths.brandSubscription,
        }),
      ),
    );
  }

  private async openCheckout(
    organizationId: string,
    successUrl: string,
    cancelUrl: string,
  ): Promise<{ url: string }> {
    const perks = await this.requirePerksPlan();
    const checkout = await this.gateway.createSubscriptionCheckout({
      organizationId,
      planKey: PERKS_PLAN_KEY,
      priceId: perks.stripePriceId as string,
      successUrl,
      cancelUrl,
    });
    const current = await this.prisma.subscription.findUnique({ where: { organizationId } });
    if (current?.status !== 'ACTIVE') {
      await this.prisma.subscription.upsert({
        where: { organizationId },
        update: { planKey: PERKS_PLAN_KEY, status: 'INCOMPLETE' },
        create: { organizationId, planKey: PERKS_PLAN_KEY, status: 'INCOMPLETE' },
      });
    }
    return checkout;
  }

  private async assertNotSubscribed(organizationId: string): Promise<void> {
    const current = await this.prisma.subscription.findUnique({ where: { organizationId } });
    if (current?.status === 'ACTIVE' || current?.status === 'PAST_DUE') {
      throw new ConflictException(
        current.cancelAt
          ? 'Your Perks plan is set to end. Keep it from Perks Subscription instead.'
          : 'You are already subscribed to Zeyoo Perks.',
      );
    }
  }

  private async requireActiveSubscription(organizationId: string): Promise<Subscription> {
    const current = await this.prisma.subscription.findUnique({ where: { organizationId } });
    if (
      !current?.stripeSubscriptionId ||
      (current.status !== 'ACTIVE' && current.status !== 'PAST_DUE')
    ) {
      throw new ConflictException('You have no Perks plan to change.');
    }
    return current;
  }

  private async requirePerksPlan(): Promise<Plan> {
    const plan = await this.prisma.plan.findUnique({ where: { key: PERKS_PLAN_KEY } });
    if (!plan) {
      throw new NotFoundException('The Perks plan is not set up.');
    }
    if (!plan.stripePriceId) {
      throw new ConflictException('The Perks plan is not purchasable yet.');
    }
    return plan;
  }
}
