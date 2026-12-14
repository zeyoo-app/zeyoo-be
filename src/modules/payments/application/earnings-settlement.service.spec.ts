import { EarningsSettlementService } from './earnings-settlement.service';

const CAMPAIGN = {
  id: 'campaign-1',
  kind: 'CASH',
  organizationId: 'organization-1',
  currencyCode: 'USD',
  budgetAmount: 100_000,
  rewardType: 'PER_VIEW',
  rewardAmount: 500, // per 1,000 views
  maxRewardPerCreatorAmount: null as number | null,
};

interface Setup {
  approvedCreators?: string[];
  views?: Record<string, number>;
  fundedMinor?: number;
  accrued?: Record<string, number>;
  campaign?: Partial<typeof CAMPAIGN>;
  pausedCreators?: string[];
  riskLevel?: 'LOW' | 'MEDIUM' | 'HIGH';
  delayDays?: number;
  agreedTerms?: Record<string, { rewardAmount: number | null; postCount: number }>;
}

function build({
  approvedCreators = ['creator-1'],
  views = {},
  fundedMinor = 100_000,
  accrued = {},
  campaign = {},
  pausedCreators = [],
  riskLevel = 'LOW',
  delayDays = 0,
  agreedTerms = {},
}: Setup = {}): {
  service: EarningsSettlementService;
  ledger: { recordEarning: jest.Mock };
  earnings: Map<string, number>;
  holds: jest.Mock;
  notify: jest.Mock;
} {
  const earnings = new Map(Object.entries(accrued));
  const prisma = {
    creatorEarning: {
      findMany: jest
        .fn()
        .mockImplementation(async () =>
          [...earnings].map(([creatorUserId, accruedAmount]) => ({ creatorUserId, accruedAmount })),
        ),
      updateMany: jest.fn().mockImplementation(async ({ where, data }) => {
        if (earnings.get(where.creatorUserId) !== where.accruedAmount) return { count: 0 };
        earnings.set(where.creatorUserId, data.accruedAmount);
        return { count: 1 };
      }),
      create: jest.fn().mockImplementation(async ({ data }) => {
        earnings.set(data.creatorUserId, data.accruedAmount);
      }),
    },
    earningHold: { create: jest.fn().mockResolvedValue({}) },
  };
  const notify = jest.fn().mockResolvedValue(undefined);
  const ledger = { recordEarning: jest.fn().mockResolvedValue(undefined) };
  const service = new EarningsSettlementService(
    prisma as never,
    { requireCampaign: jest.fn().mockResolvedValue({ ...CAMPAIGN, ...campaign }) } as never,
    { assertMember: jest.fn().mockResolvedValue(undefined) } as never,
    { approvedCreatorIds: jest.fn().mockResolvedValue(approvedCreators) } as never,
    {
      // Raw views are ten times the counted ones, so a test paying on raw would show it.
      latestViewsByCreator: jest
        .fn()
        .mockResolvedValue(
          new Map(Object.entries(views).map(([id, counted]) => [id, (counted as number) * 10])),
        ),
      latestCountedViewsByCreator: jest.fn().mockResolvedValue(new Map(Object.entries(views))),
    } as never,
    { totalSucceededMinor: jest.fn().mockResolvedValue(fundedMinor) } as never,
    ledger as never,
    { notify } as never,
    {
      pausedCreatorIds: jest.fn().mockResolvedValue(new Set(pausedCreators)),
      pausedCampaignIds: jest.fn().mockResolvedValue(new Set()),
    } as never,
    { creatorRiskLevel: jest.fn().mockResolvedValue(riskLevel) } as never,
    { riskDelayDays: jest.fn().mockResolvedValue(delayDays) } as never,
    {
      agreedTermsByCreator: jest.fn().mockResolvedValue(new Map(Object.entries(agreedTerms))),
      agreedTermsFor: jest
        .fn()
        .mockImplementation(
          async (_campaignId: string, creatorUserId: string) => agreedTerms[creatorUserId] ?? null,
        ),
    } as never,
  );
  return { service, ledger, earnings, holds: prisma.earningHold.create, notify };
}

