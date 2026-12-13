import { BadRequestException, Injectable } from '@nestjs/common';
import { CreatorBrandMute, OutreachPreference } from '@prisma/client';
import { PrismaService } from '@platform/database/prisma.service';
import { UpdateOutreachPreferencesDto } from '../dto/outreach.dto';
import { isValidTimeZone, OUTREACH_RULES } from '../outreach/outreach-rules';
import { normalizeLocale, OutreachLocale } from '../outreach/outreach-templates';

export interface OutreachPreferenceView {
  receiveBrandOffers: boolean;
  timeZone: string | null;
  locale: OutreachLocale | null;
}

export interface MutedBrand {
  organizationId: string;
  name: string;
  logoUrl: string | null;
  mutedAt: Date;
}

/** Where and how a user hears outreach: their language and time zone, with defaults. */
export interface DeliveryProfile {
  locale: OutreachLocale;
  timeZone: string;
}

function toView(preference: OutreachPreference | null): OutreachPreferenceView {
  return {
    receiveBrandOffers: preference?.receiveBrandOffers ?? true,
    timeZone: preference?.timeZone ?? null,
    locale: preference?.locale ? normalizeLocale(preference.locale) : null,
  };
}

/**
 * A creator's outreach controls (spec §9): "Receive offers from brands" (on by
 * default), muted brands, and the time zone and language outreach is delivered in.
 * "Stop all brand offers" and "Mute this brand" take effect at once.
 */
@Injectable()
export class OutreachPreferenceService {
  constructor(private readonly prisma: PrismaService) {}

  async get(userId: string): Promise<OutreachPreferenceView> {
    return toView(await this.prisma.outreachPreference.findUnique({ where: { userId } }));
  }

  async update(userId: string, dto: UpdateOutreachPreferencesDto): Promise<OutreachPreferenceView> {
    if (dto.timeZone !== undefined && !isValidTimeZone(dto.timeZone)) {
      throw new BadRequestException('Unknown time zone.');
    }
    const preference = await this.prisma.outreachPreference.upsert({
      where: { userId },
      update: dto,
      create: { userId, ...dto },
    });
    return toView(preference);
  }

  async deliveryProfiles(userIds: string[]): Promise<Map<string, DeliveryProfile>> {
    const rows = await this.prisma.outreachPreference.findMany({
      where: { userId: { in: userIds } },
    });
    const byUser = new Map(rows.map((row) => [row.userId, row]));
    return new Map(
      userIds.map((userId) => {
        const row = byUser.get(userId);
        return [
          userId,
          {
            locale: normalizeLocale(row?.locale),
            timeZone: row?.timeZone ?? OUTREACH_RULES.defaultTimeZone,
          },
        ];
      }),
    );
  }

  async deliveryProfile(userId: string): Promise<DeliveryProfile> {
    return (await this.deliveryProfiles([userId])).get(userId) as DeliveryProfile;
  }

  /** Whether the organization may send this creator outreach right now. */
  async acceptsOutreachFrom(creatorUserId: string, organizationId: string): Promise<boolean> {
    const [preference, mute] = await Promise.all([
      this.prisma.outreachPreference.findUnique({ where: { userId: creatorUserId } }),
      this.prisma.creatorBrandMute.findUnique({
        where: { creatorUserId_organizationId: { creatorUserId, organizationId } },
      }),
    ]);
    return (preference?.receiveBrandOffers ?? true) && !mute;
  }

  async listMutes(creatorUserId: string): Promise<MutedBrand[]> {
    const mutes = await this.prisma.creatorBrandMute.findMany({
      where: { creatorUserId },
      orderBy: { createdAt: 'desc' },
    });
    const organizations = await this.prisma.organization.findMany({
      where: { id: { in: mutes.map((mute) => mute.organizationId) } },
      select: { id: true, name: true, logoUrl: true },
    });
    const byId = new Map(organizations.map((organization) => [organization.id, organization]));
    return mutes.map((mute) => ({
      organizationId: mute.organizationId,
      name: byId.get(mute.organizationId)?.name ?? '',
      logoUrl: byId.get(mute.organizationId)?.logoUrl ?? null,
      mutedAt: mute.createdAt,
    }));
  }

  async mute(creatorUserId: string, organizationId: string): Promise<CreatorBrandMute> {
    const organization = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: { id: true },
    });
    if (!organization) {
      throw new BadRequestException('Unknown brand.');
    }
    return this.prisma.creatorBrandMute.upsert({
      where: { creatorUserId_organizationId: { creatorUserId, organizationId } },
      update: {},
      create: { creatorUserId, organizationId },
    });
  }

  async unmute(creatorUserId: string, organizationId: string): Promise<void> {
    await this.prisma.creatorBrandMute.deleteMany({ where: { creatorUserId, organizationId } });
  }
}
