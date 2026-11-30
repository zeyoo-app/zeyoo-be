/**
 * One-off: moves every Stripe subscription still on a former Growth / Scale price onto
 * the Zeyoo Perks price, without proration, so companies pay $49 from their next
 * renewal. The database side (planKey = 'perks') is done by the 20261201090000_perks
 * migration; run `pnpm seed:plans` first so the Perks price exists.
 *
 *   pnpm ts-node scripts/migrate-subscriptions-to-perks.ts          # dry run
 *   pnpm ts-node scripts/migrate-subscriptions-to-perks.ts --apply  # change Stripe
 */
import { PrismaClient } from '@prisma/client';
import Stripe from 'stripe';

const PERKS_LOOKUP_KEY = 'zeyoo_perks_monthly';

async function main(): Promise<void> {
  const apply = process.argv.includes('--apply');
  const secretKey = process.env.STRIPE_SECRET_KEY;
  if (!secretKey) throw new Error('STRIPE_SECRET_KEY is required.');
  const stripe = new Stripe(secretKey);
  const prisma = new PrismaClient();
  try {
    const [perksPrice] = (
      await stripe.prices.list({ lookup_keys: [PERKS_LOOKUP_KEY], active: true, limit: 1 })
    ).data;
    if (!perksPrice) throw new Error('No Perks price in Stripe. Run `pnpm seed:plans` first.');

    const subscriptions = await prisma.subscription.findMany({
      where: { stripeSubscriptionId: { not: null }, status: { in: ['ACTIVE', 'PAST_DUE'] } },
    });
    for (const row of subscriptions) {
      const subscription = await stripe.subscriptions.retrieve(row.stripeSubscriptionId as string);
      const item = subscription.items.data[0];
      if (!item || item.price.id === perksPrice.id) continue;
      console.log(
        `${apply ? 'Moving' : 'Would move'} org ${row.organizationId} (${subscription.id}) ` +
          `from ${item.price.lookup_key ?? item.price.id} to ${PERKS_LOOKUP_KEY}`,
      );
      if (!apply) continue;
      await stripe.subscriptions.update(subscription.id, {
        items: [{ id: item.id, price: perksPrice.id }],
        proration_behavior: 'none',
        metadata: { organizationId: row.organizationId, planKey: 'perks' },
      });
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
