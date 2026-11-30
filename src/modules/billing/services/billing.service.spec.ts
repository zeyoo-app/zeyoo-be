import { ConflictException, HttpException } from '@nestjs/common';
import { BillingService } from './billing.service';

interface Setup {
  subscription?: object | null;
  card?: object | null;
  canPublishPerks?: boolean;
}

const PERKS_PLAN = {
  key: 'perks',
  priceMinor: 4900,
  currencyCode: 'USD',
  stripePriceId: 'price_perks',
};
const SAVED_CARD = {
  organizationId: 'org-1',
  brand: 'visa',
  last4: '4242',
  stripeCustomerId: 'cus_1',
  stripePaymentMethodId: 'pm_1',
};

// eslint-disable-next-line @typescript-eslint/explicit-function-return-type -- test fixture; the mocks' types are what the tests use
function build({ subscription = null, card = null, canPublishPerks = false }: Setup = {}) {
  const update = jest.fn().mockResolvedValue({});
  const upsert = jest.fn().mockResolvedValue({});
  const invoiceUpsert = jest.fn().mockResolvedValue({});
  const prisma = {
    plan: { findUnique: jest.fn().mockResolvedValue(PERKS_PLAN) },
    subscription: {
      findUnique: jest.fn().mockResolvedValue(subscription),
      update,
      upsert,
    },
    billingPaymentMethod: { findUnique: jest.fn().mockResolvedValue(card) },
    billingInvoice: { upsert: invoiceUpsert, findMany: jest.fn().mockResolvedValue([]) },
  };
  const gateway = {
    createSubscriptionCheckout: jest
      .fn()
      .mockResolvedValue({ url: 'https://checkout.stripe.com/x' }),
    subscribeWithSavedCard: jest
      .fn()
      .mockResolvedValue({ outcome: 'ACTIVE', stripeSubscriptionId: 'sub_new' }),
    pendingConfirmation: jest.fn().mockResolvedValue(null),
    cancelAtPeriodEnd: jest.fn().mockResolvedValue(new Date('2026-12-05T00:00:00Z')),
    resume: jest.fn().mockResolvedValue(undefined),
  };
  const campaigns = {
    requireCampaign: jest.fn().mockResolvedValue({ id: 'campaign-1', organizationId: 'org-1' }),
    publish: jest.fn().mockResolvedValue({}),
    requestPerkPublish: jest.fn().mockResolvedValue({}),
    publishPendingPerks: jest.fn().mockResolvedValue(1),
    resumePerkCampaigns: jest.fn().mockResolvedValue(0),
    pausePerkCampaigns: jest.fn().mockResolvedValue(2),
  };
  const service = new BillingService(
    prisma as never,
    { assertMember: jest.fn().mockResolvedValue(undefined) } as never,
    {
      assertOwner: jest.fn().mockResolvedValue(undefined),
      ownerUserIds: jest.fn().mockResolvedValue(['owner']),
    } as never,
    {
      organizationTotals: jest.fn().mockResolvedValue({
        monthlySpend: { minorUnits: 0, currency: 'USD' },
        totalFunded: { minorUnits: 0, currency: 'USD' },
        walletBalance: { minorUnits: 0, currency: 'USD' },
      }),
    } as never,
    { forOrganization: jest.fn().mockResolvedValue({ canPublishPerks, cashFeeBps: 500 }) } as never,
    campaigns as never,
    { notify: jest.fn().mockResolvedValue(undefined) } as never,
    { get: jest.fn().mockReturnValue('https://zeyoo.app') } as never,
    gateway as never,
  );
  return { service, gateway, campaigns, update, upsert, invoiceUpsert };
}

const active = {
  organizationId: 'org-1',
  planKey: 'perks',
  status: 'ACTIVE',
  stripeSubscriptionId: 'sub_1',
  cancelAt: null,
};

describe('BillingService Perks plan', () => {
  it('sends a company without the plan to Stripe Checkout', async () => {
    const { service, gateway } = build();

    const result = await service.startCheckout('org-1', 'owner');

    expect(result.url).toBe('https://checkout.stripe.com/x');
    expect(gateway.createSubscriptionCheckout).toHaveBeenCalledWith(
      expect.objectContaining({ planKey: 'perks', priceId: 'price_perks' }),
    );
  });

  it('refuses a second subscription', async () => {
    const { service } = build({ subscription: active });

    await expect(service.startCheckout('org-1', 'owner')).rejects.toBeInstanceOf(ConflictException);
  });

  it('cancels at the end of the paid period and reports when the plan ends', async () => {
    const { service, gateway, update } = build({ subscription: active });

    const result = await service.cancel('org-1', 'owner');

    expect(gateway.cancelAtPeriodEnd).toHaveBeenCalledWith('sub_1');
    expect(result.planEndsAt).toBe('2026-12-05T00:00:00.000Z');
    expect(update).toHaveBeenCalledWith({
      where: { organizationId: 'org-1' },
      data: { cancelAt: new Date('2026-12-05T00:00:00Z') },
    });
  });

  it('has nothing to cancel without the plan', async () => {
    const { service } = build();

    await expect(service.cancel('org-1', 'owner')).rejects.toBeInstanceOf(ConflictException);
  });

  it('keeps a cancelled plan when the company changes its mind', async () => {
    const { service, gateway } = build({
      subscription: { ...active, cancelAt: new Date('2026-12-05T00:00:00Z') },
    });

    await service.resume('org-1', 'owner');

    expect(gateway.resume).toHaveBeenCalledWith('sub_1');
  });

  it('summarises the plan, its end date and the flat Cash fee', async () => {
    const { service } = build({
      subscription: { ...active, cancelAt: new Date('2026-12-05T00:00:00Z') },
    });

    const billing = await service.getBilling('org-1', 'member');

    expect(billing).toMatchObject({
      perksPlan: 'ACTIVE',
      perksPrice: { minorUnits: 4900, currency: 'USD' },
      planEndsAt: '2026-12-05T00:00:00.000Z',
      cashFeeBps: 500,
    });
  });

  it('reports no plan for a company that never subscribed', async () => {
    const { service } = build();

    await expect(service.getBilling('org-1', 'member')).resolves.toMatchObject({
      perksPlan: 'NONE',
    });
  });
});