describe('EarningsSettlementService', () => {
  describe('with terms agreed through outreach', () => {
    it("pays a creator's agreed per-view rate instead of the standard reward", async () => {
      const { service, ledger } = build({
        views: { 'creator-1': 20_000, 'creator-2': 20_000 },
        approvedCreators: ['creator-1', 'creator-2'],
        agreedTerms: { 'creator-1': { rewardAmount: 300, postCount: 1 } },
      });
      const summary = await service.settleCampaign('campaign-1', 'brand-user');
      // 20,000 views × 300 per 1,000 = 6,000 at the agreed rate; 10,000 at the standard one.
      expect(summary.creators).toEqual([
        expect.objectContaining({ creatorUserId: 'creator-1', creditedNowMinor: 6_000 }),
        expect.objectContaining({ creatorUserId: 'creator-2', creditedNowMinor: 10_000 }),
      ]);
      expect(ledger.recordEarning).toHaveBeenCalledTimes(2);
    });

    it('pays a fixed reward once per agreed post, within the per-creator cap', async () => {
      const { service } = build({
        campaign: {
          rewardType: 'FIXED_PER_ITEM',
          rewardAmount: 5_000,
          maxRewardPerCreatorAmount: 12_000,
        },
        agreedTerms: { 'creator-1': { rewardAmount: 4_000, postCount: 4 } },
      });
      const summary = await service.settleCampaign('campaign-1', 'brand-user');
      // 4 posts × 4,000 = 16,000, held to the 12,000 cap.
      expect(summary.creators[0].creditedNowMinor).toBe(12_000);
    });

    it('still draws agreed earnings from the funded budget', async () => {
      const { service } = build({
        campaign: { rewardType: 'FIXED_PER_ITEM', rewardAmount: 5_000 },
        fundedMinor: 7_000,
        agreedTerms: { 'creator-1': { rewardAmount: 5_000, postCount: 3 } },
      });
      const summary = await service.settleCampaign('campaign-1', 'brand-user');
      expect(summary.creators[0].creditedNowMinor).toBe(7_000);
      expect(summary.budgetRemainingMinor).toBe(0);
    });

    it('quotes the agreed rate', async () => {
      const { service } = build({
        agreedTerms: { 'creator-1': { rewardAmount: 300, postCount: 1 } },
      });
      const quote = await service.quote(CAMPAIGN as never, 'creator-1', 10_000);
      expect(quote).toMatchObject({ rewardMinor: 300, entitledMinor: 3_000 });
    });
  });

  it("makes a low-risk creator's earnings available at once", async () => {
    const { service, holds } = build({ views: { 'creator-1': 20_000 } });
    await service.settleCampaign('campaign-1', 'brand-user');
    expect(holds).not.toHaveBeenCalled();
  });

  it("holds a risky creator's new earnings for the configured days", async () => {
    const { service, holds, notify } = build({
      views: { 'creator-1': 20_000 },
      riskLevel: 'MEDIUM',
      delayDays: 7,
    });
    const before = Date.now();
    await service.settleCampaign('campaign-1', 'brand-user');
    const data = holds.mock.calls[0][0].data;
    expect(data).toMatchObject({ creatorUserId: 'creator-1', riskLevel: 'MEDIUM' });
    expect(data.amount).toBeGreaterThan(0);
    expect(data.availableAt.getTime()).toBeGreaterThanOrEqual(before + 7 * 86_400_000);
    expect(notify.mock.calls[0][0].body).toContain('clears for withdrawal');
  });

  it('credits an approved creator for their counted views, never raw views', async () => {
    // 20,000 counted of 200,000 raw: pays 20 × the rate per 1,000.
    const { service, ledger } = build({ views: { 'creator-1': 20_000 } });

    const summary = await service.settleCampaign('campaign-1', 'brand-user');

    expect(ledger.recordEarning).toHaveBeenCalledWith(
      'organization-1',
      'creator-1',
      expect.objectContaining({ amountMinor: 10_000 }),
      'earning:campaign-1:creator-1:10000',
    );
    expect(summary.totalAccruedMinor).toBe(10_000);
    expect(summary.budgetRemainingMinor).toBe(90_000);
  });

  it('credits only the increase since the previous settlement', async () => {
    const { service, ledger } = build({
      views: { 'creator-1': 30_000 },
      accrued: { 'creator-1': 10_000 },
    });

    const summary = await service.settleCampaign('campaign-1', 'brand-user');

    expect(ledger.recordEarning).toHaveBeenCalledWith(
      'organization-1',
      'creator-1',
      expect.objectContaining({ amountMinor: 5_000 }),
      expect.any(String),
    );
    expect(summary.creators[0]).toMatchObject({ accruedMinor: 15_000, creditedNowMinor: 5_000 });
  });

  it('credits nothing when settled again with no new views', async () => {
    const { service, ledger } = build({
      views: { 'creator-1': 20_000 },
      accrued: { 'creator-1': 10_000 },
    });

    await service.settleCampaign('campaign-1', 'brand-user');

    expect(ledger.recordEarning).not.toHaveBeenCalled();
  });

  it('stops each creator at the per-creator maximum', async () => {
    const { service } = build({
      views: { 'creator-1': 1_000_000 },
      campaign: { maxRewardPerCreatorAmount: 7_000 },
    });

    const summary = await service.settleCampaign('campaign-1', 'brand-user');

    expect(summary.creators[0].accruedMinor).toBe(7_000);
  });

  it('never spends more than has been funded', async () => {
    const { service } = build({
      approvedCreators: ['creator-1', 'creator-2'],
      views: { 'creator-1': 100_000, 'creator-2': 100_000 },
      fundedMinor: 60_000,
    });

    const summary = await service.settleCampaign('campaign-1', 'brand-user');

    expect(summary.creators.map((creator) => creator.accruedMinor)).toEqual([50_000, 10_000]);
    expect(summary.budgetRemainingMinor).toBe(0);
  });

  it('pays nothing to an approved creator with no recorded views', async () => {
    const { service, ledger } = build();

    const summary = await service.settleCampaign('campaign-1', 'brand-user');

    expect(ledger.recordEarning).not.toHaveBeenCalled();
    expect(summary.creators[0].creditedNowMinor).toBe(0);
  });

  it('credits nothing to a creator under an open fraud case', async () => {
    const { service, ledger } = build({
      views: { 'creator-1': 20_000 },
      pausedCreators: ['creator-1'],
    });

    const summary = await service.settleCampaign('campaign-1', 'brand-user');

    expect(ledger.recordEarning).not.toHaveBeenCalled();
    expect(summary.creators[0]).toMatchObject({ creditedNowMinor: 0, paused: true });
  });

  it('keeps crediting other creators while one is paused', async () => {
    const { service } = build({
      approvedCreators: ['creator-1', 'creator-2'],
      views: { 'creator-1': 20_000, 'creator-2': 20_000 },
      pausedCreators: ['creator-1'],
    });

    const summary = await service.settleCampaign('campaign-1', 'brand-user');

    expect(summary.creators.map((creator) => creator.creditedNowMinor)).toEqual([0, 10_000]);
  });

  it('releases the claim when the ledger posting fails', async () => {
    const { service, ledger, earnings } = build({ views: { 'creator-1': 20_000 } });
    ledger.recordEarning.mockRejectedValue(new Error('ledger down'));

    await expect(service.settleCampaign('campaign-1', 'brand-user')).rejects.toThrow('ledger down');

    expect(earnings.get('creator-1')).toBe(0);
  });
});

