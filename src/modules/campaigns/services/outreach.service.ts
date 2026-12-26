import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  Campaign,
  CampaignCreatorTerms,
  CampaignInvitation,
  CampaignOffer,
  InvitationStatus,
  OfferParty,
  OutreachMessage,
  OutreachMessageKind,
  Prisma,
  User,
} from '@prisma/client';
import { Env } from '@platform/config/env.schema';
import { PrismaService } from '@platform/database/prisma.service';
import { AppPaths, appUrl } from '@platform/links';
import { Mailer } from '@platform/mail';
import { CreatorProfileService } from '@modules/creators/creators.public';
import { OrganizationService, UserService } from '@modules/iam/iam.public';
import { NotificationService } from '@modules/notifications/notifications.public';
import { RespondToOfferDto } from '../dto/outreach.dto';
import { BlockedContent, findBlockedContent } from '../outreach/contact-filter';
import {
  isQuietHours,
  nextFollowUpAt,
  OfferAction,
  offerActionBlocker,
  OUTREACH_RULES,
} from '../outreach/outreach-rules';
import {
  CREATOR_CONTROLS_FOOTER,
  formatDate,
  formatPlatforms,
  formatReward,
  formatTerms,
  OfferTerms,
  OUTREACH_TITLES,
  OutreachLocale,
  OutreachTemplateKey,
  renderBoth,
  renderTemplate,
  TemplateFields,
} from '../outreach/outreach-templates';
import { HEAD_START_LEVELS, headStartEnds, visibleInvitation } from '../domain/head-start';
import { CampaignService } from './campaign.service';
import { DeliveryProfile, OutreachPreferenceService } from './outreach-preference.service';

type CampaignWithBrand = Campaign & {
  organization: { id: string; name: string; logoUrl: string | null };
  perk: { title: string } | null;
};

type InvitationRecord = CampaignInvitation & {
  campaign: CampaignWithBrand;
  offers: CampaignOffer[];
  messages: OutreachMessage[];
};

export interface OfferView {
  id: string;
  round: number;
  proposedBy: OfferParty;
  rewardAmount: number | null;
  postCount: number;
  currencyCode: string;
  status: CampaignOffer['status'];
  expiresAt: Date;
  respondedAt: Date | null;
  createdAt: Date;
}

export interface OutreachMessageView {
  id: string;
  kind: OutreachMessageKind;
  senderParty: OfferParty | null;
  /** In the viewer's language. */
  body: string;
  bodyEn: string;
  bodyAr: string;
  brandNote: string | null;
  offerId: string | null;
  createdAt: Date;
}

export interface OutreachThread {
  invitationId: string;
  status: InvitationStatus;
  createdAt: Date;
  campaign: {
    id: string;
    title: string;
    kind: Campaign['kind'];
    status: Campaign['status'];
    platforms: Campaign['platforms'];
    currencyCode: string;
    rewardType: Campaign['rewardType'];
    rewardAmount: number | null;
    startDate: Date;
    endDate: Date;
  };
  organization: { id: string; name: string; logoUrl: string | null };
  creator: { userId: string; displayName: string; username: string; avatarUrl: string | null };
  /** The offer waiting for an answer, if any. */
  currentOffer: OfferView | null;
  offers: OfferView[];
  agreedTerms: { rewardAmount: number | null; postCount: number; agreedAt: Date } | null;
  messages: OutreachMessageView[];
  followUpsSent: number;
  /** When the brand may send the next follow-up; null when none is allowed. */
  nextFollowUpAt: Date | null;
  /** What the viewer may do with the current offer. */
  allowedActions: OfferAction[];
}

export interface OutreachInviteResult {
  /** The invitation for a creator on Zeyoo; null for an email invite. */
  invitationId: string | null;
  /** Set when the address has no Zeyoo account and got the one email invite. */
  emailedTo: string | null;
  status: InvitationStatus | null;
}

export interface OutreachQuota {
  limit: number;
  used: number;
  remaining: number;
  /** When the oldest message in the 24-hour window drops out; null when none was sent. */
  nextSlotAt: Date | null;
}

export interface AgreedTerms {
  rewardAmount: number | null;
  postCount: number;
}

interface NewMessage {
  kind: OutreachMessageKind;
  template: OutreachTemplateKey;
  senderUserId: string | null;
  senderParty: OfferParty | null;
  offerId?: string;
  brandNote?: string | null;
}

const BLOCKED_MESSAGES: Record<BlockedContent, string> = {
  PHONE: 'phone numbers',
  EMAIL: 'email addresses',
  LINK: 'links outside Zeyoo',
};

const NEW_OUTREACH_KINDS: OutreachMessageKind[] = ['INVITATION', 'EMAIL_INVITE'];
// Messages that reach the creator from the brand; a follow-up must wait 72 h after the last.
const TO_CREATOR_KINDS: OutreachMessageKind[] = ['INVITATION', 'FOLLOW_UP', 'BRAND_COUNTER'];
const NOT_RECEIVING = "This creator isn't receiving offers from your brand right now.";
const THREAD_INCLUDE = {
  campaign: {
    include: {
      organization: { select: { id: true, name: true, logoUrl: true } },
      perk: { select: { title: true } },
    },
  },
  offers: { orderBy: { round: 'asc' } },
  messages: { orderBy: { createdAt: 'asc' } },
} satisfies Prisma.CampaignInvitationInclude;