describe('BillingService.subscribeAndPublish', () => {
  it('just publishes when the company is already subscribed', async () => {
    const { service, campaigns, gateway } = build({ canPublishPerks: true });

    const result = await service.subscribeAndPublish('campaign-1', 'owner');

    expect(result).toEqual({ status: 'PUBLISHED', campaignId: 'campaign-1' });
    expect(campaigns.publish).toHaveBeenCalledWith('campaign-1', 'owner');
    expect(gateway.subscribeWithSavedCard).not.toHaveBeenCalled();
  });

  it('charges the saved card, turns the plan on and publishes the campaign', async () => {
    const { service, campaigns, gateway, upsert } = build({ card: SAVED_CARD });

    const result = await service.subscribeAndPublish('campaign-1', 'owner');

    expect(result.status).toBe('PUBLISHED');
    expect(gateway.subscribeWithSavedCard).toHaveBeenCalledWith(
      expect.objectContaining({
        customerId: 'cus_1',
        paymentMethodId: 'pm_1',
        priceId: 'price_perks',
      }),
    );
    expect(campaigns.requestPerkPublish).toHaveBeenCalledWith('campaign-1', 'owner');
    expect(upsert).toHaveBeenLastCalledWith(
      expect.objectContaining({ update: expect.objectContaining({ status: 'ACTIVE' }) }),
    );
    expect(campaigns.publishPendingPerks).toHaveBeenCalledWith('org-1');
  });

  it('hands back the 3-D Secure confirmation and waits for Stripe', async () => {
    const { service, gateway, campaigns } = build({ card: SAVED_CARD });
    gateway.subscribeWithSavedCard.mockResolvedValue({
      outcome: 'REQUIRES_ACTION',
      stripeSubscriptionId: 'sub_new',
      clientSecret: 'pi_secret',
    });

    const result = await service.subscribeAndPublish('campaign-1', 'owner');

    expect(result).toEqual({
      status: 'REQUIRES_ACTION',
      campaignId: 'campaign-1',
      clientSecret: 'pi_secret',
    });
    expect(campaigns.publishPendingPerks).not.toHaveBeenCalled();
  });

  it('reuses a confirmation already waiting instead of charging again', async () => {
    const { service, gateway } = build({
      card: SAVED_CARD,
      subscription: { ...active, status: 'INCOMPLETE' },
    });
    gateway.pendingConfirmation.mockResolvedValue({ clientSecret: 'pi_secret', confirmUrl: null });

    const result = await service.subscribeAndPublish('campaign-1', 'owner');

    expect(result.status).toBe('REQUIRES_ACTION');
    expect(gateway.subscribeWithSavedCard).not.toHaveBeenCalled();
  });

  it('uses hosted Checkout when no card is saved', async () => {
    const { service } = build();

    const result = await service.subscribeAndPublish('campaign-1', 'owner');

    expect(result).toMatchObject({
      status: 'CHECKOUT',
      checkoutUrl: 'https://checkout.stripe.com/x',
    });
  });

  it('reports a declined card as payment required', async () => {
    const { service, gateway } = build({ card: SAVED_CARD });
    gateway.subscribeWithSavedCard.mockResolvedValue({
      outcome: 'DECLINED',
      message: 'Your card was declined.',
    });

    const error = await service.subscribeAndPublish('campaign-1', 'owner').catch((e: unknown) => e);

    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(402);
  });
});

describe('BillingService webhooks', () => {
  it('pauses live Perk campaigns when the plan ends', async () => {
    const { service, campaigns, update } = build({ subscription: { ...active, id: 'row-1' } });

    await service.cancelByStripeId('sub_1');

    expect(update).toHaveBeenCalledWith({ where: { id: 'row-1' }, data: { status: 'CANCELED' } });
    expect(campaigns.pausePerkCampaigns).toHaveBeenCalledWith('org-1');
  });

  it('records a paid invoice once and turns on a plan still waiting for it', async () => {
    const { service, invoiceUpsert, campaigns } = build({
      subscription: { ...active, status: 'INCOMPLETE' },
    });

    await service.recordInvoicePaid({
      stripeInvoiceId: 'in_1',
      stripeSubscriptionId: 'sub_1',
      organizationId: null,
      amountPaid: 4900,
      currencyCode: 'USD',
      description: 'Zeyoo Perks — monthly plan',
      paidAt: new Date('2026-12-01T00:00:00Z'),
    });

    expect(invoiceUpsert).toHaveBeenCalledWith(
      expect.objectContaining({ where: { stripeInvoiceId: 'in_1' }, update: {} }),
    );
    expect(campaigns.publishPendingPerks).toHaveBeenCalledWith('org-1');
  });
});
