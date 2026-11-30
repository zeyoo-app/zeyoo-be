/**
 * Zeyoo Perks is the only paid plan. It covers Perk campaigns (unlimited, no budget to
 * fund) and is billed monthly in US dollars. Cash campaigns need no plan: Zeyoo adds a
 * flat fee to each Cash campaign's budget instead (CASH_FEE_BPS).
 */
export interface PlanDefinition {
  key: PlanKey;
  name: string;
  /** Monthly price in minor units (US cents). */
  priceMinorUsd: number;
  /** Stripe Price lookup key. */
  lookupKey: string;
}

export type PlanKey = 'perks';

export const PERKS_PLAN_KEY: PlanKey = 'perks';

export const PLAN_CATALOG: readonly PlanDefinition[] = [
  {
    key: PERKS_PLAN_KEY,
    name: 'Zeyoo Perks',
    priceMinorUsd: 4900,
    lookupKey: 'zeyoo_perks_monthly',
  },
];

/** Zeyoo's fee on every Cash campaign, added to the budget at funding (500 = 5%). */
export const CASH_FEE_BPS = 500;

export function planDefinition(key: string): PlanDefinition | undefined {
  return PLAN_CATALOG.find((plan) => plan.key === key);
}
