import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Campaign, CampaignPerk, Prisma } from '@prisma/client';
import { CurrencyPolicy } from '@platform/currency';
import { PrismaService } from '@platform/database/prisma.service';
import { distanceKm, type LatLng } from '@platform/geo';
import { EntitlementsService } from '@modules/entitlements/entitlements.public';
import {
  OrganizationService,
  STORE_FIELDS,
  toStoreLocation,
  type StoreLocation,
} from '@modules/iam/iam.public';
import {
  ClipTerms,
  clipTermsProblem,
  DEFAULT_MIN_VIEWS_PER_CLIP,
  isClipProgramme,
} from '../domain/clip-programme';
import { CLIP_TERMS, CreateCampaignDto, UpdateCampaignDto } from '../dto/campaign.dto';
import { visibleInvitation } from '../domain/head-start';
import { CategoryService } from './category.service';

/** What a brand may still change once creators can see and join the campaign. */
const LIVE_EDITABLE = new Set([
  'title',
  'description',
  'goals',
  'audience',
  'guidelines',
  'hashtags',
  'mentions',
  'referenceMaterials',
  'coverImageUrl',
  'categoryId',
  'endDate',
  'autoApproveClips',
]);

/** What a clip's caption must carry; clips already posted would stop earning if it changed. */
const CLIP_CAPTION_TERMS = new Set(['hashtags', 'mentions']);

/** What may change on a live Perk campaign's perk: only more of it can be offered. */
const LIVE_EDITABLE_PERK = new Set(['quantity']);

const CASH_TERMS = ['currencyCode', 'budgetAmount', 'rewardType', 'rewardAmount'] as const;

const NO_CLIP_TERMS = {
  minViewsPerClip: null,
  maxRewardPerClipAmount: null,
  requiredCaption: null,
  autoApproveClips: false,
  postingOpensAt: null,
  postingClosesAt: null,
} as const;

/** Statuses in which creators can see the campaign and its terms are fixed. */
const LIVE_STATUSES = new Set(['PUBLISHED', 'PAUSED']);

/** Perk campaigns have no money terms; they are stored in USD for display only. */
const PERK_CURRENCY = 'USD';

/** Runs after a campaign closes; `closedByUserId` is the brand member or staff who closed it. */
export type CampaignClosedListener = (campaign: Campaign, closedByUserId: string) => Promise<void>;

/** Runs after a campaign goes live (the Open API sends campaign.published). */
export type CampaignPublishedListener = (campaign: Campaign) => Promise<void>;

/** A campaign with its perk (null for Cash campaigns). */
export type CampaignWithPerk = Campaign & { perk: CampaignPerk | null };

/** A campaign as its brand's team sees it, with its submission counts. */
export type CampaignWithCounts = CampaignWithPerk & SubmissionCounts;

interface SubmissionCounts {
  submissionCount: number;
  /** Submissions waiting for the brand to approve, request changes or reject. */
  pendingSubmissionCount: number;
}

/**
 * A campaign with the brand that runs it, as creators see it: the brand's name and, for
 * Perk campaigns, the store where the perk is used.
 */
export type CampaignWithBrand = CampaignWithPerk & {
  organization: { name: string; logoUrl: string | null };
  store: StoreLocation | null;
};

/** A campaign in a creator's Discover feed. */
export type DiscoverCampaign = CampaignWithBrand & {
  /** Distance from the creator to the store; null for Cash campaigns or without a location. */
  distanceKm: number | null;
  /** Perks still available to join; null for Cash campaigns. */
  spotsLeft: number | null;
};

export interface DiscoverOptions {
  kind: 'ALL' | 'CASH' | 'PERK';
  sort: 'NEWEST' | 'NEAREST';
  location: LatLng | null;
}

const WITH_BRAND = {
  perk: true,
  organization: { select: { name: true, logoUrl: true, ...STORE_FIELDS } },
} as const;

type CampaignWithOrganization = Prisma.CampaignGetPayload<{ include: typeof WITH_BRAND }>;

