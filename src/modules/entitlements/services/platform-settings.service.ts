import { Injectable, NotFoundException } from '@nestjs/common';
import { OrganizationFeeOverride, PlatformSettings } from '@prisma/client';
import { PrismaService } from '@platform/database/prisma.service';

const SETTINGS_ID = 'default';

export type RiskLevelKey = 'LOW' | 'MEDIUM' | 'HIGH';

export interface PlatformSettingsUpdate {
  cashFeeBps?: number;
  riskDelayLowDays?: number;
  riskDelayMediumDays?: number;
  riskDelayHighDays?: number;
  clipMonthlyMinutes?: number;
  clipWatermark?: boolean;
}

export interface FeeOverrideView extends OrganizationFeeOverride {
  organizationName: string;
}

/**
 * Platform money settings staff edit in the admin console. The row is created with
 * its defaults on first read, so a fresh database behaves like the old constants.
 */
@Injectable()
export class PlatformSettingsService {
  constructor(private readonly prisma: PrismaService) {}

  get(): Promise<PlatformSettings> {
    return this.prisma.platformSettings.upsert({
      where: { id: SETTINGS_ID },
      create: { id: SETTINGS_ID },
      update: {},
    });
  }

  update(changes: PlatformSettingsUpdate, adminId: string): Promise<PlatformSettings> {
    return this.prisma.platformSettings.upsert({
      where: { id: SETTINGS_ID },
      create: { id: SETTINGS_ID, ...changes, updatedByUserId: adminId },
      update: { ...changes, updatedByUserId: adminId },
    });
  }

  /** Days a creator's new earnings wait before they can be withdrawn, by risk level. */
  async riskDelayDays(level: RiskLevelKey): Promise<number> {
    const settings = await this.get();
    return {
      LOW: settings.riskDelayLowDays,
      MEDIUM: settings.riskDelayMediumDays,
      HIGH: settings.riskDelayHighDays,
    }[level];
  }

  async listFeeOverrides(): Promise<FeeOverrideView[]> {
    const overrides = await this.prisma.organizationFeeOverride.findMany({
      orderBy: { updatedAt: 'desc' },
    });
    const organizations = await this.prisma.organization.findMany({
      where: { id: { in: overrides.map((override) => override.organizationId) } },
      select: { id: true, name: true },
    });
    const names = new Map(organizations.map((org) => [org.id, org.name]));
    return overrides.map((override) => ({
      ...override,
      organizationName: names.get(override.organizationId) ?? 'Organization',
    }));
  }

  async setFeeOverride(
    organizationId: string,
    cashFeeBps: number,
    reason: string,
    adminId: string,
  ): Promise<OrganizationFeeOverride> {
    const organization = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: { id: true },
    });
    if (!organization) {
      throw new NotFoundException('Organization not found.');
    }
    return this.prisma.organizationFeeOverride.upsert({
      where: { organizationId },
      create: { organizationId, cashFeeBps, reason, setByUserId: adminId },
      update: { cashFeeBps, reason, setByUserId: adminId },
    });
  }

  async clearFeeOverride(organizationId: string): Promise<void> {
    await this.prisma.organizationFeeOverride.deleteMany({ where: { organizationId } });
  }

  /** The Cash campaign fee this company pays: its agreed fee, or the platform default. */
  async cashFeeBpsFor(organizationId: string): Promise<number> {
    const [override, settings] = await Promise.all([
      this.prisma.organizationFeeOverride.findUnique({ where: { organizationId } }),
      this.get(),
    ]);
    return override?.cashFeeBps ?? settings.cashFeeBps;
  }
}