/**
 * Templated outreach and negotiation (spec §9). Brands reach creators who receive
 * brand offers with approved templates, within a daily limit and follow-up rules. The
 * creator accepts, declines or counters once; the brand accepts, declines or counters;
 * 3 rounds at most, each offer open for 5 days. An accepted offer becomes that
 * creator's terms on the campaign. Every message and offer is stored.
 */
@Injectable()
export class OutreachService implements OnModuleInit {
  private readonly logger = new Logger(OutreachService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly organizations: OrganizationService,
    private readonly users: UserService,
    private readonly profiles: CreatorProfileService,
    private readonly notifications: NotificationService,
    private readonly preferences: OutreachPreferenceService,
    private readonly mailer: Mailer,
    private readonly config: ConfigService<Env, true>,
    private readonly campaigns: CampaignService,
  ) {}

  onModuleInit(): void {
    this.campaigns.onPublished((campaign) => this.tellAgreedCreators(campaign.id));
  }

  // --- Brand side ------------------------------------------------------------------

  async invite(
    campaignId: string,
    requesterId: string,
    target: { creatorUserId?: string; creatorEmail?: string; note?: string },
  ): Promise<OutreachInviteResult> {
    const campaign = await this.loadManageableCampaign(campaignId, requesterId);
    if (campaign.status === 'CLOSED') {
      throw new ConflictException('Cannot invite creators to a closed campaign.');
    }
    const note = this.checkedNote(target.note);
    const creator = target.creatorUserId
      ? await this.users.findById(target.creatorUserId)
      : await this.users.findByEmail(target.creatorEmail!);
    if (!creator) {
      if (target.creatorEmail) {
        return this.emailInvite(campaign, requesterId, target.creatorEmail, note);
      }
      throw new NotFoundException('Creator not found.');
    }
    if (creator.type !== 'CREATOR') {
      throw new BadRequestException('Only creator accounts can be invited.');
    }
    if (!(await this.preferences.acceptsOutreachFrom(creator.id, campaign.organizationId))) {
      throw new ConflictException(NOT_RECEIVING);
    }
    const existing = await this.prisma.campaignInvitation.findUnique({
      where: { campaignId_creatorUserId: { campaignId, creatorUserId: creator.id } },
      select: { id: true },
    });
    if (existing) {
      throw new ConflictException('This creator has already been invited.');
    }
    return this.sendInvitation(campaign, requesterId, creator, note);
  }

  async followUp(
    campaignId: string,
    invitationId: string,
    requesterId: string,
  ): Promise<OutreachThread> {
    await this.loadManageableCampaign(campaignId, requesterId);
    await this.expireForInvitation(invitationId);
    const invitation = await this.loadInvitation(invitationId, campaignId);
    const offer = currentOffer(invitation);
    if (invitation.status !== 'PENDING' || !offer || offer.proposedBy !== 'BRAND') {
      throw new ConflictException(
        'Follow-ups go out only while your offer is waiting for an answer.',
      );
    }
    if (
      !(await this.preferences.acceptsOutreachFrom(
        invitation.creatorUserId,
        invitation.campaign.organizationId,
      ))
    ) {
      throw new ConflictException(NOT_RECEIVING);
    }
    await this.prisma.$transaction(async (tx) => {
      await lock(tx, `outreach-follow-up:${invitationId}`);
      const messages = await tx.outreachMessage.findMany({
        where: { invitationId, kind: { in: TO_CREATOR_KINDS } },
        orderBy: { createdAt: 'desc' },
        select: { kind: true, createdAt: true },
      });
      const followUpsSent = messages.filter((message) => message.kind === 'FOLLOW_UP').length;
      const nextAt = messages[0]
        ? nextFollowUpAt(followUpsSent, messages[0].createdAt)
        : new Date(0);
      if (!nextAt) {
        throw new ConflictException(
          `You have sent the ${OUTREACH_RULES.maxFollowUps} follow-ups allowed for this creator.`,
        );
      }
      if (nextAt.getTime() > Date.now()) {
        throw new ConflictException(
          `Follow-ups must be at least 72 hours apart. The next one can go out after ${nextAt.toISOString()}.`,
        );
      }
      await this.recordAndDeliver(tx, invitation, offer, {
        kind: 'FOLLOW_UP',
        template: 'FOLLOW_UP',
        senderUserId: requesterId,
        senderParty: 'BRAND',
        offerId: offer.id,
      });
    });
    return this.threadFor(invitationId, 'BRAND');
  }

  async listForCampaign(campaignId: string, requesterId: string): Promise<OutreachThread[]> {
    await this.loadManageableCampaign(campaignId, requesterId);
    await this.expireDue({ campaignId });
    const invitations = await this.prisma.campaignInvitation.findMany({
      where: { campaignId },
      orderBy: { createdAt: 'desc' },
      include: THREAD_INCLUDE,
    });
    return this.toThreads(invitations, 'BRAND');
  }

  async getForBrand(
    campaignId: string,
    invitationId: string,
    requesterId: string,
  ): Promise<OutreachThread> {
    await this.loadManageableCampaign(campaignId, requesterId);
    await this.expireForInvitation(invitationId);
    await this.loadInvitation(invitationId, campaignId);
    return this.threadFor(invitationId, 'BRAND');
  }

  async respondAsBrand(
    campaignId: string,
    invitationId: string,
    offerId: string,
    requesterId: string,
    dto: RespondToOfferDto,
  ): Promise<OutreachThread> {
    await this.loadManageableCampaign(campaignId, requesterId);
    await this.loadInvitation(invitationId, campaignId);
    return this.respond(invitationId, offerId, requesterId, 'BRAND', dto);
  }