function toBrandView(campaign: CampaignWithOrganization): CampaignWithBrand {
  const { organization, ...rest } = campaign;
  return {
    ...rest,
    organization: { name: organization.name, logoUrl: organization.logoUrl },
    store: campaign.kind === 'PERK' ? toStoreLocation(organization) : null,
  };
}

/** Thrown when a Perk campaign is published without an active Zeyoo Perks plan. */
export class PerksSubscriptionRequiredException extends HttpException {
  constructor() {
    super(
      {
        statusCode: HttpStatus.PAYMENT_REQUIRED,
        code: 'PERKS_SUBSCRIPTION_REQUIRED',
        message: 'Subscribe to Zeyoo Perks to publish Perk campaigns.',
      },
      HttpStatus.PAYMENT_REQUIRED,
    );
  }
}

@Injectable()
export class CampaignService {
  private readonly logger = new Logger(CampaignService.name);
  private readonly closedListeners: CampaignClosedListener[] = [];
  private readonly publishedListeners: CampaignPublishedListener[] = [];

  constructor(
    private readonly prisma: PrismaService,
    private readonly organizations: OrganizationService,
    private readonly categories: CategoryService,
    private readonly entitlements: EntitlementsService,
    private readonly currencies: CurrencyPolicy,
  ) {}

  async create(
    organizationId: string,
    actingUserId: string,
    dto: CreateCampaignDto,
  ): Promise<Campaign> {
    await this.organizations.assertMember(organizationId, actingUserId);
    await this.ensureCategoryExists(dto.categoryId);
    const { perk, startDate = new Date(), ...fields } = dto;
    this.assertSchedule(startDate, dto.endDate);
    const platforms = [...new Set(dto.platforms ?? (dto.platform ? [dto.platform] : []))];
    this.assertClipTerms(
      {
        contentType: dto.contentType,
        rewardType: dto.rewardType ?? null,
        platforms,
        budgetAmount: dto.budgetAmount ?? null,
        maxRewardPerCreatorAmount: dto.maxRewardPerCreatorAmount ?? null,
        maxRewardPerClipAmount: dto.maxRewardPerClipAmount ?? null,
        startDate,
        endDate: dto.endDate,
        postingOpensAt: dto.postingOpensAt ?? null,
        postingClosesAt: dto.postingClosesAt ?? null,
      },
      dto,
    );
    return this.prisma.campaign.create({
      data: {
        ...fields,
        startDate,
        // Cash campaigns are priced in a currency Zeyoo works in (USD at launch).
        currencyCode:
          dto.kind === 'PERK'
            ? (dto.currencyCode ?? PERK_CURRENCY)
            : this.currencies.resolve(dto.currencyCode),
        ...(dto.contentType === 'CLIPPING'
          ? { minViewsPerClip: dto.minViewsPerClip ?? DEFAULT_MIN_VIEWS_PER_CLIP }
          : {}),
        platform: platforms[0],
        platforms,
        organizationId,
        createdByUserId: actingUserId,
        ...(dto.kind === 'PERK' && perk ? { perk: { create: perk } } : {}),
      },
      include: { perk: true },
    });
  }

  async listForOrganization(
    organizationId: string,
    requesterId: string,
  ): Promise<CampaignWithCounts[]> {
    await this.organizations.assertMember(organizationId, requesterId);
    const campaigns = await this.prisma.campaign.findMany({
      where: { organizationId },
      include: { perk: true },
      orderBy: { createdAt: 'desc' },
    });
    return this.withSubmissionCounts(campaigns);
  }

  /** The brand's team also gets the campaign's submission counts; others get the campaign. */
  async getById(
    campaignId: string,
    requesterId: string,
  ): Promise<CampaignWithBrand | (CampaignWithBrand & SubmissionCounts)> {
    const found = await this.prisma.campaign.findUnique({
      where: { id: campaignId },
      include: WITH_BRAND,
    });
    if (!found) {
      throw new NotFoundException('Campaign not found.');
    }
    const campaign = toBrandView(found);
    const isMember = await this.organizations.isMember(campaign.organizationId, requesterId);
    if (isMember) {
      const [withCounts] = await this.withSubmissionCounts([campaign]);
      return withCounts;
    }
    if (
      this.isPubliclyVisible(campaign) ||
      (await this.isInvited(campaign, requesterId)) ||
      (await this.hasTakenPart(campaign.id, requesterId))
    ) {
      return campaign;
    }
    throw new ForbiddenException('You do not have access to this campaign.');
  }

