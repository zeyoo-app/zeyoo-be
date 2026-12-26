import { CurrencyPolicy } from '@platform/currency';
import { ConflictException, ForbiddenException } from '@nestjs/common';
import { Campaign, CampaignPerk, CampaignStatus, CampaignVisibility } from '@prisma/client';
import { PrismaService } from '@platform/database/prisma.service';
import {
  EntitlementsService,
  type PlanEntitlements,
} from '@modules/entitlements/entitlements.public';
import { OrganizationService } from '@modules/iam/iam.public';
import { CampaignService, PerksSubscriptionRequiredException } from './campaign.service';
import { CategoryService } from './category.service';

interface Mocks {
  findUnique: jest.Mock;
  isMember: jest.Mock;
  assertMember: jest.Mock;
  findInvitation: jest.Mock;
  findApplication: jest.Mock;
  findSubmission: jest.Mock;
  groupSubmissions: jest.Mock;
  fundedSum: jest.Mock;
  liveCount: jest.Mock;
  plan: jest.Mock;
  store: jest.Mock;
  placeCount: jest.Mock;
}

type TestCampaign = Campaign & { perk: CampaignPerk | null };

function buildCampaign(overrides: Partial<TestCampaign> = {}): TestCampaign {
  return {
    kind: 'CASH',
    localOnly: false,
    perk: null,
    publishRequestedAt: null,
    id: 'campaign-1',
    organizationId: 'org-1',
    createdByUserId: 'user-1',
    categoryId: null,
    title: 'Launch',
    description: 'A campaign',
    goals: null,
    audience: null,
    guidelines: null,
    hashtags: [],
    mentions: [],
    referenceMaterials: [],
    coverImageUrl: null,
    platform: 'TIKTOK',
    platforms: ['TIKTOK'],
    contentType: 'UGC',
    visibility: 'PRIVATE' as CampaignVisibility,
    status: 'DRAFT' as CampaignStatus,
    startDate: new Date('2026-01-01'),
    endDate: new Date('2026-02-01'),
    currencyCode: 'USD',
    budgetAmount: 100_000,
    rewardType: 'FIXED_PER_ITEM',
    rewardAmount: 5_000,
    maxRewardPerCreatorAmount: null,
    prizePoolAmount: null,
    minViewsPerClip: null,
    maxRewardPerClipAmount: null,
    requiredCaption: null,
    autoApproveClips: false,
    postingOpensAt: null,
    postingClosesAt: null,
    publishedAt: null,
    closedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function buildPerkCampaign(overrides: Partial<TestCampaign> = {}): TestCampaign {
  return buildCampaign({
    kind: 'PERK',
    budgetAmount: null,
    rewardType: null,
    rewardAmount: null,
    perk: {
      campaignId: 'campaign-1',
      title: '20% off in-store',
      details: null,
      quantity: 50,
      reservedCount: 12,
      minViews: 1_000,
      redeemBy: new Date('2026-03-01'),
      createdAt: new Date(),
      updatedAt: new Date(),
    },
    ...overrides,
  });
}

const NOT_SUBSCRIBED: PlanEntitlements = { canPublishPerks: false, cashFeeBps: 500 };
const STORE = {
  address: 'Tahlia St',
  city: 'Jeddah',
  countryCode: 'SA',
  lat: 21.54,
  lng: 39.17,
  timezone: 'Asia/Riyadh',
};

function setup(campaign: TestCampaign): { service: CampaignService; mocks: Mocks } {
  const mocks: Mocks = {
    // Loaded with the brand (and its store) the way creators see it.
    findUnique: jest.fn().mockResolvedValue({
      ...campaign,
      organization: {
        name: 'Glow',
        logoUrl: null,
        storeAddress: STORE.address,
        storeCity: STORE.city,
        storeCountryCode: STORE.countryCode,
        storeLat: STORE.lat,
        storeLng: STORE.lng,
        storeTimezone: STORE.timezone,
      },
    }),
    isMember: jest.fn(),
    assertMember: jest.fn().mockResolvedValue(undefined),
    findInvitation: jest.fn().mockResolvedValue(null),
    findApplication: jest.fn().mockResolvedValue(null),
    findSubmission: jest.fn().mockResolvedValue(null),
    groupSubmissions: jest.fn().mockResolvedValue([]),
    fundedSum: jest.fn().mockResolvedValue({ _sum: { amount: campaign.budgetAmount } }),
    liveCount: jest.fn().mockResolvedValue(0),
    plan: jest.fn().mockResolvedValue(NOT_SUBSCRIBED),
    store: jest.fn().mockResolvedValue(STORE),
    placeCount: jest.fn().mockResolvedValue(0),
  };
  const prisma = {
    campaign: {
      findUnique: mocks.findUnique,
      update: jest.fn().mockImplementation(({ data }) => Promise.resolve({ ...campaign, ...data })),
      count: mocks.liveCount,
    },
    campaignInvitation: { findFirst: mocks.findInvitation },
    campaignPlace: { count: mocks.placeCount },
    application: { findFirst: mocks.findApplication },
    perkParticipation: { findFirst: jest.fn().mockResolvedValue(null) },
    submission: { findFirst: mocks.findSubmission, groupBy: mocks.groupSubmissions },
    campaignFunding: { aggregate: mocks.fundedSum },
    campaignRefund: { aggregate: jest.fn().mockResolvedValue({ _sum: { amount: null } }) },
  } as unknown as PrismaService;
  const organizations = {
    isMember: mocks.isMember,
    assertMember: mocks.assertMember,
    storeLocation: mocks.store,
  } as unknown as OrganizationService;
  const categories = { assertExists: jest.fn() } as unknown as CategoryService;
  const entitlements = { forOrganization: mocks.plan } as unknown as EntitlementsService;
  return {
    service: new CampaignService(
      prisma,
      organizations,
      categories,
      entitlements,
      new CurrencyPolicy(['USD']),
    ),
    mocks,
  };
}

describe('CampaignService lifecycle guards', () => {
  it('rejects publishing a campaign that is not a draft', async () => {
    const { service } = setup(buildCampaign({ status: 'PUBLISHED' }));

    await expect(service.publish('campaign-1', 'user-1')).rejects.toBeInstanceOf(ConflictException);
  });

  it('rejects closing a campaign that is not published', async () => {
    const { service } = setup(buildCampaign({ status: 'DRAFT' }));

    await expect(service.close('campaign-1', 'user-1')).rejects.toBeInstanceOf(ConflictException);
  });
});

describe('CampaignService.publish', () => {
  const draft = (): TestCampaign => buildCampaign({ visibility: 'PUBLIC' });

  it('publishes a fully funded draft within the plan', async () => {
    const { service } = setup(draft());

    await expect(service.publish('campaign-1', 'user-1')).resolves.toMatchObject({
      status: 'PUBLISHED',
    });
  });

  it('refuses a campaign whose budget has not been paid', async () => {
    const { service, mocks } = setup(draft());
    mocks.fundedSum.mockResolvedValue({ _sum: { amount: null } });

    await expect(service.publish('campaign-1', 'user-1')).rejects.toThrow(
      'Fund the campaign budget before publishing it.',
    );
  });

  it('refuses a partly funded campaign', async () => {
    const { service, mocks } = setup(draft());
    mocks.fundedSum.mockResolvedValue({ _sum: { amount: 40_000 } });

    await expect(service.publish('campaign-1', 'user-1')).rejects.toBeInstanceOf(ConflictException);
  });

  it('has no plan limits: any number of live or invite-only Cash campaigns', async () => {
    const { service, mocks } = setup(buildCampaign({ visibility: 'PRIVATE' }));
    mocks.liveCount.mockResolvedValue(40);

    await expect(service.publish('campaign-1', 'user-1')).resolves.toMatchObject({
      status: 'PUBLISHED',
    });
  });
});

describe('CampaignService Perk publishing', () => {
  it('asks for the Perks subscription when the company has none', async () => {
    const { service } = setup(buildPerkCampaign());

    await expect(service.publish('campaign-1', 'user-1')).rejects.toBeInstanceOf(
      PerksSubscriptionRequiredException,
    );
  });

  it('publishes without funding once the company is subscribed', async () => {
    const { service, mocks } = setup(buildPerkCampaign());
    mocks.plan.mockResolvedValue({ ...NOT_SUBSCRIBED, canPublishPerks: true });

    await expect(service.publish('campaign-1', 'user-1')).resolves.toMatchObject({
      status: 'PUBLISHED',
      publishRequestedAt: null,
    });
    expect(mocks.fundedSum).not.toHaveBeenCalled();
  });

  it('needs the store address before a Perk campaign goes live', async () => {
    const { service, mocks } = setup(buildPerkCampaign());
    mocks.plan.mockResolvedValue({ ...NOT_SUBSCRIBED, canPublishPerks: true });
    mocks.store.mockResolvedValue(null);

    await expect(service.publish('campaign-1', 'user-1')).rejects.toThrow('store address');
  });

  it('records a publish request while the subscription payment settles', async () => {
    const { service } = setup(buildPerkCampaign());

    const requested = await service.requestPerkPublish('campaign-1', 'user-1');

    expect(requested.status).toBe('DRAFT');
    expect(requested.publishRequestedAt).toBeInstanceOf(Date);
  });
});

describe('CampaignService.update on a live Perk campaign', () => {
  const live = buildPerkCampaign({ status: 'PUBLISHED' });

  it('can offer more perks', async () => {
    const { service } = setup(live);

    await expect(
      service.update('campaign-1', 'user-1', { perk: { quantity: 80 } }),
    ).resolves.toBeDefined();
  });

  it('cannot offer fewer perks', async () => {
    const { service } = setup(live);

    await expect(
      service.update('campaign-1', 'user-1', { perk: { quantity: 40 } }),
    ).rejects.toThrow('more perks, not fewer');
  });

  it('keeps the perk creators joined for', async () => {
    const { service } = setup(live);

    await expect(
      service.update('campaign-1', 'user-1', { perk: { title: 'Free coffee' } }),
    ).rejects.toThrow('perk.title');
  });

  it('refuses cash terms on a Perk campaign', async () => {
    const { service } = setup(buildPerkCampaign());

    await expect(service.update('campaign-1', 'user-1', { budgetAmount: 100 })).rejects.toThrow(
      'no budget',
    );
  });
});

describe('CampaignService.getById visibility', () => {
  it('returns the campaign to an organization member', async () => {
    const { service, mocks } = setup(buildCampaign());
    mocks.isMember.mockResolvedValue(true);

    await expect(service.getById('campaign-1', 'member')).resolves.toBeDefined();
  });

  it("tells the brand's team how many submissions there are and how many await review", async () => {
    const { service, mocks } = setup(buildCampaign());
    mocks.isMember.mockResolvedValue(true);
    mocks.groupSubmissions.mockResolvedValue([
      { campaignId: 'campaign-1', status: 'PENDING', _count: { _all: 2 } },
      { campaignId: 'campaign-1', status: 'APPROVED', _count: { _all: 3 } },
    ]);

    await expect(service.getById('campaign-1', 'member')).resolves.toMatchObject({
      submissionCount: 5,
      pendingSubmissionCount: 2,
    });
  });

  it('does not count submissions for a creator viewing the campaign', async () => {
    const { service, mocks } = setup(buildCampaign({ status: 'PUBLISHED', visibility: 'PUBLIC' }));
    mocks.isMember.mockResolvedValue(false);

    const campaign = await service.getById('campaign-1', 'creator');

    expect(campaign).not.toHaveProperty('submissionCount');
    expect(mocks.groupSubmissions).not.toHaveBeenCalled();
  });

  it('hides a private campaign from a non-member', async () => {
    const { service, mocks } = setup(buildCampaign({ visibility: 'PRIVATE' }));
    mocks.isMember.mockResolvedValue(false);

    await expect(service.getById('campaign-1', 'outsider')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('shows a published public campaign to a non-member', async () => {
    const { service, mocks } = setup(buildCampaign({ status: 'PUBLISHED', visibility: 'PUBLIC' }));
    mocks.isMember.mockResolvedValue(false);

    await expect(service.getById('campaign-1', 'outsider')).resolves.toBeDefined();
  });

  it('shows a published invite-only campaign to an invited creator', async () => {
    const { service, mocks } = setup(buildCampaign({ status: 'PUBLISHED', visibility: 'PRIVATE' }));
    mocks.isMember.mockResolvedValue(false);
    mocks.findInvitation.mockResolvedValue({ id: 'invitation-1' });

    await expect(service.getById('campaign-1', 'invited-creator')).resolves.toBeDefined();
  });

  it('shows a closed campaign to a creator who submitted for it', async () => {
    const { service, mocks } = setup(buildCampaign({ status: 'CLOSED', visibility: 'PUBLIC' }));
    mocks.isMember.mockResolvedValue(false);
    mocks.findSubmission.mockResolvedValue({ id: 'submission-1' });

    await expect(service.getById('campaign-1', 'creator')).resolves.toBeDefined();
  });

  it('shows an invite-only campaign to a creator whose application exists', async () => {
    const { service, mocks } = setup(buildCampaign({ status: 'PUBLISHED', visibility: 'PRIVATE' }));
    mocks.isMember.mockResolvedValue(false);
    mocks.findApplication.mockResolvedValue({ id: 'application-1' });

    await expect(service.getById('campaign-1', 'creator')).resolves.toBeDefined();
  });

  it('hides a closed campaign from a creator who never took part', async () => {
    const { service, mocks } = setup(buildCampaign({ status: 'CLOSED', visibility: 'PUBLIC' }));
    mocks.isMember.mockResolvedValue(false);

    await expect(service.getById('campaign-1', 'outsider')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('hides a published invite-only campaign from a creator who was not invited', async () => {
    const { service, mocks } = setup(buildCampaign({ status: 'PUBLISHED', visibility: 'PRIVATE' }));
    mocks.isMember.mockResolvedValue(false);

    await expect(service.getById('campaign-1', 'outsider')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });
});

describe('CampaignService.update on a live campaign', () => {
  const live = buildCampaign({ status: 'PUBLISHED' });

  it('lets the brand correct the wording and extend the end date', async () => {
    const { service } = setup(live);

    const updated = await service.update('campaign-1', 'user-1', {
      description: 'Clearer brief',
      goals: 'Awareness',
      endDate: new Date('2026-03-01'),
    });

    expect(updated.description).toBe('Clearer brief');
    expect(updated.endDate).toEqual(new Date('2026-03-01'));
  });

  it('keeps the money and reward terms creators applied on', async () => {
    const { service } = setup(live);

    await expect(
      service.update('campaign-1', 'user-1', { rewardAmount: 1, budgetAmount: 10 }),
    ).rejects.toThrow("A live campaign's terms cannot change (rewardAmount, budgetAmount)");
  });

  it('does not let the end date move earlier', async () => {
    const { service } = setup(live);

    await expect(
      service.update('campaign-1', 'user-1', { endDate: new Date('2026-01-15') }),
    ).rejects.toThrow('extended, not shortened');
  });

  it('refuses edits once the campaign is closed', async () => {
    const { service } = setup(buildCampaign({ status: 'CLOSED' }));

    await expect(service.update('campaign-1', 'user-1', { title: 'New' })).rejects.toThrow(
      'closed campaign',
    );
  });
});

describe('CampaignService close hook', () => {
  it('tells listeners who closed the campaign, after it is closed', async () => {
    const { service } = setup(buildCampaign({ status: 'PUBLISHED' }));
    const listener = jest.fn().mockResolvedValue(undefined);
    service.onClosed(listener);

    const closed = await service.close('campaign-1', 'user-1');

    expect(closed.status).toBe('CLOSED');
    expect(listener).toHaveBeenCalledWith(expect.objectContaining({ status: 'CLOSED' }), 'user-1');
  });

  it('still closes the campaign when a listener fails', async () => {
    const { service } = setup(buildCampaign({ status: 'PUBLISHED' }));
    service.onClosed(jest.fn().mockRejectedValue(new Error('wallet down')));

    await expect(service.closeAsAdmin('campaign-1', 'admin-1')).resolves.toMatchObject({
      status: 'CLOSED',
    });
  });
});

describe('CampaignService.publish (Local only)', () => {
  it('refuses a Local-only campaign with no place', async () => {
    const { service } = setup(buildCampaign({ localOnly: true }));

    await expect(service.publish('campaign-1', 'user-1')).rejects.toBeInstanceOf(ConflictException);
  });

  it('publishes a Local-only campaign that has a place', async () => {
    const { service, mocks } = setup(buildCampaign({ localOnly: true }));
    mocks.placeCount.mockResolvedValue(1);

    const published = await service.publish('campaign-1', 'user-1');

    expect(published.status).toBe('PUBLISHED');
  });
});