describe('EarningsSettlementService.getCreatorEarnings', () => {
  it('reports views, credited earnings and the cap for each campaign the creator submitted to', async () => {
    const service = new EarningsSettlementService(
      {
        creatorEarning: {
          findMany: jest
            .fn()
            .mockResolvedValue([{ campaignId: 'campaign-1', accruedAmount: 1_200 }]),
        },
      } as never,
      {
        findManyByIds: jest.fn().mockResolvedValue([
          {
            id: 'campaign-1',
            title: 'Summer launch',
            currencyCode: 'USD',
            maxRewardPerCreatorAmount: 5_000,
          },
          { id: 'campaign-2', title: 'Fall', currencyCode: 'USD', maxRewardPerCreatorAmount: null },
        ]),
      } as never,
      {} as never,
      { campaignIdsForCreator: jest.fn().mockResolvedValue(['campaign-1', 'campaign-2']) } as never,
      {
        viewTotalsByCampaignForCreator: jest.fn().mockResolvedValue(
          new Map([
            [
              'campaign-1',
              {
                views: 4_000,
                countedViews: 3_100,
                final: true,
                finalAt: new Date('2026-12-01T00:00:00Z'),
              },
            ],
          ]),
        ),
      } as never,
      {} as never,
      {} as never,
      {} as never,
      { pausedCampaignIds: jest.fn().mockResolvedValue(new Set(['campaign-1'])) } as never,
      {} as never,
      {} as never,
      {
        agreedTermsByCreator: jest.fn().mockResolvedValue(new Map()),
        agreedTermsFor: jest.fn().mockResolvedValue(null),
      } as never,
    );

    const earnings = await service.getCreatorEarnings('creator-1');

    expect(earnings).toEqual([
      expect.objectContaining({
        campaignId: 'campaign-1',
        views: 4_000,
        countedViews: 3_100,
        final: true,
        accruedMinor: 1_200,
        capMinor: 5_000,
        paused: true,
      }),
      expect.objectContaining({
        campaignId: 'campaign-2',
        views: 0,
        countedViews: 0,
        final: false,
        finalAt: null,
        accruedMinor: 0,
        capMinor: null,
      }),
    ]);
  });

  it('returns nothing for a creator who has not submitted to any campaign', async () => {
    const service = new EarningsSettlementService(
      {} as never,
      {} as never,
      {} as never,
      { campaignIdsForCreator: jest.fn().mockResolvedValue([]) } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {
        agreedTermsByCreator: jest.fn().mockResolvedValue(new Map()),
        agreedTermsFor: jest.fn().mockResolvedValue(null),
      } as never,
    );

    await expect(service.getCreatorEarnings('creator-1')).resolves.toEqual([]);
  });
});