  async update(
    campaignId: string,
    requesterId: string,
    dto: UpdateCampaignDto,
  ): Promise<CampaignWithPerk> {
    const campaign = await this.loadManageable(campaignId, requesterId);
    this.assertTermsMatchKind(campaign, dto);
    if (dto.currencyCode !== undefined && campaign.kind === 'CASH') {
      this.currencies.resolve(dto.currencyCode);
    }
    this.assertEditable(campaign, dto);
    const clipChange = this.clipTermsAfter(campaign, dto);
    await this.ensureCategoryExists(dto.categoryId);
    const endDate = dto.endDate ?? campaign.endDate;
    this.assertSchedule(dto.startDate ?? campaign.startDate, endDate);
    if (campaign.perk) {
      this.assertRedeemByAfterEnd(dto.perk?.redeemBy ?? campaign.perk.redeemBy, endDate);
      if (dto.perk?.quantity !== undefined && dto.perk.quantity < campaign.perk.reservedCount) {
        throw new ConflictException(
          `${campaign.perk.reservedCount} perks are already claimed; the quantity cannot go below that.`,
        );
      }
    }
    const { perk, ...fields } = dto;
    const platforms = dto.platforms ?? (dto.platform ? [dto.platform] : undefined);
    return this.prisma.campaign.update({
      where: { id: campaign.id },
      data: {
        ...fields,
        ...clipChange,
        ...(platforms ? { platform: platforms[0], platforms } : {}),
        ...(perk && campaign.perk ? { perk: { update: perk } } : {}),
      },
      include: { perk: true },
    });
  }

  /**
   * Takes a draft live. A Cash campaign needs its budget paid in; a Perk campaign needs
   * its store address and an active Zeyoo Perks plan (402 PERKS_SUBSCRIPTION_REQUIRED
   * otherwise: the client then offers Subscribe & Publish).
   */
  async publish(campaignId: string, requesterId: string): Promise<CampaignWithPerk> {
    const campaign = await this.loadManageable(campaignId, requesterId);
    this.assertDraft(campaign);
    await this.assertPlacesForLocalOnly(campaign);
    await this.assertSourcesReady(campaign);
    if (campaign.kind === 'CASH') {
      await this.assertFunded(campaign);
    } else {
      await this.assertPerkReady(campaign);
      const plan = await this.entitlements.forOrganization(campaign.organizationId);
      if (!plan.canPublishPerks) {
        throw new PerksSubscriptionRequiredException();
      }
    }
    const published = await this.prisma.campaign.update({
      where: { id: campaign.id },
      data: { status: 'PUBLISHED', publishedAt: new Date(), publishRequestedAt: null },
      include: { perk: true },
    });
    await this.tellPublished([published]);
    return published;
  }

  /**
   * Records that the company asked to publish a Perk draft while its subscription
   * payment settles. Checks everything publishing needs except the plan itself; the
   * campaign goes live in {@link publishPendingPerks} once the plan is active.
   */
  async requestPerkPublish(campaignId: string, requesterId: string): Promise<CampaignWithPerk> {
    const campaign = await this.loadManageable(campaignId, requesterId);
    this.assertDraft(campaign);
    if (campaign.kind !== 'PERK') {
      throw new ConflictException('Only a Perk campaign is published with a subscription.');
    }
    await this.assertPlacesForLocalOnly(campaign);
    await this.assertPerkReady(campaign);
    return this.prisma.campaign.update({
      where: { id: campaign.id },
      data: { publishRequestedAt: new Date() },
      include: { perk: true },
    });
  }

