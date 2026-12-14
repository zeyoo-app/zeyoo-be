import { RiskMonitorService } from './risk-monitor.service';

const HOUR = 3_600_000;
const at = (hours: number) => new Date(Date.UTC(2026, 11, 1) + hours * HOUR);

interface Reading {
  views: number;
  likes: number;
  comments: number;
  shares: number;
  capturedAt: Date;
  avgWatchSeconds: number | null;
  viewsByCountry: Record<string, number> | null;
}

const reading = (views: number, likes: number, hours = 0, extra: Partial<Reading> = {}) => ({
  views,
  likes,
  comments: 0,
  shares: 0,
  capturedAt: at(hours),
  avgWatchSeconds: null,
  viewsByCountry: null,
  ...extra,
});

function build({
  readings = [reading(100, 500)] as Reading[],
  submissionId = 'sub-1' as string | null,
  previous = null as null | { level: string },
  cases = [] as { status: string; level: string }[],
  states = [] as { level: string; score?: number; signals?: string[]; creatorUserId?: string }[],
} = {}) {
  const prisma = {
    creatorRiskState: {
      findUnique: jest.fn().mockResolvedValue(previous),
      upsert: jest.fn().mockResolvedValue({}),
      findMany: jest.fn().mockResolvedValue(states),
    },
    fraudCase: { findMany: jest.fn().mockResolvedValue(cases) },
  };
  const latest = { ...readings.at(-1), submissionId, platform: 'TIKTOK' };
  const metrics = {
    onRecorded: jest.fn(),
    latestByPlatformForCreator: jest.fn().mockResolvedValue(new Map([['TIKTOK', latest]])),
    readingsForPost: jest.fn().mockResolvedValue(readings),
  };
  const notifications = { notify: jest.fn().mockResolvedValue(undefined) };
  const fraud = { openAutomaticCase: jest.fn().mockResolvedValue({ id: 'case-1' }) };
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
    fraud as never,
  );
  return { service, prisma, notifications, fraud, metrics };
}

const SNAPSHOT = { campaignId: 'c1', creatorUserId: 'creator-1' };

describe('RiskMonitorService', () => {
  it('scores 70+ as HIGH: alerts every brand member and opens a fraud case', async () => {
    const { service, notifications, fraud, prisma } = build();

    await expect(service.reassess(SNAPSHOT)).resolves.toBe('HIGH');

    expect(notifications.notify).toHaveBeenCalledTimes(2);
    expect(notifications.notify.mock.calls[0][0]).toMatchObject({
      userId: 'owner',
      type: 'FRAUD_RISK_ALERT',
    });
    expect(fraud.openAutomaticCase).toHaveBeenCalledWith(
      'c1',
      'creator-1',
      'Opened automatically: view-risk score 100/100 (more interactions than views).',
    );
    expect(prisma.creatorRiskState.upsert.mock.calls[0][0].create).toMatchObject({
      level: 'HIGH',
      score: 100,
      signals: ['INTERACTIONS_EXCEED_VIEWS'],
    });
  });

  it('scores 40–69 as MEDIUM: warns the brand without opening a case', async () => {
    // 20,000 views with 10 likes: hollow engagement alone.
    const { service, notifications, fraud } = build({ readings: [reading(20_000, 10)] });

    await expect(service.reassess(SNAPSHOT)).resolves.toBe('MEDIUM');

    expect(notifications.notify).toHaveBeenCalledTimes(2);
    expect(notifications.notify.mock.calls[0][0].body).toContain('very few likes or comments');
    expect(fraud.openAutomaticCase).not.toHaveBeenCalled();
  });

  it('scores the post from all its reads, so a spike counts', async () => {
    const { service, metrics } = build({
      readings: [
        reading(1_000, 50, 0),
        reading(1_100, 55, 1),
        reading(1_200, 60, 2),
        // +5,000 in an hour against a usual +100, likes barely moving; also hollow.
        reading(40_000, 61, 3),
      ],
    });

    await expect(service.reassess(SNAPSHOT)).resolves.toBe('HIGH');

    expect(metrics.readingsForPost).toHaveBeenCalledWith('sub-1', 'TIKTOK');
  });

  it('does not alert again while the risk stays the same', async () => {
    const { service, notifications, fraud } = build({ previous: { level: 'HIGH' } });
    await service.reassess(SNAPSHOT);
    expect(notifications.notify).not.toHaveBeenCalled();
    expect(fraud.openAutomaticCase).not.toHaveBeenCalled();
  });

  it('does not alert for normal engagement', async () => {
    const { service, notifications } = build({ readings: [reading(10_000, 300)] });
    await expect(service.reassess(SNAPSHOT)).resolves.toBe('LOW');
    expect(notifications.notify).not.toHaveBeenCalled();
  });

  it('keeps the old interactions rule for a reading with no post behind it', async () => {
    const { service, metrics } = build({ submissionId: null });
    await expect(service.reassess(SNAPSHOT)).resolves.toBe('HIGH');
    expect(metrics.readingsForPost).not.toHaveBeenCalled();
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

  it("returns each creator's stored score for the brand", async () => {
    const { service } = build({
      states: [{ creatorUserId: 'creator-1', level: 'MEDIUM', score: 40, signals: ['SPIKE'] }],
    });
    const risks = await service.risksForCampaign('c1');
    expect(risks.get('creator-1')).toEqual({ level: 'MEDIUM', score: 40, signals: ['SPIKE'] });
  });
});
