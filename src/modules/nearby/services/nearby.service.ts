import {
  ConflictException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { CampaignPlace, CreatorLocation, Prisma } from '@prisma/client';
import { PrismaService } from '@platform/database/prisma.service';
import { TooManyRequestsException } from '@platform/http/too-many-requests.exception';
import { AppPaths } from '@platform/links';
import { CampaignService, type CampaignWithBrand } from '@modules/campaigns/campaigns.public';
import { LatLng } from '@platform/geo';
import { OrganizationService } from '@modules/iam/iam.public';
import { NotificationService } from '@modules/notifications/notifications.public';
import { CITIES, City, findCity } from '../domain/cities';
import { DEFAULT_NEARBY_RANGE_KM, NEARBY_RANGES_KM, approximateKm } from '../domain/distance';
import { cellHalfDiagonalMeters, decodeGeohash, encodeGeohash } from '../domain/geohash';
import {
  JoinCheckDto,
  NearbyQueryDto,
  ReplacePlacesDto,
  SetLocationDto,
  UpdateLocationSettingsDto,
} from '../dto/nearby.dto';
import { AreaSearchService } from './area-search.service';
import { NearbyException } from './nearby.exception';

/** Failed Local-only checks a creator may have in any 24 hours. */
export const MAX_FAILED_CHECKS_PER_DAY = 5;
/** How long a passed Local-only check lets the creator join. */
export const JOIN_CHECK_VALID_MS = 15 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const NEARBY_FEED_LIMIT = 100;
/** Widest any place's radius can be; bounds the indexed search for "in area". */
const MAX_PLACE_RADIUS_M = 50_000;

/** Where distances are measured from, and how far off it the creator may really be. */
interface Origin extends LatLng {
  slackMeters: number;
}

/** The creator's saved location as they see it: never the geohash itself. */
export interface MyLocationView {
  saved: boolean;
  source: 'DEVICE' | 'CITY' | null;
  /** The home city or district they chose. */
  city: City | null;
  rangeKm: number;
  alertsEnabled: boolean;
  updatedAt: Date | null;
}

/** A campaign in the Nearby tab. */
export type NearbyCampaign = CampaignWithBrand & {
  /** Rounded distance to its nearest place, for "about N km". */
  approxDistanceKm: number;
  /** For Local-only campaigns: whether the creator is inside one of its places. */
  inArea: boolean | null;
  /** Perks still available to join; null for Cash campaigns. */
  spotsLeft: number | null;
};

export interface NearbyFeed {
  rangeKm: number;
  source: 'DEVICE' | 'CITY';
  city: City | null;
  campaigns: NearbyCampaign[];
}

export type PlaceView = Pick<
  CampaignPlace,
  'id' | 'label' | 'address' | 'lat' | 'lng' | 'radiusMeters' | 'googlePlaceId'
>;

export interface CampaignPlacesView {
  localOnly: boolean;
  places: PlaceView[];
  /** Local-only campaigns: whether the creator's saved location is inside a place. */
  inArea: boolean | null;
}

export interface JoinCheckResult {
  passed: boolean;
  reason: 'IN_AREA' | 'OUT_OF_AREA' | 'MOCKED' | 'NOT_LOCAL_ONLY';
  /** Failed checks left in the current 24 hours. */
  attemptsLeft: number;
  /** Until when a passed check lets the creator join. */
  validUntil: Date | null;
}

const PLACE_SELECT = {
  id: true,
  label: true,
  address: true,
  lat: true,
  lng: true,
  radiusMeters: true,
  googlePlaceId: true,
} as const;

/**
 * Every point a campaign can be found at: its places, and for a Perk campaign with no
 * places, its company's store. Store points carry no radius, so they never make a
 * creator "in area" for a Local-only campaign.
 */
const CAMPAIGN_POINTS = Prisma.sql`
  SELECT p."campaignId" AS "campaignId", p.point AS point, p."radiusMeters" AS "radiusMeters"
  FROM campaign_places p
  UNION ALL
  SELECT c.id, ST_SetSRID(ST_MakePoint(o."storeLng", o."storeLat"), 4326)::geography, NULL
  FROM campaigns c
  JOIN iam_organizations o ON o.id = c."organizationId"
  WHERE c.kind = 'PERK'
    AND o."storeLat" IS NOT NULL AND o."storeLng" IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM campaign_places p2 WHERE p2."campaignId" = c.id)`;

interface FeedRow {
  id: string;
  distanceMeters: number;
  inArea: boolean;
}

interface AlertRow {
  userId: string;
  count: number;
  latestCampaignId: string;
  latestTitle: string;
  lastAlertAt: Date | null;
}

/**
 * Nearby campaigns: where campaigns happen, the coarse location creators share, the
 * Nearby feed, the Local-only join check and the daily "near you" alert.
 */
@Injectable()
export class NearbyService {
  private readonly logger = new Logger(NearbyService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly campaigns: CampaignService,
    private readonly organizations: OrganizationService,
    private readonly notifications: NotificationService,
    private readonly areas: AreaSearchService,
  ) {}

  listCities(): readonly City[] {
    return CITIES;
  }

  // ------------------------------------------------------------ my location

  async getMyLocation(userId: string): Promise<MyLocationView> {
    const location = await this.prisma.creatorLocation.findUnique({ where: { userId } });
    return toView(location);
  }

  /** Saves the creator's coarse location (consent given in the app). */
  async setMyLocation(userId: string, dto: SetLocationDto): Promise<MyLocationView> {
    let area: AreaColumns;
    if (dto.source === 'DEVICE') {
      if (dto.mocked) {
        throw new NearbyException(
          HttpStatus.UNPROCESSABLE_ENTITY,
          'MOCK_LOCATION',
          'This location comes from a mock location app. Turn it off and try again.',
        );
      }
      area = { ...NO_AREA, geohash5: dto.geohash as string };
    } else if (dto.placeId) {
      const place = await this.areas.resolve(dto.placeId, dto.session);
      area = {
        geohash5: encodeGeohash(place.lat, place.lng),
        cityId: null,
        lat: place.lat,
        lng: place.lng,
        googlePlaceId: place.placeId,
        areaNameEn: place.nameEn,
        areaNameAr: place.nameAr,
        countryCode: place.countryCode,
      };
    } else {
      const city = this.requireCity(dto.cityId as string);
      area = {
        ...NO_AREA,
        geohash5: encodeGeohash(city.lat, city.lng),
        cityId: city.id,
        lat: city.lat,
        lng: city.lng,
      };
    }
    const settings = {
      ...(dto.rangeKm !== undefined ? { rangeKm: dto.rangeKm } : {}),
      ...(dto.alertsEnabled !== undefined ? { alertsEnabled: dto.alertsEnabled } : {}),
    };
    const location = await this.prisma.creatorLocation.upsert({
      where: { userId },
      update: { ...area, source: dto.source, ...settings },
      create: { userId, ...area, source: dto.source, ...settings },
    });
    return toView(location);
  }

  async updateSettings(userId: string, dto: UpdateLocationSettingsDto): Promise<MyLocationView> {
    await this.requireLocation(userId);
    const location = await this.prisma.creatorLocation.update({
      where: { userId },
      data: {
        ...(dto.rangeKm !== undefined ? { rangeKm: dto.rangeKm } : {}),
        ...(dto.alertsEnabled !== undefined ? { alertsEnabled: dto.alertsEnabled } : {}),
      },
    });
    return toView(location);
  }

  /** "Forget my location": removes everything the server knows of where the creator is. */
  async forgetMyLocation(userId: string): Promise<void> {
    await this.deleteAllFor(userId);
  }

  /** Account deletion (and "forget my location"). */
  async deleteAllFor(userId: string): Promise<void> {
    await this.prisma.$transaction([
      this.prisma.creatorLocation.deleteMany({ where: { userId } }),
      this.prisma.nearbyJoinCheck.deleteMany({ where: { userId } }),
    ]);
  }

  // ------------------------------------------------------------ the feed

  /**
   * Live campaigns with a place within the creator's range, nearest first. Public ones
   * and invite-only ones the creator is invited to, as in Discover. Local-only
   * campaigns are listed for everyone, marked whether the creator is in their area.
   */
  async nearbyFor(userId: string, query: NearbyQueryDto): Promise<NearbyFeed> {
    const location = await this.requireLocation(userId);
    const rangeKm = query.rangeKm ?? location.rangeKm;
    const rows = await this.queryFeed(userId, originOf(location), rangeKm * 1000, query.kind);
    const campaigns = await this.campaigns.findManyWithBrand(rows.map((row) => row.id));
    const byId = new Map(campaigns.map((campaign) => [campaign.id, campaign]));
    const feed = rows.flatMap((row): NearbyCampaign[] => {
      const campaign = byId.get(row.id);
      if (!campaign) return [];
      return [
        {
          ...campaign,
          approxDistanceKm: approximateKm(row.distanceMeters),
          inArea: campaign.localOnly ? row.inArea : null,
          spotsLeft: campaign.perk ? campaign.perk.quantity - campaign.perk.reservedCount : null,
        },
      ];
    });
    return {
      rangeKm,
      source: location.source,
      city: cityOf(location),
      campaigns: feed,
    };
  }

  private queryFeed(
    userId: string,
    origin: Origin,
    rangeMeters: number,
    kind: 'ALL' | 'CASH' | 'PERK',
  ): Promise<FeedRow[]> {
    const slack = origin.slackMeters;
    // The indexed search is wide enough for both the range and the widest place radius;
    // HAVING then keeps only campaigns actually within the creator's range.
    const searchMeters = Math.max(rangeMeters, MAX_PLACE_RADIUS_M + slack);
    const kindFilter = kind === 'ALL' ? Prisma.empty : Prisma.sql`AND c.kind::text = ${kind}`;
    return this.prisma.$queryRaw<FeedRow[]>`
      WITH me AS (
        SELECT ST_SetSRID(ST_MakePoint(${origin.lng}, ${origin.lat}), 4326)::geography AS g
      ),
      pts AS (${CAMPAIGN_POINTS})
      SELECT c.id::text AS id,
        MIN(ST_Distance(pts.point, me.g))::float8 AS "distanceMeters",
        COALESCE(bool_or(
          pts."radiusMeters" IS NOT NULL
          AND ST_DWithin(pts.point, me.g, pts."radiusMeters" + ${slack})
        ), false) AS "inArea"
      FROM pts
      JOIN campaigns c ON c.id = pts."campaignId"
      CROSS JOIN me
      WHERE c.status = 'PUBLISHED'
        ${kindFilter}
        AND (
          c.visibility = 'PUBLIC'
          OR EXISTS (
            SELECT 1 FROM campaign_invitations i
            WHERE i."campaignId" = c.id AND i."creatorUserId" = ${userId}::uuid
              AND i.status = 'PENDING'
              AND (i."visibleFrom" IS NULL OR i."visibleFrom" <= now() AT TIME ZONE 'UTC')
          )
        )
        AND ST_DWithin(pts.point, me.g, ${searchMeters})
      GROUP BY c.id
      HAVING MIN(ST_Distance(pts.point, me.g)) <= ${rangeMeters}
      ORDER BY "distanceMeters" ASC, c.id
      LIMIT ${NEARBY_FEED_LIMIT}`;
  }

  // ------------------------------------------------------------ places

  /** A campaign's places, for anyone who can see the campaign. */
  async listPlaces(campaignId: string, userId: string): Promise<CampaignPlacesView> {
    // Throws unless the requester can see the campaign.
    const campaign = await this.campaigns.getById(campaignId, userId);
    const places = await this.prisma.campaignPlace.findMany({
      where: { campaignId },
      select: PLACE_SELECT,
      orderBy: { createdAt: 'asc' },
    });
    let inArea: boolean | null = null;
    if (campaign.localOnly) {
      const location = await this.prisma.creatorLocation.findUnique({ where: { userId } });
      inArea = location ? await this.isInArea(campaignId, originOf(location)) : null;
    }
    return { localOnly: campaign.localOnly, places, inArea };
  }

  /** The brand sets where the campaign happens (the "Where" step). */
  async replacePlaces(
    campaignId: string,
    userId: string,
    dto: ReplacePlacesDto,
  ): Promise<CampaignPlacesView> {
    const campaign = await this.campaigns.requireCampaign(campaignId);
    await this.organizations.assertMember(campaign.organizationId, userId);
    if (campaign.status === 'CLOSED') {
      throw new ConflictException('A closed campaign can no longer be edited.');
    }
    if (campaign.localOnly && campaign.status !== 'DRAFT' && dto.places.length === 0) {
      throw new ConflictException('A live Local-only campaign needs at least one place.');
    }
    await this.prisma.$transaction([
      this.prisma.campaignPlace.deleteMany({ where: { campaignId } }),
      this.prisma.campaignPlace.createMany({
        data: dto.places.map((place) => ({ ...place, campaignId })),
      }),
    ]);
    const places = await this.prisma.campaignPlace.findMany({
      where: { campaignId },
      select: PLACE_SELECT,
      orderBy: { createdAt: 'asc' },
    });
    return { localOnly: campaign.localOnly, places, inArea: null };
  }

  // ------------------------------------------------------------ joining Local-only

  /**
   * Checks a fresh location against a Local-only campaign's places. The location is
   * not stored; only the outcome, for the daily limit on failed checks.
   */
  async joinCheck(campaignId: string, userId: string, dto: JoinCheckDto): Promise<JoinCheckResult> {
    const campaign = await this.campaigns.getById(campaignId, userId);
    if (!campaign.localOnly) {
      return {
        passed: true,
        reason: 'NOT_LOCAL_ONLY',
        attemptsLeft: MAX_FAILED_CHECKS_PER_DAY,
        validUntil: null,
      };
    }
    const failures = await this.failedChecksToday(userId);
    if (failures >= MAX_FAILED_CHECKS_PER_DAY) {
      throw new TooManyRequestsException(
        'Too many failed location checks today. Try again tomorrow.',
      );
    }
    let reason: JoinCheckResult['reason'];
    if (dto.mocked) {
      reason = 'MOCKED';
    } else {
      const origin = await this.checkOrigin(userId, dto.geohash);
      reason = (await this.isInArea(campaignId, origin)) ? 'IN_AREA' : 'OUT_OF_AREA';
    }
    const passed = reason === 'IN_AREA';
    const check = await this.prisma.nearbyJoinCheck.create({
      data: { userId, campaignId, passed },
    });
    return {
      passed,
      reason,
      attemptsLeft: MAX_FAILED_CHECKS_PER_DAY - failures - (passed ? 0 : 1),
      validUntil: passed ? new Date(check.createdAt.getTime() + JOIN_CHECK_VALID_MS) : null,
    };
  }

  /**
   * For the modules creators join through (applications, perks): a Local-only campaign
   * needs a passed join check from the last few minutes.
   */
  async assertMayJoin(campaign: { id: string; localOnly: boolean }, userId: string): Promise<void> {
    if (!campaign.localOnly) {
      return;
    }
    const passed = await this.prisma.nearbyJoinCheck.findFirst({
      where: {
        userId,
        campaignId: campaign.id,
        passed: true,
        createdAt: { gte: new Date(Date.now() - JOIN_CHECK_VALID_MS) },
      },
      select: { id: true },
    });
    if (!passed) {
      throw new NearbyException(
        HttpStatus.FORBIDDEN,
        'LOCAL_CHECK_REQUIRED',
        'This campaign is only for creators in its area. Check your location to join.',
      );
    }
  }

  private failedChecksToday(userId: string): Promise<number> {
    return this.prisma.nearbyJoinCheck.count({
      where: { userId, passed: false, createdAt: { gte: new Date(Date.now() - DAY_MS) } },
    });
  }

  /** The device's fresh geohash, or on the web the creator's chosen home area. */
  private async checkOrigin(userId: string, geohash: string | undefined): Promise<Origin> {
    if (geohash) {
      return cellOrigin(geohash);
    }
    const location = await this.prisma.creatorLocation.findUnique({ where: { userId } });
    if (!location || location.source !== 'CITY') {
      throw new NearbyException(
        HttpStatus.BAD_REQUEST,
        'LOCATION_REQUIRED',
        'Share your location or choose your home city to join this campaign.',
      );
    }
    return originOf(location);
  }

  private async isInArea(campaignId: string, origin: Origin): Promise<boolean> {
    const rows = await this.prisma.$queryRaw<{ inArea: boolean }[]>`
      SELECT EXISTS (
        SELECT 1 FROM campaign_places p
        WHERE p."campaignId" = ${campaignId}::uuid
          AND ST_DWithin(
            p.point,
            ST_SetSRID(ST_MakePoint(${origin.lng}, ${origin.lat}), 4326)::geography,
            p."radiusMeters" + ${origin.slackMeters}
          )
      ) AS "inArea"`;
    return rows[0]?.inArea === true;
  }

  // ------------------------------------------------------------ alerts

  /**
   * The "new campaign near you" push: to creators who opted in, at most once a day,
   * grouping every public campaign published within their range since their last alert.
   */
  async sendAlerts(): Promise<number> {
    const rows = await this.prisma.$queryRaw<AlertRow[]>`
      WITH due AS (
        SELECT "userId", "rangeKm", "lastAlertAt",
          COALESCE(
            ST_SetSRID(ST_MakePoint(lng, lat), 4326),
            ST_PointFromGeoHash(geohash5)
          )::geography AS g
        FROM creator_locations
        WHERE "alertsEnabled"
          AND ("lastAlertAt" IS NULL
            OR "lastAlertAt" <= (now() AT TIME ZONE 'UTC') - interval '24 hours')
      ),
      pts AS (${CAMPAIGN_POINTS})
      SELECT d."userId"::text AS "userId",
        COUNT(DISTINCT c.id)::int AS count,
        (array_agg(c.id::text ORDER BY c."publishedAt" DESC))[1] AS "latestCampaignId",
        (array_agg(c.title ORDER BY c."publishedAt" DESC))[1] AS "latestTitle",
        d."lastAlertAt" AS "lastAlertAt"
      FROM due d
      JOIN pts ON ST_DWithin(pts.point, d.g, d."rangeKm" * 1000)
      JOIN campaigns c ON c.id = pts."campaignId"
      WHERE c.status = 'PUBLISHED'
        AND c.visibility = 'PUBLIC'
        AND c."publishedAt" > GREATEST(
          COALESCE(d."lastAlertAt", 'epoch'::timestamp),
          (now() AT TIME ZONE 'UTC') - interval '24 hours'
        )
      GROUP BY d."userId", d."lastAlertAt"`;
    let sent = 0;
    for (const row of rows) {
      // Claimed first, so a second process or a retry never sends the same day twice.
      const claimed = await this.prisma.creatorLocation.updateMany({
        where: { userId: row.userId, alertsEnabled: true, lastAlertAt: row.lastAlertAt },
        data: { lastAlertAt: new Date() },
      });
      if (claimed.count === 0) continue;
      await this.notifications.notify(alertFor(row));
      sent++;
    }
    if (sent > 0) {
      this.logger.log(`Sent ${sent} nearby campaign alert(s).`);
    }
    return sent;
  }

  // ------------------------------------------------------------ helpers

  private async requireLocation(userId: string): Promise<CreatorLocation> {
    const location = await this.prisma.creatorLocation.findUnique({ where: { userId } });
    if (!location) {
      throw new NearbyException(
        HttpStatus.CONFLICT,
        'LOCATION_REQUIRED',
        'Share your location or choose your home city to see nearby campaigns.',
      );
    }
    return location;
  }

  private requireCity(cityId: string): City {
    const city = findCity(cityId);
    if (!city) {
      throw new NotFoundException('City not found.');
    }
    return city;
  }
}

type AreaColumns = Pick<
  CreatorLocation,
  | 'geohash5'
  | 'cityId'
  | 'lat'
  | 'lng'
  | 'googlePlaceId'
  | 'areaNameEn'
  | 'areaNameAr'
  | 'countryCode'
>;

// Every column is written on each save, so nothing of the previous choice survives.
const NO_AREA = {
  cityId: null,
  lat: null,
  lng: null,
  googlePlaceId: null,
  areaNameEn: null,
  areaNameAr: null,
  countryCode: null,
};

function cellOrigin(geohash: string): Origin {
  const cell = decodeGeohash(geohash);
  return { lat: cell.lat, lng: cell.lng, slackMeters: cellHalfDiagonalMeters(cell) };
}

/**
 * The centre of the city or district they chose, or of their device's cell. Someone who
 * chose an area lives somewhere in it, not at its centre, so it gets the same slack.
 */
function originOf(location: CreatorLocation): Origin {
  const origin = cellOrigin(location.geohash5);
  return location.lat !== null && location.lng !== null
    ? { ...origin, lat: location.lat, lng: location.lng }
    : origin;
}

function cityOf(location: CreatorLocation): City | null {
  if (location.cityId) {
    return findCity(location.cityId) ?? null;
  }
  const { googlePlaceId, areaNameEn, areaNameAr, countryCode, lat, lng } = location;
  if (!googlePlaceId || !areaNameEn || !countryCode || lat === null || lng === null) {
    return null;
  }
  return {
    id: googlePlaceId,
    nameEn: areaNameEn,
    nameAr: areaNameAr ?? areaNameEn,
    countryCode,
    lat,
    lng,
  };
}

function toView(location: CreatorLocation | null): MyLocationView {
  if (!location) {
    return {
      saved: false,
      source: null,
      city: null,
      rangeKm: DEFAULT_NEARBY_RANGE_KM,
      alertsEnabled: false,
      updatedAt: null,
    };
  }
  return {
    saved: true,
    source: location.source,
    city: cityOf(location),
    rangeKm: (NEARBY_RANGES_KM as readonly number[]).includes(location.rangeKm)
      ? location.rangeKm
      : DEFAULT_NEARBY_RANGE_KM,
    alertsEnabled: location.alertsEnabled,
    updatedAt: location.updatedAt,
  };
}

function alertFor(row: AlertRow): {
  userId: string;
  type: string;
  title: string;
  body: string;
  link: string;
} {
  if (row.count === 1) {
    return {
      userId: row.userId,
      type: 'NEARBY_CAMPAIGNS',
      title: 'New campaign near you',
      body: `"${row.latestTitle}" is looking for creators near you.`,
      link: AppPaths.creatorCampaign(row.latestCampaignId),
    };
  }
  return {
    userId: row.userId,
    type: 'NEARBY_CAMPAIGNS',
    title: `${row.count} new campaigns near you`,
    body: `"${row.latestTitle}" and ${row.count - 1} more are looking for creators near you.`,
    link: AppPaths.creatorNearby,
  };
}