  /** Publishes the Perk drafts the company asked to publish, once its plan is active. */
  async publishPendingPerks(organizationId: string): Promise<number> {
    const now = new Date();
    const pending = { organizationId, kind: 'PERK', status: 'DRAFT' } as const;
    const requested = await this.prisma.campaign.findMany({
      where: { ...pending, publishRequestedAt: { not: null } },
      select: { id: true },
    });
    if (requested.length === 0) return 0;
    const ids = requested.map((campaign) => campaign.id);
    const { count } = await this.prisma.campaign.updateMany({
      where: { ...pending, id: { in: ids }, publishRequestedAt: { not: null } },
      data: { status: 'PUBLISHED', publishedAt: now, publishRequestedAt: null },
    });
    if (this.publishedListeners.length > 0) {
      const published = await this.prisma.campaign.findMany({
        where: { id: { in: ids }, status: 'PUBLISHED', publishedAt: now },
      });
      await this.tellPublished(published);
    }
    return count;
  }

  /** The Perks plan lapsed: live Perk campaigns leave Discover and take no new participants. */
  async pausePerkCampaigns(organizationId: string): Promise<number> {
    const { count } = await this.prisma.campaign.updateMany({
      where: { organizationId, kind: 'PERK', status: 'PUBLISHED' },
      data: { status: 'PAUSED' },
    });
    return count;
  }

  /** The Perks plan is active again: paused Perk campaigns go back live. */
  async resumePerkCampaigns(organizationId: string): Promise<number> {
    const { count } = await this.prisma.campaign.updateMany({
      where: { organizationId, kind: 'PERK', status: 'PAUSED' },
      data: { status: 'PUBLISHED' },
    });
    return count;
  }

  async close(campaignId: string, requesterId: string): Promise<Campaign> {
    const campaign = await this.loadManageable(campaignId, requesterId);
    return this.closePublished(campaign, requesterId);
  }

  /** Staff override: closes any published campaign regardless of organization. */
  async closeAsAdmin(campaignId: string, adminUserId: string): Promise<Campaign> {
    const campaign = await this.requireCampaign(campaignId);
    return this.closePublished(campaign, adminUserId);
  }

  /**
   * Lets another module act when a campaign closes (payments returns its unspent
   * budget). A registration hook rather than a dependency, because payments already
   * depends on campaigns.
   */
  onClosed(listener: CampaignClosedListener): void {
    this.closedListeners.push(listener);
  }

  /** Lets another module act when a campaign goes live (the Open API's webhooks). */
  onPublished(listener: CampaignPublishedListener): void {
    this.publishedListeners.push(listener);
  }

  // The campaign is live either way; a follow-up that fails is logged, not surfaced.
  private async tellPublished(campaigns: Campaign[]): Promise<void> {
    for (const campaign of campaigns) {
      for (const listener of this.publishedListeners) {
        try {
          await listener(campaign);
        } catch (error) {
          this.logger.error(`After publishing campaign ${campaign.id}: ${String(error)}`);
        }
      }
    }
  }

  private async closePublished(campaign: Campaign, closedByUserId: string): Promise<Campaign> {
    if (!LIVE_STATUSES.has(campaign.status)) {
      throw new ConflictException('Only a published campaign can be closed.');
    }
    const closed = await this.prisma.campaign.update({
      where: { id: campaign.id },
      data: { status: 'CLOSED', closedAt: new Date() },
    });
    // The campaign is closed either way; a follow-up that fails is logged, not surfaced.
    for (const listener of this.closedListeners) {
      try {
        await listener(closed, closedByUserId);
      } catch (error) {
        this.logger.error(`After closing campaign ${closed.id}: ${String(error)}`);
      }
    }
    return closed;
  }

