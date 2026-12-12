import { Injectable } from '@nestjs/common';
import { PrismaService } from '@platform/database/prisma.service';
import { CASH_FEE_BPS, PERKS_PLAN_KEY } from '../domain/plan-catalog';
import { PlatformSettingsService } from './platform-settings.service';

export interface PlanEntitlements {
  /** The company has an active Zeyoo Perks subscription and may publish Perk campaigns. */
  canPublishPerks: boolean;
  /**
   * Zeyoo's fee on a Cash campaign budget, in basis points: the company's agreed fee if
   * staff set one, otherwise the platform default (both edited in the admin console).
   */
  cashFeeBps: number;
}

const BASIS_POINTS = 10_000;

/**
 * What an organization may do. Depends only on the database, so campaigns and
 * payments can both ask without depending on billing (which depends on them).
 */
@Injectable()
export class EntitlementsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: PlatformSettingsService,
  ) {}

  async forOrganization(organizationId: string): Promise<PlanEntitlements> {
    const [subscription, cashFeeBps] = await Promise.all([
      this.prisma.subscription.findUnique({
        where: { organizationId },
        select: { planKey: true, status: true },
      }),
      this.settings.cashFeeBpsFor(organizationId),
    ]);
    return {
      canPublishPerks: subscription?.status === 'ACTIVE' && subscription.planKey === PERKS_PLAN_KEY,
      cashFeeBps,
    };
  }

  /** The platform fee on a campaign budget, rounded to the nearest minor unit. */
  static feeMinor(budgetMinor: number, feeBps: number = CASH_FEE_BPS): number {
    return Math.round((budgetMinor * feeBps) / BASIS_POINTS);
  }
}