  async quota(organizationId: string, requesterId: string): Promise<OutreachQuota> {
    await this.organizations.assertMember(organizationId, requesterId);
    return this.quotaFor(this.prisma, organizationId);
  }

  // --- Creator side ----------------------------------------------------------------

  async listForCreator(creatorUserId: string): Promise<OutreachThread[]> {
    await this.expireDue({ creatorUserId });
    const invitations = await this.prisma.campaignInvitation.findMany({
      where: { creatorUserId, offers: { some: {} }, ...visibleInvitation() },
      orderBy: { createdAt: 'desc' },
      include: THREAD_INCLUDE,
    });
    return this.toThreads(invitations, 'CREATOR');
  }

  async getForCreator(invitationId: string, creatorUserId: string): Promise<OutreachThread> {
    await this.expireForInvitation(invitationId);
    const invitation = await this.prisma.campaignInvitation.findUnique({
      where: { id: invitationId },
    });
    if (!invitation || invitation.creatorUserId !== creatorUserId || isHeld(invitation)) {
      throw new NotFoundException('Invitation not found.');
    }
    return this.threadFor(invitationId, 'CREATOR');
  }

  async respondAsCreator(
    invitationId: string,
    offerId: string,
    creatorUserId: string,
    dto: RespondToOfferDto,
  ): Promise<OutreachThread> {
    const invitation = await this.prisma.campaignInvitation.findUnique({
      where: { id: invitationId },
    });
    if (!invitation || invitation.creatorUserId !== creatorUserId || isHeld(invitation)) {
      throw new NotFoundException('Invitation not found.');
    }
    return this.respond(invitationId, offerId, creatorUserId, 'CREATOR', dto);
  }

  // --- Staff -----------------------------------------------------------------------

  async getForStaff(invitationId: string): Promise<OutreachThread> {
    const invitation = await this.prisma.campaignInvitation.findUnique({
      where: { id: invitationId },
    });
    if (!invitation) {
      throw new NotFoundException('Invitation not found.');
    }
    return this.threadFor(invitationId, 'BRAND');
  }