  /**
   * Every live public campaign, plus the invite-only ones this creator has been invited
   * to, optionally only Cash or only Perks. "Nearest" lists Perk campaigns by distance
   * to their store first, then the rest (Cash campaigns are online) newest first.
   */
  async discoverFor(
    creatorUserId: string,
    options: DiscoverOptions = { kind: 'ALL', sort: 'NEWEST', location: null },
  ): Promise<DiscoverCampaign[]> {
    const campaigns = await this.prisma.campaign.findMany({
      include: WITH_BRAND,
      where: {
        status: 'PUBLISHED',
        ...(options.kind === 'ALL' ? {} : { kind: options.kind }),
        OR: [
          { visibility: 'PUBLIC' },
          { invitations: { some: { creatorUserId, status: 'PENDING', ...visibleInvitation() } } },
        ],
      },
      orderBy: { publishedAt: 'desc' },
    });
    const feed = campaigns.map((found): DiscoverCampaign => {
      const campaign = toBrandView(found);
      return {
        ...campaign,
        distanceKm:
          options.location && campaign.store
            ? Math.round(distanceKm(options.location, campaign.store) * 10) / 10
            : null,
        spotsLeft: campaign.perk ? campaign.perk.quantity - campaign.perk.reservedCount : null,
      };
    });
    if (options.sort !== 'NEAREST' || !options.location) {
      return feed;
    }
    const near = feed
      .filter((campaign) => campaign.distanceKm !== null)
      .sort((a, b) => (a.distanceKm as number) - (b.distanceKm as number));
    return [...near, ...feed.filter((campaign) => campaign.distanceKm === null)];
  }

  // For trusted inter-module callers (e.g. applications). Performs no access
  // control — the caller is responsible for authorizing the request.
  requireCampaign(campaignId: string): Promise<Campaign> {
    return this.loadOrThrow(campaignId);
  }

  /** A Perk campaign with its perk and store. For trusted inter-module callers (perks). */
  async requirePerkCampaign(
    campaignId: string,
  ): Promise<CampaignWithBrand & { perk: CampaignPerk }> {
    const found = await this.prisma.campaign.findUnique({
      where: { id: campaignId },
      include: WITH_BRAND,
    });
    if (!found) {
      throw new NotFoundException('Campaign not found.');
    }
    const campaign = toBrandView(found);
    if (campaign.kind !== 'PERK' || !campaign.perk) {
      throw new ConflictException('This is not a Perk campaign.');
    }
    return { ...campaign, perk: campaign.perk };
  }

  /**
   * Takes one of a Perk campaign's spots, inside the caller's transaction. False when
   * every spot is in use. The count only moves by a conditional update, so two creators
   * can never take the last spot.
   */
  async reserveSpot(tx: Prisma.TransactionClient, campaignId: string): Promise<boolean> {
    const { count } = await tx.campaignPerk.updateMany({
      where: { campaignId, reservedCount: { lt: tx.campaignPerk.fields.quantity } },
      data: { reservedCount: { increment: 1 } },
    });
    return count === 1;
  }

  /**
   * Raises or lowers a Cash campaign's budget inside the caller's transaction (payments'
   * budget reallocation). Refuses, rather than going below zero.
   */
  async adjustBudget(
    tx: Prisma.TransactionClient,
    campaignId: string,
    deltaMinor: number,
  ): Promise<void> {
    const changed = await tx.campaign.updateMany({
      where: {
        id: campaignId,
        kind: 'CASH',
        ...(deltaMinor < 0 ? { budgetAmount: { gte: -deltaMinor } } : {}),
      },
      data: { budgetAmount: { increment: deltaMinor } },
    });
    if (changed.count === 0) {
      throw new ConflictException('The campaign budget cannot go below zero.');
    }
  }

  /**
   * Sets the prize money of the campaign's challenge (null = no challenge), paid in with
   * the budget. Only before the campaign is paid for, so the amount due never moves under
   * a payment. For the gamification module, which owns the challenge itself.
   */
  async setPrizePool(
    tx: Prisma.TransactionClient,
    campaignId: string,
    prizePoolMinor: number | null,
  ): Promise<void> {
    const paid = await tx.campaignFunding.count({ where: { campaignId, status: 'SUCCEEDED' } });
    if (paid > 0) {
      throw new ConflictException('This campaign is already paid for; its challenge is fixed.');
    }
    const changed = await tx.campaign.updateMany({
      where: { id: campaignId, kind: 'CASH', status: 'DRAFT' },
      data: { prizePoolAmount: prizePoolMinor },
    });
    if (changed.count === 0) {
      throw new ConflictException(
        'A challenge can only change while its Cash campaign is a draft.',
      );
    }
  }

