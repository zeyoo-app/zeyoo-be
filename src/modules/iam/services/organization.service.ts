import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Organization } from '@prisma/client';
import { randomBytes } from 'node:crypto';
import { PrismaService } from '@platform/database/prisma.service';
import { defaultTimezone, Geocoder } from '@platform/geo';

export interface StoreLocationInput {
  address: string;
  city: string;
  countryCode: string;
  lat?: number;
  lng?: number;
  timezone?: string;
}

/** Where a company's store is: what creators see and what "Nearest to me" measures. */
export interface StoreLocation {
  address: string;
  city: string;
  countryCode: string;
  lat: number;
  lng: number;
  timezone: string;
}

const SLUG_SUFFIX_BYTES = 4;

@Injectable()
export class OrganizationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly geocoder: Geocoder,
  ) {}

  // Creating an organization makes the creator its first OWNER, atomically.
  create(
    ownerUserId: string,
    input: { name: string; website?: string; industry?: string; logoUrl?: string },
  ): Promise<Organization> {
    return this.prisma.organization.create({
      data: {
        ...input,
        slug: this.slugify(input.name),
        memberships: { create: { userId: ownerUserId, role: 'OWNER' } },
      },
    });
  }

  listAll(): Promise<Organization[]> {
    return this.prisma.organization.findMany({ orderBy: { createdAt: 'desc' } });
  }

  listForUser(userId: string): Promise<Organization[]> {
    return this.prisma.organization.findMany({
      where: { memberships: { some: { userId } } },
      orderBy: { createdAt: 'asc' },
    });
  }

  async getForMember(organizationId: string, userId: string): Promise<Organization> {
    await this.assertMember(organizationId, userId);
    const organization = await this.prisma.organization.findUnique({
      where: { id: organizationId },
    });
    if (!organization) {
      throw new NotFoundException('Organization not found.');
    }
    return organization;
  }

  async update(
    organizationId: string,
    userId: string,
    input: { name?: string; website?: string; industry?: string; logoUrl?: string },
  ): Promise<Organization> {
    await this.assertMember(organizationId, userId);
    return this.prisma.organization.update({ where: { id: organizationId }, data: input });
  }

  /**
   * Saves the company's store address (one store per company). Coordinates sent by the
   * client win; otherwise the address is geocoded.
   */
  async updateStoreLocation(
    organizationId: string,
    userId: string,
    input: StoreLocationInput,
  ): Promise<Organization> {
    await this.assertMember(organizationId, userId);
    let lat = input.lat;
    let lng = input.lng;
    let placeId: string | null = null;
    let timezone = input.timezone ?? null;
    if (lat === undefined || lng === undefined) {
      if (!this.geocoder.enabled) {
        throw new BadRequestException('Pick the store on the map so we can place it.');
      }
      const place = await this.geocoder.geocode(input);
      if (!place) {
        throw new UnprocessableEntityException(
          'We could not find that address. Check it, or pick the store on the map.',
        );
      }
      ({ lat, lng, placeId } = place);
      timezone = timezone ?? place.timezone;
    }
    return this.prisma.organization.update({
      where: { id: organizationId },
      data: {
        storeAddress: input.address,
        storeCity: input.city,
        storeCountryCode: input.countryCode,
        storeLat: lat,
        storeLng: lng,
        storePlaceId: placeId,
        storeTimezone: timezone ?? defaultTimezone(input.countryCode),
      },
    });
  }

  /** The company's store, or null if it has not been set up. No access check. */
  async storeLocation(organizationId: string): Promise<StoreLocation | null> {
    const organization = await this.prisma.organization.findUnique({
      where: { id: organizationId },
    });
    return organization ? toStoreLocation(organization) : null;
  }

  /** Every user in the organization, for notifying a brand's whole team. */
  async memberUserIds(organizationId: string): Promise<string[]> {
    const memberships = await this.prisma.membership.findMany({
      where: { organizationId },
      select: { userId: true },
    });
    return memberships.map((membership) => membership.userId);
  }

  async isMember(organizationId: string, userId: string): Promise<boolean> {
    const membership = await this.prisma.membership.findUnique({
      where: { userId_organizationId: { userId, organizationId } },
      select: { id: true },
    });
    return membership !== null;
  }

  async assertMember(organizationId: string, userId: string): Promise<void> {
    if (!(await this.isMember(organizationId, userId))) {
      throw new ForbiddenException('You are not a member of this organization.');
    }
  }

  private slugify(name: string): string {
    const base = name
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
    const suffix = randomBytes(SLUG_SUFFIX_BYTES).toString('hex');
    return `${base || 'org'}-${suffix}`;
  }
}

export type StoreFields = Pick<
  Organization,
  'storeAddress' | 'storeCity' | 'storeCountryCode' | 'storeLat' | 'storeLng' | 'storeTimezone'
>;

export const STORE_FIELDS = {
  storeAddress: true,
  storeCity: true,
  storeCountryCode: true,
  storeLat: true,
  storeLng: true,
  storeTimezone: true,
} as const;

export function toStoreLocation(organization: StoreFields): StoreLocation | null {
  const { storeAddress, storeCity, storeCountryCode, storeLat, storeLng, storeTimezone } =
    organization;
  if (!storeAddress || !storeCity || !storeCountryCode || storeLat === null || storeLng === null) {
    return null;
  }
  return {
    address: storeAddress,
    city: storeCity,
    countryCode: storeCountryCode,
    lat: storeLat,
    lng: storeLng,
    timezone: storeTimezone ?? defaultTimezone(storeCountryCode),
  };
}