describe('EarningsSettlementService.quote', () => {
  const campaign = (overrides: Partial<typeof CAMPAIGN> = {}) =>
    ({ ...CAMPAIGN, ...overrides }) as never;

  it('quotes rate × views without crediting anything', async () => {
    const { service, ledger } = build();

    const quote = await service.quote(campaign(), 'creator-1', 12_000);

    expect(quote).toMatchObject({
      views: 12_000,
      entitledMinor: 6_000,
      alreadyPaidMinor: 0,
      payNowMinor: 6_000,
      limitedBy: null,
    });
    expect(ledger.recordEarning).not.toHaveBeenCalled();
  });

  it('quotes only what is still owed, held to the per-creator limit', async () => {
    const { service } = build({ accrued: { 'creator-1': 2_000 } });

    const quote = await service.quote(
      campaign({ maxRewardPerCreatorAmount: 5_000 }),
      'creator-1',
      40_000,
    );

    expect(quote).toMatchObject({ entitledMinor: 5_000, payNowMinor: 3_000, limitedBy: 'cap' });
  });

  it('quotes no more than the funded budget left', async () => {
    const { service } = build({ fundedMinor: 1_000 });

    const quote = await service.quote(campaign(), 'creator-1', 20_000);

    expect(quote).toMatchObject({ payNowMinor: 1_000, limitedBy: 'budget' });
  });

  it('quotes nothing while earnings are paused', async () => {
    const { service } = build({ pausedCreators: ['creator-1'] });

    const quote = await service.quote(campaign(), 'creator-1', 20_000);

    expect(quote).toMatchObject({ payNowMinor: 0, paused: true });
  });
});

describe('EarningsSettlementService.payCreator', () => {
  it('pays only the named creator, leaving the others for the brand to pay', async () => {
    const { service, ledger } = build({
      approvedCreators: ['creator-1', 'creator-2'],
      views: { 'creator-1': 10_000, 'creator-2': 20_000 },
    });

    const paid = await service.payCreator({ ...CAMPAIGN } as never, 'creator-1');

    expect(paid.creditedNowMinor).toBe(5_000);
    expect(ledger.recordEarning).toHaveBeenCalledTimes(1);
    expect(ledger.recordEarning).toHaveBeenCalledWith(
      'organization-1',
      'creator-1',
      expect.objectContaining({ amountMinor: 5_000 }),
      expect.any(String),
    );
  });

  it('pays nothing to a creator whose submission is not approved', async () => {
    const { service, ledger } = build({ approvedCreators: [], views: { 'creator-1': 10_000 } });

    const paid = await service.payCreator({ ...CAMPAIGN } as never, 'creator-1');

    expect(paid.creditedNowMinor).toBe(0);
    expect(ledger.recordEarning).not.toHaveBeenCalled();
  });
});