  /** Gives a spot back to a Perk campaign, inside the caller's transaction. */
  async releaseSpot(tx: Prisma.TransactionClient, campaignId: string): Promise<void> {
    await tx.campaignPerk.updateMany({
      where: { campaignId, reservedCount: { gt: 0 } },
      data: { reservedCount: { decrement: 1 } },
    });
  }

  /** Campaigns with their brand and store, as creators see them. No access check. */
  async findManyWithBrand(campaignIds: string[]): Promise<CampaignWithBrand[]> {
    if (campaignIds.length === 0) return [];
    const found = await this.prisma.campaign.findMany({
      where: { id: { in: campaignIds } },
      include: WITH_BRAND,
    });
    return found.map(toBrandView);
  }

  findManyByIds(campaignIds: string[]): Promise<Campaign[]> {
    return this.prisma.campaign.findMany({ where: { id: { in: campaignIds } } });
  }

  async hasLiveCampaigns(organizationIds: string[]): Promise<boolean> {
    if (organizationIds.length === 0) {
      return false;
    }
    const live = await this.prisma.campaign.count({
      where: { organizationId: { in: organizationIds }, status: 'PUBLISHED' },
    });
    return live > 0;
  }

  listPublished(): Promise<Campaign[]> {
    return this.prisma.campaign.findMany({ where: { status: 'PUBLISHED' } });
  }

  listAll(): Promise<Campaign[]> {
    return this.prisma.campaign.findMany({ orderBy: { createdAt: 'desc' } });
  }

  private async loadManageable(campaignId: string, requesterId: string): Promise<CampaignWithPerk> {
    const campaign = await this.loadOrThrow(campaignId);
    await this.organizations.assertMember(campaign.organizationId, requesterId);
    return campaign;
  }

  /** How many submissions each campaign has, and how many still wait for the brand's review. */
  private async withSubmissionCounts<T extends Campaign>(
    campaigns: T[],
  ): Promise<(T & SubmissionCounts)[]> {
    if (campaigns.length === 0) {
      return [];
    }
    const groups = await this.prisma.submission.groupBy({
      by: ['campaignId', 'status'],
      where: { campaignId: { in: campaigns.map((campaign) => campaign.id) } },
      _count: { _all: true },
    });
    return campaigns.map((campaign) => {
      const own = groups.filter((group) => group.campaignId === campaign.id);
      return {
        ...campaign,
        submissionCount: own.reduce((total, group) => total + group._count._all, 0),
        pendingSubmissionCount: own
          .filter((group) => group.status === 'PENDING')
          .reduce((total, group) => total + group._count._all, 0),
      };
    });
  }

  private async loadOrThrow(campaignId: string): Promise<CampaignWithPerk> {
    const campaign = await this.prisma.campaign.findUnique({
      where: { id: campaignId },
      include: { perk: true },
    });
    if (!campaign) {
      throw new NotFoundException('Campaign not found.');
    }
    return campaign;
  }

  private async ensureCategoryExists(categoryId: string | undefined): Promise<void> {
    if (categoryId) {
      await this.categories.assertExists(categoryId);
    }
  }

  /**
   * A draft can change freely. A live campaign keeps the terms creators applied on —
   * money, reward, platforms, visibility, start — but its wording, requirements and
   * materials can be corrected, and it can run longer (never shorter).
   */
  private assertEditable(campaign: CampaignWithPerk, dto: UpdateCampaignDto): void {
    if (campaign.status === 'DRAFT') {
      return;
    }
    if (!LIVE_STATUSES.has(campaign.status)) {
      throw new ConflictException('A closed campaign can no longer be edited.');
    }
    const locked = Object.keys(dto).filter(
      (key) =>
        dto[key as keyof UpdateCampaignDto] !== undefined &&
        key !== 'perk' &&
        (!LIVE_EDITABLE.has(key) || (isClipProgramme(campaign) && CLIP_CAPTION_TERMS.has(key))),
    );
    if (dto.perk) {
      for (const [key, value] of Object.entries(dto.perk)) {
        if (value !== undefined && !LIVE_EDITABLE_PERK.has(key)) locked.push(`perk.${key}`);
      }
      if (
        campaign.perk &&
        dto.perk.quantity !== undefined &&
        dto.perk.quantity < campaign.perk.quantity
      ) {
        throw new ConflictException('A live campaign can offer more perks, not fewer.');
      }
    }
    if (locked.length > 0) {
      throw new ConflictException(
        `A live campaign's terms cannot change (${locked.join(', ')}). Close it and create a new one instead.`,
      );
    }
    if (dto.endDate && dto.endDate < campaign.endDate) {
      throw new ConflictException('A live campaign can be extended, not shortened.');
    }
  }