  async listMessagesForStaff(filter: {
    organizationId?: string;
    campaignId?: string;
    creatorUserId?: string;
    kind?: OutreachMessageKind;
    page: number;
    pageSize: number;
  }): Promise<{
    items: (OutreachMessage & { campaignTitle: string; organizationName: string })[];
    total: number;
    page: number;
    pageSize: number;
  }> {
    const where: Prisma.OutreachMessageWhereInput = {
      organizationId: filter.organizationId,
      campaignId: filter.campaignId,
      creatorUserId: filter.creatorUserId,
      kind: filter.kind,
    };
    const [rows, total] = await Promise.all([
      this.prisma.outreachMessage.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (filter.page - 1) * filter.pageSize,
        take: filter.pageSize,
        include: {
          campaign: { select: { title: true, organization: { select: { name: true } } } },
        },
      }),
      this.prisma.outreachMessage.count({ where }),
    ]);
    return {
      items: rows.map(({ campaign, ...message }) => ({
        ...message,
        campaignTitle: campaign.title,
        organizationName: campaign.organization.name,
      })),
      total,
      page: filter.page,
      pageSize: filter.pageSize,
    };
  }

  // --- Publishing ------------------------------------------------------------------

  /** Tells creators who agreed terms while the campaign was a draft that they can join. */
  private async tellAgreedCreators(campaignId: string): Promise<void> {
    const terms = await this.prisma.campaignCreatorTerms.findMany({
      where: { campaignId },
      include: { offer: true },
    });
    if (terms.length === 0) return;
    const waiting = await this.prisma.campaignInvitation.findMany({
      where: {
        campaignId,
        status: 'PENDING',
        creatorUserId: { in: terms.map((row) => row.creatorUserId) },
      },
      include: THREAD_INCLUDE,
    });
    const profiles = await this.preferences.deliveryProfiles(waiting.map((i) => i.creatorUserId));
    const offers = new Map(terms.map((row) => [row.creatorUserId, row.offer]));
    for (const { campaign, creatorUserId } of waiting) {
      const profile = profiles.get(creatorUserId)!;
      const { locale } = profile;
      const fields = this.fieldsFor(
        campaign,
        null,
        offers.get(creatorUserId) ?? null,
        profile,
        null,
      );
      await this.notifications.notify(
        {
          userId: creatorUserId,
          type: 'OUTREACH_CAMPAIGN_LIVE',
          title: OUTREACH_TITLES.CAMPAIGN_LIVE[locale],
          body: renderTemplate('CAMPAIGN_LIVE', locale, fields),
          link: AppPaths.creatorCampaign(campaignId),
        },
        {
          push: !isQuietHours(new Date(), profile.timeZone),
          actionLabel: locale === 'ar' ? 'فتح الحملة' : undefined,
        },
      );
    }
  }

  // --- Earnings --------------------------------------------------------------------

  /** Each creator's agreed terms on a campaign; creators without any use the standard reward. */
  async agreedTermsByCreator(campaignId: string): Promise<Map<string, AgreedTerms>> {
    const rows = await this.prisma.campaignCreatorTerms.findMany({ where: { campaignId } });
    return new Map(rows.map((row) => [row.creatorUserId, toAgreed(row)]));
  }

  async agreedTermsFor(campaignId: string, creatorUserId: string): Promise<AgreedTerms | null> {
    const row = await this.prisma.campaignCreatorTerms.findUnique({
      where: { campaignId_creatorUserId: { campaignId, creatorUserId } },
    });
    return row ? toAgreed(row) : null;
  }

  // --- Expiry ----------------------------------------------------------------------

  /** Lapses offers left unanswered for 5 days. Idempotent; run on a schedule and on reads. */
  async expireDue(
    scope: { campaignId?: string; creatorUserId?: string; invitationId?: string } = {},
  ): Promise<number> {
    const now = new Date();
    const due = await this.prisma.campaignOffer.findMany({
      where: { status: 'PENDING', expiresAt: { lte: now }, ...scope },
      select: { id: true, invitationId: true },
      take: 200,
    });
    let expired = 0;
    for (const { id, invitationId } of due) {
      try {
        if (await this.expireOffer(id, invitationId, now)) expired += 1;
      } catch (error) {
        this.logger.warn(`Could not expire offer ${id}: ${String(error)}`);
      }
    }
    return expired;
  }

  private expireForInvitation(invitationId: string): Promise<number> {
    return this.expireDue({ invitationId });
  }

  private async expireOffer(offerId: string, invitationId: string, now: Date): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.campaignOffer.updateMany({
        where: { id: offerId, status: 'PENDING', expiresAt: { lte: now } },
        data: { status: 'EXPIRED', respondedAt: now },
      });
      if (updated.count === 0) return false;
      await tx.campaignInvitation.updateMany({
        where: { id: invitationId, status: 'PENDING' },
        data: { status: 'EXPIRED', respondedAt: now },
      });
      const invitation = await tx.campaignInvitation.findUniqueOrThrow({
        where: { id: invitationId },
        include: THREAD_INCLUDE,
      });
      const offer = invitation.offers.find((candidate) => candidate.id === offerId)!;
      await this.recordAndDeliver(tx, invitation, offer, {
        kind: 'OFFER_EXPIRED',
        template: 'OFFER_EXPIRED',
        senderUserId: null,
        senderParty: null,
        offerId,
      });
      return true;
    });
  }

  // --- Internals -------------------------------------------------------------------

  private async respond(
    invitationId: string,
    offerId: string,
    actorUserId: string,
    actor: OfferParty,
    dto: RespondToOfferDto,
  ): Promise<OutreachThread> {
    await this.expireForInvitation(invitationId);
    const invitation = await this.loadInvitation(invitationId);
    const offer = invitation.offers.find((candidate) => candidate.id === offerId);
    if (!offer) {
      throw new NotFoundException('Offer not found.');
    }
    if (!['PENDING'].includes(invitation.status)) {
      throw new ConflictException('This invitation is no longer open.');
    }
    const creatorCounters = invitation.offers.filter((o) => o.proposedBy === 'CREATOR').length;
    const blocker = offerActionBlocker(offer, actor, dto.action, creatorCounters, new Date());
    if (blocker) {
      throw new ConflictException(blocker);
    }
    const counterTerms =
      dto.action === 'COUNTER' ? this.checkedCounter(invitation.campaign, offer, dto) : null;
    const now = new Date();

    await this.prisma.$transaction(async (tx) => {
      const nextStatus =
        dto.action === 'ACCEPT' ? 'ACCEPTED' : dto.action === 'DECLINE' ? 'DECLINED' : 'COUNTERED';
      const claimed = await tx.campaignOffer.updateMany({
        where: { id: offer.id, status: 'PENDING', expiresAt: { gt: now } },
        data: { status: nextStatus, respondedAt: now, respondedByUserId: actorUserId },
      });
      if (claimed.count === 0) {
        throw new ConflictException('This offer has already been answered.');
      }
      if (dto.action === 'ACCEPT') {
        await tx.campaignCreatorTerms.create({
          data: {
            campaignId: invitation.campaignId,
            creatorUserId: invitation.creatorUserId,
            offerId: offer.id,
            rewardAmount: offer.rewardAmount,
            postCount: offer.postCount,
            currencyCode: offer.currencyCode,
          },
        });
        await this.recordAndDeliver(tx, invitation, offer, {
          kind: 'OFFER_ACCEPTED',
          template:
            invitation.campaign.status === 'DRAFT' ? 'OFFER_ACCEPTED_DRAFT' : 'OFFER_ACCEPTED',
          senderUserId: actorUserId,
          senderParty: actor,
          offerId: offer.id,
        });
        return;
      }
      if (dto.action === 'DECLINE') {
        await tx.campaignInvitation.update({
          where: { id: invitation.id },
          data: { status: actor === 'CREATOR' ? 'DECLINED' : 'REVOKED', respondedAt: now },
        });
        await this.recordAndDeliver(tx, invitation, offer, {
          kind: 'OFFER_DECLINED',
          template: 'OFFER_DECLINED',
          senderUserId: actorUserId,
          senderParty: actor,
          offerId: offer.id,
        });
        return;
      }
      const counter = await tx.campaignOffer.create({
        data: {
          invitationId: invitation.id,
          campaignId: invitation.campaignId,
          organizationId: invitation.campaign.organizationId,
          creatorUserId: invitation.creatorUserId,
          round: offer.round + 1,
          proposedBy: actor,
          proposedByUserId: actorUserId,
          rewardAmount: counterTerms!.rewardAmount,
          postCount: counterTerms!.postCount,
          currencyCode: offer.currencyCode,
          expiresAt: new Date(now.getTime() + OUTREACH_RULES.offerTtlMs),
        },
      });
      await this.recordAndDeliver(tx, invitation, counter, {
        kind: actor === 'CREATOR' ? 'COUNTER_OFFER' : 'BRAND_COUNTER',
        template: actor === 'CREATOR' ? 'COUNTER_OFFER' : 'BRAND_COUNTER',
        senderUserId: actorUserId,
        senderParty: actor,
        offerId: counter.id,
      });
    });
    return this.threadFor(invitationId, actor);
  }

  private checkedCounter(
    campaign: CampaignWithBrand,
    offer: CampaignOffer,
    dto: RespondToOfferDto,
  ): AgreedTerms {
    const isCash = campaign.kind === 'CASH' && campaign.rewardAmount !== null;
    if (!isCash && dto.rewardAmount !== undefined) {
      throw new BadRequestException('On a Perk campaign only the number of posts can change.');
    }
    const rewardAmount = isCash ? (dto.rewardAmount ?? offer.rewardAmount) : null;
    const postCount = dto.postCount ?? offer.postCount;
    if (rewardAmount === offer.rewardAmount && postCount === offer.postCount) {
      throw new BadRequestException('A counter-offer must change the rate or the number of posts.');
    }
    const allowAbove = this.config.get('OUTREACH_ALLOW_RATE_ABOVE_STANDARD', { infer: true });
    if (
      !allowAbove &&
      rewardAmount !== null &&
      campaign.rewardAmount !== null &&
      rewardAmount > campaign.rewardAmount
    ) {
      throw new BadRequestException(
        "The rate can't be higher than the campaign's standard reward.",
      );
    }
    return { rewardAmount, postCount };
  }

  private checkedNote(note: string | undefined): string | null {
    const trimmed = note?.trim() ?? '';
    if (!trimmed) return null;
    const blocked = findBlockedContent(trimmed);
    if (blocked.length > 0) {
      throw new BadRequestException(
        `The note can't include ${blocked.map((kind) => BLOCKED_MESSAGES[kind]).join(', ')}. Keep the conversation on Zeyoo.`,
      );
    }
    return trimmed;
  }

  private async sendInvitation(
    campaign: CampaignWithBrand,
    requesterId: string,
    creator: User,
    note: string | null,
  ): Promise<OutreachInviteResult> {
    const invitationId = await this.prisma.$transaction(async (tx) => {
      await this.assertUnderDailyLimit(tx, campaign.organizationId);
      const visibleFrom = await this.headStartFor(tx, campaign, creator.id);
      const invitation = await tx.campaignInvitation.create({
        data: {
          campaignId: campaign.id,
          creatorUserId: creator.id,
          invitedByUserId: requesterId,
          visibleFrom,
        },
      });
      const offer = await tx.campaignOffer.create({
        data: {
          invitationId: invitation.id,
          campaignId: campaign.id,
          organizationId: campaign.organizationId,
          creatorUserId: creator.id,
          round: 1,
          proposedBy: 'BRAND',
          proposedByUserId: requesterId,
          rewardAmount: campaign.kind === 'CASH' ? campaign.rewardAmount : null,
          postCount: 1,
          currencyCode: campaign.currencyCode,
          // The creator gets the full time to answer from when they can see it.
          expiresAt: new Date((visibleFrom?.getTime() ?? Date.now()) + OUTREACH_RULES.offerTtlMs),
        },
      });
      await this.recordAndDeliver(
        tx,
        { ...invitation, campaign, offers: [offer], messages: [] },
        offer,
        {
          kind: 'INVITATION',
          template: 'INVITATION',
          senderUserId: requesterId,
          senderParty: 'BRAND',
          offerId: offer.id,
          brandNote: note,
        },
      );
      return invitation.id;
    });
    return { invitationId, emailedTo: null, status: 'PENDING' };
  }

  /** Until when a creator waits because an Elite creator was invited here first. */
  private async headStartFor(
    tx: Prisma.TransactionClient,
    campaign: CampaignWithBrand,
    creatorUserId: string,
  ): Promise<Date | null> {
    if (campaign.visibility !== 'PRIVATE') return null;
    const invited = await tx.campaignInvitation.findMany({
      where: { campaignId: campaign.id },
      orderBy: { createdAt: 'asc' },
      select: { creatorUserId: true, createdAt: true },
    });
    const early = await tx.creatorStanding.findMany({
      where: {
        userId: { in: [creatorUserId, ...invited.map((row) => row.creatorUserId)] },
        level: { in: HEAD_START_LEVELS },
      },
      select: { userId: true },
    });
    const earlyIds = new Set(early.map((standing) => standing.userId));
    return headStartEnds({
      hasHeadStart: earlyIds.has(creatorUserId),
      firstHeadStartInviteAt:
        invited.find((row) => earlyIds.has(row.creatorUserId))?.createdAt ?? null,
      now: new Date(),
    });
  }

  /** Delivers invitations whose wait behind an Elite head start is over. */
  async releaseHeadStarts(now = new Date()): Promise<number> {
    const due = await this.prisma.campaignInvitation.findMany({
      where: { visibleFrom: { lte: now } },
      include: { messages: { where: { kind: 'INVITATION' }, take: 1 } },
    });
    let delivered = 0;
    for (const { id, creatorUserId, status, messages } of due) {
      const claimed = await this.prisma.campaignInvitation.updateMany({
        where: { id, visibleFrom: { not: null } },
        data: { visibleFrom: null },
      });
      const message = messages.at(0);
      if (claimed.count === 0 || status !== 'PENDING' || !message) continue;
      const profile = await this.preferences.deliveryProfile(creatorUserId);
      const quiet = isQuietHours(now, profile.timeZone);
      await this.notifications.notify(
        {
          userId: creatorUserId,
          type: 'OUTREACH_INVITATION',
          title: OUTREACH_TITLES.INVITATION[profile.locale],
          body: profile.locale === 'ar' ? message.bodyAr : message.bodyEn,
          link: AppPaths.creatorOutreach(id),
        },
        {
          push: !quiet,
          emailFooter: CREATOR_CONTROLS_FOOTER[profile.locale],
          actionLabel: profile.locale === 'ar' ? 'عرض الرسالة' : undefined,
        },
      );
      await this.prisma.outreachMessage.update({
        where: { id: message.id },
        data: { pushSent: !quiet, pushHeldReason: quiet ? 'QUIET_HOURS' : null },
      });
      delivered += 1;
    }
    return delivered;
  }

  private async emailInvite(
    campaign: CampaignWithBrand,
    requesterId: string,
    email: string,
    note: string | null,
  ): Promise<OutreachInviteResult> {
    const recipientEmail = email.trim().toLowerCase();
    const fields = this.fieldsFor(
      campaign,
      null,
      null,
      { locale: 'en', timeZone: OUTREACH_RULES.defaultTimeZone },
      note,
    );
    const fieldsAr = this.fieldsFor(
      campaign,
      null,
      null,
      { locale: 'ar', timeZone: OUTREACH_RULES.defaultTimeZone },
      note,
    );
    const body = renderBoth('EMAIL_INVITE', { en: fields, ar: fieldsAr });
    await this.prisma.$transaction(async (tx) => {
      await lock(tx, `outreach-email:${campaign.id}:${recipientEmail}`);
      const already = await tx.outreachMessage.findFirst({
        where: { campaignId: campaign.id, recipientEmail, kind: 'EMAIL_INVITE' },
        select: { id: true },
      });
      if (already) {
        throw new ConflictException(
          'This address was already emailed an invite. People not on Zeyoo get one email and no follow-ups.',
        );
      }
      await this.assertUnderDailyLimit(tx, campaign.organizationId);
      await tx.outreachMessage.create({
        data: {
          campaignId: campaign.id,
          organizationId: campaign.organizationId,
          recipientEmail,
          senderUserId: requesterId,
          senderParty: 'BRAND',
          kind: 'EMAIL_INVITE',
          template: 'EMAIL_INVITE',
          fields: { en: fields, ar: fieldsAr },
          brandNote: note,
          bodyEn: body.en,
          bodyAr: body.ar,
        },
      });
    });
    try {
      // The recipient's language is unknown, so the email carries both.
      await this.mailer.sendNotification(
        recipientEmail,
        `${OUTREACH_TITLES.EMAIL_INVITE.en} · ${OUTREACH_TITLES.EMAIL_INVITE.ar}`,
        `${body.en}\n\n${body.ar}`,
        {
          label: 'Join Zeyoo · انضم إلى Zeyoo',
          url: appUrl(this.config.get('APP_WEB_URL', { infer: true }), AppPaths.signIn),
        },
      );
    } catch (error) {
      this.logger.warn(`Could not email an invite for campaign ${campaign.id}: ${String(error)}`);
    }
    return { invitationId: null, emailedTo: recipientEmail, status: null };
  }

  /** 50 new outreach messages per organization in any 24 hours; serialized per organization. */
  private async assertUnderDailyLimit(
    tx: Prisma.TransactionClient,
    organizationId: string,
  ): Promise<void> {
    await lock(tx, `outreach-daily:${organizationId}`);
    const quota = await this.quotaFor(tx, organizationId);
    if (quota.remaining <= 0) {
      throw new HttpException(
        `Your brand has reached today's limit of ${OUTREACH_RULES.dailyNewOutreachLimit} new outreach messages. Try again after ${quota.nextSlotAt?.toISOString()}.`,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  private async quotaFor(
    client: Prisma.TransactionClient | PrismaService,
    organizationId: string,
  ): Promise<OutreachQuota> {
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const where = { organizationId, kind: { in: NEW_OUTREACH_KINDS }, createdAt: { gt: since } };
    const [used, oldest] = await Promise.all([
      client.outreachMessage.count({ where }),
      client.outreachMessage.findFirst({
        where,
        orderBy: { createdAt: 'asc' },
        select: { createdAt: true },
      }),
    ]);
    const limit = OUTREACH_RULES.dailyNewOutreachLimit;
    return {
      limit,
      used,
      remaining: Math.max(0, limit - used),
      nextSlotAt: oldest ? new Date(oldest.createdAt.getTime() + 24 * 60 * 60 * 1000) : null,
    };
  }

  /**
   * Stores the message in both languages and delivers it: to the creator for brand
   * messages (push held during their quiet hours), to the brand team for creator
   * messages, and to both for outcomes (accepted, declined, expired).
   */
  private async recordAndDeliver(
    tx: Prisma.TransactionClient,
    invitation: InvitationRecord,
    offer: CampaignOffer,
    message: NewMessage,
  ): Promise<void> {
    const { campaign } = invitation;
    const creatorUserId = invitation.creatorUserId;
    const toCreator = message.senderParty !== 'CREATOR';
    const toBrand =
      message.senderParty !== 'BRAND' ||
      ['OFFER_ACCEPTED', 'OFFER_DECLINED'].includes(message.kind);
    const brandMemberIds = toBrand
      ? await this.organizations.memberUserIds(campaign.organizationId)
      : [];
    const profiles = await this.preferences.deliveryProfiles([creatorUserId, ...brandMemberIds]);
    const creatorProfile = profiles.get(creatorUserId)!;
    const [summary] = (await this.profiles.summariesByUserIds([creatorUserId])).values();
    const creatorName = summary?.displayName ?? null;

    const fieldsByLocale = (locale: OutreachLocale, timeZone: string): TemplateFields =>
      this.fieldsFor(campaign, creatorName, offer, { locale, timeZone }, message.brandNote ?? null);
    const stored = {
      en: fieldsByLocale('en', creatorProfile.timeZone),
      ar: fieldsByLocale('ar', creatorProfile.timeZone),
    };
    const body = renderBoth(message.template, stored);
    const quiet = toCreator && isQuietHours(new Date(), creatorProfile.timeZone);
    // Behind an Elite head start: releaseHeadStarts tells the creator when it is over.
    const held = toCreator && isHeld(invitation);
    const isOutcome = !['INVITATION', 'FOLLOW_UP', 'BRAND_COUNTER', 'COUNTER_OFFER'].includes(
      message.kind,
    );

    await tx.outreachMessage.create({
      data: {
        campaignId: campaign.id,
        invitationId: invitation.id,
        organizationId: campaign.organizationId,
        creatorUserId,
        senderUserId: message.senderUserId,
        senderParty: message.senderParty,
        kind: message.kind,
        template: message.template,
        fields: stored,
        brandNote: message.brandNote ?? null,
        bodyEn: body.en,
        bodyAr: body.ar,
        offerId: message.offerId ?? null,
        pushSent: toCreator && !quiet && !held,
        pushHeldReason: held ? 'HEAD_START' : quiet ? 'QUIET_HOURS' : null,
      },
    });

    // Notifications go out after the write; a failed one is logged, never fatal.
    const type = `OUTREACH_${message.kind}`;
    const deliveries: Promise<void>[] = [];
    if (toCreator && !held) {
      const locale = creatorProfile.locale;
      deliveries.push(
        this.notifications.notify(
          {
            userId: creatorUserId,
            type,
            title: OUTREACH_TITLES[message.template][locale],
            body: body[locale],
            link: AppPaths.creatorOutreach(invitation.id),
          },
          {
            // Quiet hours hold outreach pushes only; outcomes the creator caused don't push either.
            push: !quiet && !(isOutcome && message.senderParty === 'CREATOR'),
            emailFooter: isOutcome ? undefined : CREATOR_CONTROLS_FOOTER[locale],
            actionLabel: locale === 'ar' ? 'عرض الرسالة' : undefined,
          },
        ),
      );
    }
    for (const userId of brandMemberIds) {
      if (userId === message.senderUserId) continue;
      const profile = profiles.get(userId)!;
      const fields = fieldsByLocale(profile.locale, profile.timeZone);
      deliveries.push(
        this.notifications.notify(
          {
            userId,
            type,
            title: OUTREACH_TITLES[message.template][profile.locale],
            body: renderBoth(message.template, { en: fields, ar: fields })[profile.locale],
            link: AppPaths.brandOutreach(campaign.id, invitation.id),
          },
          { actionLabel: profile.locale === 'ar' ? 'عرض العرض' : undefined },
        ),
      );
    }
    // Delivery waits for the transaction to commit, so nobody hears of a message that rolled back.
    setImmediate(() => void Promise.all(deliveries.map((d) => d.catch(() => undefined))));
  }

  private fieldsFor(
    campaign: CampaignWithBrand,
    creatorName: string | null,
    offer: CampaignOffer | null,
    profile: DeliveryProfile,
    note: string | null,
  ): TemplateFields {
    const { locale, timeZone } = profile;
    const standard: OfferTerms = {
      rewardType: campaign.rewardType,
      rewardAmount: campaign.kind === 'CASH' ? campaign.rewardAmount : null,
      postCount: 1,
      currencyCode: campaign.currencyCode,
      perkTitle: campaign.perk?.title ?? null,
    };
    const offered: OfferTerms = offer
      ? { ...standard, rewardAmount: offer.rewardAmount, postCount: offer.postCount }
      : standard;
    return {
      creator_name: creatorName ?? (locale === 'ar' ? 'صانع المحتوى' : 'there'),
      brand_name: campaign.organization.name,
      campaign_title: campaign.title,
      platforms: formatPlatforms(
        campaign.platforms.length ? campaign.platforms : [campaign.platform],
        locale,
      ),
      start_date: formatDate(campaign.startDate, locale, timeZone),
      end_date: formatDate(campaign.endDate, locale, timeZone),
      reward: formatReward(offered, locale),
      brand_note: note ?? '',
      expiry_date: offer ? formatDate(offer.expiresAt, locale, timeZone) : '',
      proposed_terms: formatTerms(offered, locale),
      final_terms: formatTerms(offered, locale),
    };
  }

  private async loadManageableCampaign(
    campaignId: string,
    requesterId: string,
  ): Promise<CampaignWithBrand> {
    const campaign = await this.prisma.campaign.findUnique({
      where: { id: campaignId },
      include: {
        organization: { select: { id: true, name: true, logoUrl: true } },
        perk: { select: { title: true } },
      },
    });
    if (!campaign) {
      throw new NotFoundException('Campaign not found.');
    }
    await this.organizations.assertMember(campaign.organizationId, requesterId);
    return campaign;
  }

  private async loadInvitation(
    invitationId: string,
    campaignId?: string,
  ): Promise<InvitationRecord> {
    const invitation = await this.prisma.campaignInvitation.findUnique({
      where: { id: invitationId },
      include: THREAD_INCLUDE,
    });
    if (!invitation || (campaignId && invitation.campaignId !== campaignId)) {
      throw new NotFoundException('Invitation not found in this campaign.');
    }
    return invitation;
  }

  private async threadFor(invitationId: string, viewer: OfferParty): Promise<OutreachThread> {
    const [thread] = await this.toThreads([await this.loadInvitation(invitationId)], viewer);
    return thread;
  }

  private async toThreads(
    invitations: InvitationRecord[],
    viewer: OfferParty,
  ): Promise<OutreachThread[]> {
    if (invitations.length === 0) return [];
    const creatorIds = [...new Set(invitations.map((invitation) => invitation.creatorUserId))];
    const [summaries, terms, profiles] = await Promise.all([
      this.profiles.summariesByUserIds(creatorIds),
      this.prisma.campaignCreatorTerms.findMany({
        where: {
          OR: invitations.map((i) => ({
            campaignId: i.campaignId,
            creatorUserId: i.creatorUserId,
          })),
        },
      }),
      this.preferences.deliveryProfiles(creatorIds),
    ]);
    const termsByKey = new Map(terms.map((row) => [`${row.campaignId}:${row.creatorUserId}`, row]));
    return invitations.map((invitation) => {
      const summary = summaries.get(invitation.creatorUserId);
      const agreed = termsByKey.get(`${invitation.campaignId}:${invitation.creatorUserId}`);
      const offer = currentOffer(invitation);
      const toCreator = invitation.messages.filter((m) => TO_CREATOR_KINDS.includes(m.kind));
      const followUpsSent = toCreator.filter((m) => m.kind === 'FOLLOW_UP').length;
      const lastToCreator = toCreator.at(-1);
      const creatorCounters = invitation.offers.filter((o) => o.proposedBy === 'CREATOR').length;
      const now = new Date();
      const allowedActions: OfferAction[] =
        offer && invitation.status === 'PENDING'
          ? (['ACCEPT', 'DECLINE', 'COUNTER'] as OfferAction[]).filter(
              (action) => offerActionBlocker(offer, viewer, action, creatorCounters, now) === null,
            )
          : [];
      const locale = viewer === 'CREATOR' ? profiles.get(invitation.creatorUserId)!.locale : 'en';
      const { campaign } = invitation;
      return {
        invitationId: invitation.id,
        status: invitation.status,
        createdAt: invitation.createdAt,
        campaign: {
          id: campaign.id,
          title: campaign.title,
          kind: campaign.kind,
          status: campaign.status,
          platforms: campaign.platforms.length ? campaign.platforms : [campaign.platform],
          currencyCode: campaign.currencyCode,
          rewardType: campaign.rewardType,
          rewardAmount: campaign.rewardAmount,
          startDate: campaign.startDate,
          endDate: campaign.endDate,
        },
        organization: campaign.organization,
        creator: {
          userId: invitation.creatorUserId,
          displayName: summary?.displayName ?? '',
          username: summary?.username ?? '',
          avatarUrl: summary?.avatarUrl ?? null,
        },
        currentOffer: offer ? toOfferView(offer) : null,
        offers: invitation.offers.map(toOfferView),
        agreedTerms: agreed
          ? {
              rewardAmount: agreed.rewardAmount,
              postCount: agreed.postCount,
              agreedAt: agreed.agreedAt,
            }
          : null,
        messages: invitation.messages.map((m) => ({
          id: m.id,
          kind: m.kind,
          senderParty: m.senderParty,
          body: locale === 'ar' ? m.bodyAr : m.bodyEn,
          bodyEn: m.bodyEn,
          bodyAr: m.bodyAr,
          brandNote: m.brandNote,
          offerId: m.offerId,
          createdAt: m.createdAt,
        })),
        followUpsSent,
        nextFollowUpAt:
          offer && offer.proposedBy === 'BRAND' && invitation.status === 'PENDING' && lastToCreator
            ? nextFollowUpAt(followUpsSent, lastToCreator.createdAt)
            : null,
        allowedActions,
      };
    });
  }
}

/** The offer waiting for an answer: the latest round, while it is pending. */
function currentOffer(invitation: { offers: CampaignOffer[] }): CampaignOffer | null {
  const latest = invitation.offers.reduce<CampaignOffer | null>(
    (best, offer) => (!best || offer.round > best.round ? offer : best),
    null,
  );
  return latest?.status === 'PENDING' ? latest : null;
}

function toOfferView(offer: CampaignOffer): OfferView {
  return {
    id: offer.id,
    round: offer.round,
    proposedBy: offer.proposedBy,
    rewardAmount: offer.rewardAmount,
    postCount: offer.postCount,
    currencyCode: offer.currencyCode,
    status: offer.status,
    expiresAt: offer.expiresAt,
    respondedAt: offer.respondedAt,
    createdAt: offer.createdAt,
  };
}

function toAgreed(row: CampaignCreatorTerms): AgreedTerms {
  return { rewardAmount: row.rewardAmount, postCount: row.postCount };
}

/** The creator cannot see it yet: an Elite creator's 24-hour head start is running. */
function isHeld(invitation: { visibleFrom?: Date | null }): boolean {
  return Boolean(invitation.visibleFrom && invitation.visibleFrom > new Date());
}

/** A transaction-scoped Postgres advisory lock, released at commit or rollback. */
async function lock(tx: Prisma.TransactionClient, key: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
}
