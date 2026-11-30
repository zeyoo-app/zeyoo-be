import { PrismaClient } from '@prisma/client';
import Stripe from 'stripe';

import { PLAN_CATALOG, type PlanDefinition } from '../src/modules/entitlements/domain/plan-catalog';

const CURRENCY_CODE = 'USD';

/**
 * Writes the plan catalog (Zeyoo Perks) and removes any plan no longer in it. The plan
 * is billed by a Stripe Price found by its lookup key, created in USD on first run, so
 * re-running is safe and changes nothing. Without STRIPE_SECRET_KEY the plan is written
 * but not purchasable.
 */
export async function seedPlans(prisma: PrismaClient): Promise<void> {
  const secretKey = process.env.STRIPE_SECRET_KEY;
  const stripe = secretKey ? new Stripe(secretKey) : null;
  if (!stripe) {
    console.warn('STRIPE_SECRET_KEY not set: plans are seeded without a Stripe price.');
  }

  for (const plan of PLAN_CATALOG) {
    const stripePriceId = stripe ? await ensureStripePrice(stripe, plan) : null;
    const data = {
      name: plan.name,
      priceMinor: plan.priceMinorUsd,
      currencyCode: CURRENCY_CODE,
      ...(stripePriceId ? { stripePriceId } : {}),
    };
    await prisma.plan.upsert({
      where: { key: plan.key },
      update: data,
      create: { key: plan.key, ...data },
    });
  }
  await prisma.plan.deleteMany({ where: { key: { notIn: PLAN_CATALOG.map((plan) => plan.key) } } });
}

async function ensureStripePrice(stripe: Stripe, plan: PlanDefinition): Promise<string> {
  const existing = await stripe.prices.list({
    lookup_keys: [plan.lookupKey],
    active: true,
    limit: 1,
  });
  if (existing.data[0]) {
    return existing.data[0].id;
  }
  const product = await stripe.products.create({
    name: plan.name,
    metadata: { planKey: plan.key },
  });
  const price = await stripe.prices.create({
    product: product.id,
    lookup_key: plan.lookupKey,
    currency: 'usd',
    unit_amount: plan.priceMinorUsd,
    recurring: { interval: 'month' },
    metadata: { planKey: plan.key },
  });
  return price.id;
}

if (require.main === module) {
  const prisma = new PrismaClient();
  seedPlans(prisma)
    .then(() => prisma.$disconnect())
    .catch(async (error) => {
      console.error(error);
      await prisma.$disconnect();
      process.exit(1);
    });
}