  /** A Cash campaign keeps its money terms; a Perk campaign has none and stays UGC. */
  private assertTermsMatchKind(campaign: CampaignWithPerk, dto: UpdateCampaignDto): void {
    if (campaign.kind === 'CASH') {
      if (dto.perk) {
        throw new BadRequestException('Only Perk campaigns have a perk.');
      }
      return;
    }
    const cash = [...CASH_TERMS, 'maxRewardPerCreatorAmount' as const].filter(
      (field) => dto[field] !== undefined,
    );
    if (cash.length > 0) {
      throw new BadRequestException(
        `Perk campaigns have no budget or cash reward (${cash.join(', ')}).`,
      );
    }
    if (dto.contentType && dto.contentType !== 'UGC') {
      throw new BadRequestException('Perk campaigns are UGC only.');
    }
  }

  /** Clip terms belong to Clipping campaigns only, and must work together. */
  private assertClipTerms(terms: ClipTerms, dto: Partial<UpdateCampaignDto>): void {
    if (terms.contentType !== 'CLIPPING') {
      const given = CLIP_TERMS.filter((field) => dto[field] != null && dto[field] !== false);
      if (given.length > 0) {
        throw new BadRequestException(
          `Only Clipping campaigns have clip terms (${given.join(', ')}).`,
        );
      }
      return;
    }
    const problem = clipTermsProblem(terms);
    if (problem) throw new BadRequestException(problem);
  }

  /** Checks the clip terms an edit leads to; switching to or from Clipping sets or clears them. */
  private clipTermsAfter(
    campaign: Campaign,
    dto: UpdateCampaignDto,
  ): Partial<typeof NO_CLIP_TERMS> | { minViewsPerClip: number } {
    const given = Object.fromEntries(
      Object.entries(dto).filter(([field, value]) => field !== 'perk' && value !== undefined),
    );
    const platforms = dto.platforms ?? (dto.platform ? [dto.platform] : campaign.platforms);
    const after = { ...campaign, ...given, platforms } as Campaign;
    if (after.contentType !== 'CLIPPING') {
      this.assertClipTerms(after, dto);
      return campaign.contentType === 'CLIPPING' ? NO_CLIP_TERMS : {};
    }
    // A live campaign's terms are already fixed; one from before clip terms has none.
    if (campaign.status !== 'DRAFT') return {};
    this.assertClipTerms(after, dto);
    return { minViewsPerClip: after.minViewsPerClip ?? DEFAULT_MIN_VIEWS_PER_CLIP };
  }

  /** Clippers need something to cut from. */
  private async assertSourcesReady(campaign: Campaign): Promise<void> {
    if (campaign.contentType !== 'CLIPPING') return;
    const usable = await this.prisma.campaignSource.count({
      where: {
        campaignId: campaign.id,
        removedAt: null,
        OR: [
          { asset: { status: 'READY', blockedAt: null } },
          { assetId: null, externalUrl: { not: null } },
        ],
      },
    });
    if (usable === 0) {
      throw new ConflictException({
        statusCode: HttpStatus.CONFLICT,
        code: 'CLIP_SOURCES_REQUIRED',
        message: 'Add at least one source video before publishing a Clipping campaign.',
      });
    }
  }

  private assertRedeemByAfterEnd(redeemBy: Date, endDate: Date): void {
    const day = (date: Date): number =>
      Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
    if (day(redeemBy) < day(endDate)) {
      throw new BadRequestException(
        'The redeem-by date must be on or after the campaign end date.',
      );
    }
  }

