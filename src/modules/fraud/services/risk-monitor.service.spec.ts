import { RiskMonitorService } from './risk-monitor.service';

function build({
  reading = { views: 100, likes: 500, comments: 0, shares: 0 },
  previous = null as null | { level: string },
  cases = [] as { status: string; level: string }[],
  states = [] as { level: string }[],
} = {}) {
  const prisma = {
    creatorRiskState: {
      findUnique: jest.fn().mockResolvedValue(previous),
      upsert: jest.fn().mockResolvedValue({}),
      findMany: jest.fn().mockResolvedValue(states),
    },
    fraudCase: { findMany: jest.fn().mockResolvedValue(cases) },
  };
  const metrics = {
    onRecorded: jest.fn(),
    latestReadingsByCreator: jest.fn().mockResolvedValue(new Map([['creator-1', reading]])),
  };
  const notifications = { notify: jest.fn().mockResolvedValue(undefined) };
  const service = new RiskMonitorService(
    prisma as never,
    metrics as never,
    {
      requireCampaign: jest
        .fn()
        .mockResolvedValue({ id: 'c1', title: 'Launch', organizationId: 'org-1' }),
    } as never,
    { memberUserIds: jest.fn().mockResolvedValue(['owner', 'teammate']) } as never,
    {
      summariesByUserIds: jest
        .fn()
        .mockResolvedValue(new Map([['creator-1', { displayName: 'Sam' }]])),
    } as never,
    notifications as never,
  );
  return { service, prisma, notifications };
}

const SNAPSHOT = { campaignId: 'c1', creatorUserId: 'creator-1' };

describe('RiskMonitorService', () => {
  it("alerts every brand member when a creator's risk rises", async () => {
    const { service, notifications } = build();
    await expect(service.reassess(SNAPSHOT)).resolves.toBe('HIGH');
    expect(notifications.notify).toHaveBeenCalledTimes(2);
    expect(notifications.notify.mock.calls[0][0]).toMatchObject({
      userId: 'owner',
      type: 'FRAUD_RISK_ALERT',
    });
  });

  it('does not alert again while the risk stays the same', async () => {
    const { service, notifications } = build({ previous: { level: 'HIGH' } });
    await service.reassess(SNAPSHOT);
    expect(notifications.notify).not.toHaveBeenCalled();
  });

  it('does not alert for normal engagement', async () => {
    const { service, notifications } = build({
      reading: { views: 10_000, likes: 300, comments: 20, shares: 5 },
    });
    await expect(service.reassess(SNAPSHOT)).resolves.toBe('LOW');
    expect(notifications.notify).not.toHaveBeenCalled();
  });

  it('rates a creator by their worst signal; a confirmed case is high risk', async () => {
    expect(await build().service.creatorRiskLevel('creator-1')).toBe('LOW');
    expect(
      await build({ states: [{ level: 'MEDIUM' }] }).service.creatorRiskLevel('creator-1'),
    ).toBe('MEDIUM');
    expect(
      await build({ cases: [{ status: 'RESOLVED', level: 'LOW' }] }).service.creatorRiskLevel(
        'creator-1',
      ),
    ).toBe('HIGH');
  });
});
