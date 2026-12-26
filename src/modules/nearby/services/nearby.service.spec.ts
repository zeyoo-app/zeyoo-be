import { HttpException, HttpStatus } from '@nestjs/common';
import { PrismaService } from '@platform/database/prisma.service';
import { TooManyRequestsException } from '@platform/http/too-many-requests.exception';
import { CampaignService } from '@modules/campaigns/campaigns.public';
import { OrganizationService } from '@modules/iam/iam.public';
import { NotificationService } from '@modules/notifications/notifications.public';
import { encodeGeohash } from '../domain/geohash';
import { AreaSearchService } from './area-search.service';
import { MAX_FAILED_CHECKS_PER_DAY, NearbyService } from './nearby.service';

// eslint-disable-next-line @typescript-eslint/explicit-function-return-type -- the mocks' shape is the point
function setup(campaign: { id: string; localOnly: boolean } = { id: 'c-1', localOnly: true }) {
  const prisma = {
    creatorLocation: {
      findUnique: jest.fn().mockResolvedValue(null),
      upsert: jest.fn().mockImplementation(({ create }) =>
        Promise.resolve({
          ...create,
          rangeKm: create.rangeKm ?? 25,
          alertsEnabled: false,
          updatedAt: new Date(),
        }),
      ),
      deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    nearbyJoinCheck: {
      count: jest.fn().mockResolvedValue(0),
      create: jest
        .fn()
        .mockImplementation(({ data }) =>
          Promise.resolve({ ...data, id: 'check-1', createdAt: new Date() }),
        ),
      findFirst: jest.fn().mockResolvedValue(null),
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
    $queryRaw: jest.fn().mockResolvedValue([{ inArea: true }]),
    $transaction: jest.fn().mockResolvedValue([]),
  };
  const campaigns = {
    getById: jest.fn().mockResolvedValue(campaign),
  } as unknown as CampaignService;
  const notifications = { notify: jest.fn().mockResolvedValue(undefined) };
  const areas = { resolve: jest.fn() };
  const service = new NearbyService(
    prisma as unknown as PrismaService,
    campaigns,
    {} as OrganizationService,
    notifications as unknown as NotificationService,
    areas as unknown as AreaSearchService,
  );
  return { service, prisma, notifications, areas };
}

const RIYADH = encodeGeohash(24.7136, 46.6753);

describe('NearbyService.setMyLocation', () => {
  it("keeps a chosen district's own centre and names", async () => {
    const { service, prisma, areas } = setup();
    areas.resolve.mockResolvedValue({
      placeId: 'ChIJolaya0001',
      nameEn: 'Al Olaya, Riyadh',
      nameAr: 'العليا، الرياض',
      countryCode: 'SA',
      lat: 24.6951,
      lng: 46.6853,
    });

    const view = await service.setMyLocation('u-1', { source: 'CITY', placeId: 'ChIJolaya0001' });

    expect(prisma.creatorLocation.upsert.mock.calls[0][0].create).toMatchObject({
      cityId: null,
      googlePlaceId: 'ChIJolaya0001',
      lat: 24.6951,
      lng: 46.6853,
      geohash5: encodeGeohash(24.6951, 46.6853),
    });
    expect(view.city).toMatchObject({ id: 'ChIJolaya0001', nameEn: 'Al Olaya, Riyadh' });
  });

  it('clears a previously chosen area when the device shares its cell', async () => {
    const { service, prisma } = setup();

    await service.setMyLocation('u-1', { source: 'DEVICE', geohash: RIYADH });

    expect(prisma.creatorLocation.upsert.mock.calls[0][0].update).toMatchObject({
      cityId: null,
      lat: null,
      lng: null,
      googlePlaceId: null,
      areaNameEn: null,
    });
  });

  it('stores only the 5-character cell of a device location', async () => {
    const { service, prisma } = setup();

    const view = await service.setMyLocation('u-1', { source: 'DEVICE', geohash: RIYADH });

    expect(prisma.creatorLocation.upsert.mock.calls[0][0].create).toMatchObject({
      userId: 'u-1',
      geohash5: RIYADH,
      source: 'DEVICE',
      cityId: null,
    });
    expect(view).toMatchObject({ saved: true, source: 'DEVICE' });
    expect(view).not.toHaveProperty('geohash5');
  });

  it('refuses a mocked location', async () => {
    const { service, prisma } = setup();

    await expect(
      service.setMyLocation('u-1', { source: 'DEVICE', geohash: RIYADH, mocked: true }),
    ).rejects.toMatchObject({ status: HttpStatus.UNPROCESSABLE_ENTITY });
    expect(prisma.creatorLocation.upsert).not.toHaveBeenCalled();
  });

  it("uses a chosen city's centre", async () => {
    const { service, prisma } = setup();

    const view = await service.setMyLocation('u-1', { source: 'CITY', cityId: 'jeddah' });

    expect(prisma.creatorLocation.upsert.mock.calls[0][0].create).toMatchObject({
      geohash5: encodeGeohash(21.4858, 39.1925),
      cityId: 'jeddah',
      source: 'CITY',
    });
    expect(view.city?.nameAr).toBe('جدة');
  });
});

describe('NearbyService.joinCheck', () => {
  it('passes a creator inside a place and records only the outcome', async () => {
    const { service, prisma } = setup();

    const result = await service.joinCheck('c-1', 'u-1', { geohash: RIYADH });

    expect(result).toMatchObject({ passed: true, reason: 'IN_AREA' });
    expect(result.validUntil).toBeInstanceOf(Date);
    expect(prisma.nearbyJoinCheck.create).toHaveBeenCalledWith({
      data: { userId: 'u-1', campaignId: 'c-1', passed: true },
    });
  });

  it('fails a creator outside every place and counts the attempt', async () => {
    const { service, prisma } = setup();
    prisma.$queryRaw.mockResolvedValue([{ inArea: false }]);
    prisma.nearbyJoinCheck.count.mockResolvedValue(2);

    const result = await service.joinCheck('c-1', 'u-1', { geohash: RIYADH });

    expect(result).toMatchObject({ passed: false, reason: 'OUT_OF_AREA', attemptsLeft: 2 });
  });

  it('fails a mocked location without looking at the places', async () => {
    const { service, prisma } = setup();

    const result = await service.joinCheck('c-1', 'u-1', { geohash: RIYADH, mocked: true });

    expect(result).toMatchObject({ passed: false, reason: 'MOCKED' });
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it(`refuses after ${MAX_FAILED_CHECKS_PER_DAY} failed checks in a day`, async () => {
    const { service, prisma } = setup();
    prisma.nearbyJoinCheck.count.mockResolvedValue(MAX_FAILED_CHECKS_PER_DAY);

    await expect(service.joinCheck('c-1', 'u-1', { geohash: RIYADH })).rejects.toBeInstanceOf(
      TooManyRequestsException,
    );
    expect(prisma.nearbyJoinCheck.create).not.toHaveBeenCalled();
  });

  it('falls back to the home city on the web, but not to a stale device location', async () => {
    const { service, prisma } = setup();
    prisma.creatorLocation.findUnique.mockResolvedValue({ source: 'DEVICE', geohash5: RIYADH });

    await expect(service.joinCheck('c-1', 'u-1', {})).rejects.toMatchObject({
      status: HttpStatus.BAD_REQUEST,
    });

    prisma.creatorLocation.findUnique.mockResolvedValue({ source: 'CITY', geohash5: RIYADH });
    await expect(service.joinCheck('c-1', 'u-1', {})).resolves.toMatchObject({ passed: true });
  });

  it('passes without a check when the campaign is not Local-only', async () => {
    const { service, prisma } = setup({ id: 'c-1', localOnly: false });

    const result = await service.joinCheck('c-1', 'u-1', { geohash: RIYADH });

    expect(result.reason).toBe('NOT_LOCAL_ONLY');
    expect(prisma.nearbyJoinCheck.create).not.toHaveBeenCalled();
  });
});

describe('NearbyService.assertMayJoin', () => {
  it('lets anyone join a campaign that is not Local-only', async () => {
    const { service, prisma } = setup();
    await service.assertMayJoin({ id: 'c-1', localOnly: false }, 'u-1');
    expect(prisma.nearbyJoinCheck.findFirst).not.toHaveBeenCalled();
  });

  it('needs a recent passed check for a Local-only campaign', async () => {
    const { service, prisma } = setup();

    const refused = service.assertMayJoin({ id: 'c-1', localOnly: true }, 'u-1');
    await expect(refused).rejects.toBeInstanceOf(HttpException);
    await expect(refused).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });

    prisma.nearbyJoinCheck.findFirst.mockResolvedValue({ id: 'check-1' });
    await expect(
      service.assertMayJoin({ id: 'c-1', localOnly: true }, 'u-1'),
    ).resolves.toBeUndefined();
  });
});

describe('NearbyService.sendAlerts', () => {
  const row = {
    userId: 'u-1',
    count: 3,
    latestCampaignId: 'c-9',
    latestTitle: 'Coffee week',
    lastAlertAt: null,
  };

  it('sends one grouped alert per creator', async () => {
    const { service, prisma, notifications } = setup();
    prisma.$queryRaw.mockResolvedValue([row]);

    expect(await service.sendAlerts()).toBe(1);
    expect(notifications.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'u-1',
        type: 'NEARBY_CAMPAIGNS',
        title: '3 new campaigns near you',
        link: '/creator/nearby',
      }),
    );
  });

  it('links straight to the campaign when only one is new', async () => {
    const { service, prisma, notifications } = setup();
    prisma.$queryRaw.mockResolvedValue([{ ...row, count: 1 }]);

    await service.sendAlerts();

    expect(notifications.notify).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'New campaign near you', link: '/creator/campaigns/c-9' }),
    );
  });

  it('skips a creator another process already alerted', async () => {
    const { service, prisma, notifications } = setup();
    prisma.$queryRaw.mockResolvedValue([row]);
    prisma.creatorLocation.updateMany.mockResolvedValue({ count: 0 });

    expect(await service.sendAlerts()).toBe(0);
    expect(notifications.notify).not.toHaveBeenCalled();
  });
});

describe('NearbyService.forgetMyLocation', () => {
  it('deletes the location and past checks', async () => {
    const { service, prisma } = setup();

    await service.forgetMyLocation('u-1');

    expect(prisma.creatorLocation.deleteMany).toHaveBeenCalledWith({ where: { userId: 'u-1' } });
    expect(prisma.nearbyJoinCheck.deleteMany).toHaveBeenCalledWith({ where: { userId: 'u-1' } });
  });
});