  /** What a Perk campaign needs before creators can see it, besides the plan. */
  private async assertPerkReady(campaign: CampaignWithPerk): Promise<void> {
    if (!campaign.perk) {
      throw new ConflictException('Add the perk details before publishing.');
    }
    const store = await this.organizations.storeLocation(campaign.organizationId);
    if (!store) {
      throw new ConflictException(
        'Add your store address in Business Info first: creators use it to find you and redeem perks.',
      );
    }
  }

  /** A Local-only campaign with no place could never be joined. */
  private async assertPlacesForLocalOnly(campaign: Campaign): Promise<void> {
    if (!campaign.localOnly) return;
    const places = await this.prisma.campaignPlace.count({ where: { campaignId: campaign.id } });
    if (places === 0) {
      throw new ConflictException(
        'Add at least one place before publishing a Local-only campaign.',
      );
    }
  }

  private assertDraft(campaign: Campaign): void {
    if (campaign.status !== 'DRAFT') {
      throw new ConflictException('Only a draft campaign can be modified.');
    }
  }

  /** Creators may only join a campaign whose whole budget has been paid in. */
  private async assertFunded(campaign: Campaign): Promise<void> {
    const [funded, refunded] = await Promise.all([
      this.prisma.campaignFunding.aggregate({
        _sum: { amount: true, prizePoolAmount: true },
        where: { campaignId: campaign.id, status: 'SUCCEEDED' },
      }),
      this.prisma.campaignRefund.aggregate({
        _sum: { amount: true },
        where: { campaignId: campaign.id, status: { in: ['PENDING', 'SUCCEEDED'] } },
      }),
    ]);
    const paid = (funded._sum.amount ?? 0) - (refunded._sum.amount ?? 0);
    if (paid < (campaign.budgetAmount ?? 0)) {
      const message = 'Fund the campaign budget before publishing it.';
      // The code lets the apps open the payment step, which charges the full budget, so
      // it is only sent when nothing has been paid yet.
      throw new ConflictException(
        paid > 0
          ? message
          : { statusCode: HttpStatus.CONFLICT, code: 'CAMPAIGN_NOT_FUNDED', message },
      );
    }
    if ((funded._sum.prizePoolAmount ?? 0) < (campaign.prizePoolAmount ?? 0)) {
      throw new ConflictException(
        "The challenge's prize pool is not paid yet. Remove the challenge or pay for it before publishing.",
      );
    }
  }

  private assertSchedule(startDate: Date, endDate: Date): void {
    if (endDate <= startDate) {
      throw new BadRequestException('endDate must be after startDate.');
    }
  }

  private async isInvited(campaign: Campaign, creatorUserId: string): Promise<boolean> {
    if (campaign.status !== 'PUBLISHED') {
      return false;
    }
    const invitation = await this.prisma.campaignInvitation.findFirst({
      where: { campaignId: campaign.id, creatorUserId, status: 'PENDING', ...visibleInvitation() },
      select: { id: true },
    });
    return invitation !== null;
  }

  /**
   * A creator who applied to, joined or submitted for a campaign keeps seeing it after it
   * closes, and after accepting an invite-only campaign's invitation: their
   * application, submission and earnings all link back to it.
   */
  private async hasTakenPart(campaignId: string, creatorUserId: string): Promise<boolean> {
    const [application, submission, participation] = await Promise.all([
      this.prisma.application.findFirst({
        where: { campaignId, creatorUserId },
        select: { id: true },
      }),
      this.prisma.submission.findFirst({
        where: { campaignId, creatorUserId },
        select: { id: true },
      }),
      this.prisma.perkParticipation.findFirst({
        where: { campaignId, creatorUserId },
        select: { id: true },
      }),
    ]);
    return application !== null || submission !== null || participation !== null;
  }

  private isPubliclyVisible(campaign: Campaign): boolean {
    return campaign.status === 'PUBLISHED' && campaign.visibility === 'PUBLIC';
  }
}
