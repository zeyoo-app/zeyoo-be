import { BadRequestException, ConflictException } from '@nestjs/common';
import { MetricsUnavailableError } from '@modules/social/social.public';
import { ViewTrackingService } from './view-tracking.service';

const YOUTUBE_POST = {
  platform: 'YOUTUBE',
  url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
};
const TIKTOK_POST = { platform: 'TIKTOK', url: 'https://www.tiktok.com/@ada/video/123' };

const SUBMISSION = {
  submissionId: 'submission-1',
  campaignId: 'campaign-1',
  creatorUserId: 'creator-1',
  status: 'APPROVED',
  isUpload: false,
  posts: [YOUTUBE_POST] as { platform: string; url: string }[],
};

function build(
  submission: Partial<typeof SUBMISSION> = {},
  {
    contentType = 'UGC',
    frozen = false,
    due = true,
  }: { contentType?: string; frozen?: boolean; due?: boolean } = {},
): {
  service: ViewTrackingService;
  recordSnapshot: jest.Mock;
  fetchForPost: jest.Mock;
  latestByPlatformForCreator: jest.Mock;
  metrics: Record<string, jest.Mock>;
} {
  const recordSnapshot = jest.fn().mockResolvedValue(undefined);
  const latestByPlatformForCreator = jest.fn().mockResolvedValue(new Map());
  const fetchForPost = jest.fn();
  const metrics = {
    recordSnapshot,
    latestByPlatformForCreator,
    isFrozen: jest.fn().mockResolvedValue(frozen),
    assertNotFrozen: jest
      .fn()
      .mockImplementation(() =>
        frozen ? Promise.reject(new ConflictException('final')) : Promise.resolve(),
      ),
    isDue: jest.fn().mockResolvedValue(due),
    freezeDuePosts: jest.fn().mockResolvedValue(0),
  };
  const service = new ViewTrackingService(
    {
      requireCampaign: jest.fn().mockResolvedValue({
        id: 'campaign-1',
        organizationId: 'org-1',
        platform: 'TIKTOK',
        contentType,
      }),
      listPublished: jest.fn().mockResolvedValue([{ id: 'campaign-1' }]),
    } as never,
    { assertMember: jest.fn().mockResolvedValue(undefined) } as never,
    {
      withLatestLink: jest.fn().mockResolvedValue({ ...SUBMISSION, ...submission }),
      approvedWithLatestLink: jest.fn().mockResolvedValue([{ ...SUBMISSION, ...submission }]),
    } as never,
    metrics as never,
    { fetchForPost } as never,
  );
  return { service, recordSnapshot, fetchForPost, latestByPlatformForCreator, metrics };
}

describe('ViewTrackingService', () => {
  it('records manually entered views as a manual snapshot, paying nobody', async () => {
    const { service, recordSnapshot } = build();

    const result = await service.recordManualViews('submission-1', 'brand-user', { views: 4_200 });

    expect(recordSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'MANUAL',
        platform: 'YOUTUBE',
        submissionId: 'submission-1',
        metrics: expect.objectContaining({ views: 4_200, likes: null }),
      }),
    );
    expect(result.results[0].outcome).toMatchObject({ status: 'RECORDED', views: 4_200 });
  });

  it('records typed-in views on a pending submission, before the brand decides', async () => {
    const { service, recordSnapshot } = build({ status: 'PENDING' });

    await service.recordManualViews('submission-1', 'brand-user', { views: 10 });

    expect(recordSnapshot).toHaveBeenCalled();
  });

  it('refuses to record views for a rejected submission', async () => {
    const { service, recordSnapshot } = build({ status: 'REJECTED' });

    await expect(
      service.recordManualViews('submission-1', 'brand-user', { views: 10 }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(recordSnapshot).not.toHaveBeenCalled();
  });

  it('records a platform reading as an API snapshot', async () => {
    const { service, recordSnapshot, fetchForPost } = build();
    fetchForPost.mockResolvedValue({
      platform: 'YOUTUBE',
      metrics: { views: 900, likes: 5, comments: 1, shares: null, capturedAt: new Date() },
    });

    const result = await service.syncSubmission('submission-1', 'brand-user');

    expect(recordSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'PLATFORM_API' }),
    );
    expect(result.results[0].outcome).toMatchObject({ status: 'RECORDED', views: 900 });
  });

  it('reports why a platform could not be read instead of failing the sync', async () => {
    const { service, recordSnapshot, fetchForPost } = build();
    fetchForPost.mockRejectedValue(
      new MetricsUnavailableError('NEEDS_CREATOR_CONNECTION', 'Creator must connect TikTok.'),
    );

    const result = await service.syncSubmission('submission-1', 'brand-user');

    expect(result.results[0].outcome).toEqual({
      status: 'UNAVAILABLE',
      reason: 'NEEDS_CREATOR_CONNECTION',
      message: 'Creator must connect TikTok.',
    });
    expect(recordSnapshot).not.toHaveBeenCalled();
  });

  it('asks for manual entry when a submission has no post link', async () => {
    const { service, fetchForPost } = build({ isUpload: true, posts: [] });

    const result = await service.syncSubmission('submission-1', 'brand-user');

    expect(fetchForPost).not.toHaveBeenCalled();
    expect(result.results[0].outcome).toMatchObject({
      status: 'UNAVAILABLE',
      reason: 'UNSUPPORTED_PLATFORM',
    });
  });

  it('records typed-in views against the post the brand chose', async () => {
    const { service, recordSnapshot } = build({ posts: [YOUTUBE_POST, TIKTOK_POST] });

    await service.recordManualViews('submission-1', 'brand-user', {
      platform: 'TIKTOK',
      views: 300,
    });

    expect(recordSnapshot).toHaveBeenCalledWith(expect.objectContaining({ platform: 'TIKTOK' }));
  });

  it('asks which post typed-in views are for when there are several', async () => {
    const { service, recordSnapshot } = build({ posts: [YOUTUBE_POST, TIKTOK_POST] });

    await expect(
      service.recordManualViews('submission-1', 'brand-user', { views: 300 }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(recordSnapshot).not.toHaveBeenCalled();
  });

  it('refuses views for a platform the submission has no post on', async () => {
    const { service } = build();

    await expect(
      service.recordManualViews('submission-1', 'brand-user', { platform: 'X', views: 3 }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('counts views for an uploaded video on the campaign platform', async () => {
    const { service, recordSnapshot } = build({ isUpload: true, posts: [] });

    await service.recordManualViews('submission-1', 'brand-user', { views: 50 });

    expect(recordSnapshot).toHaveBeenCalledWith(expect.objectContaining({ platform: 'TIKTOK' }));
  });

  it('reads every post when syncing, and one failing does not stop the others', async () => {
    const { service, recordSnapshot, fetchForPost } = build({ posts: [YOUTUBE_POST, TIKTOK_POST] });
    fetchForPost
      .mockResolvedValueOnce({
        platform: 'YOUTUBE',
        metrics: { views: 900, likes: 0, comments: 0, shares: 0, capturedAt: new Date() },
      })
      .mockRejectedValueOnce(
        new MetricsUnavailableError('NEEDS_CREATOR_CONNECTION', 'Creator must connect TikTok.'),
      );

    const result = await service.syncSubmission('submission-1', 'brand-user');

    expect(fetchForPost).toHaveBeenCalledTimes(2);
    expect(recordSnapshot).toHaveBeenCalledTimes(1);
    expect(result.results.map((item) => [item.platform, item.outcome.status])).toEqual([
      ['YOUTUBE', 'RECORDED'],
      ['TIKTOK', 'UNAVAILABLE'],
    ]);
  });

  it("shows each post's latest reading, and zero for a post not read yet", async () => {
    const { service, latestByPlatformForCreator } = build({ posts: [YOUTUBE_POST, TIKTOK_POST] });
    const capturedAt = new Date('2026-11-01T00:00:00Z');
    latestByPlatformForCreator.mockResolvedValue(
      new Map([
        ['YOUTUBE', { views: 900, likes: 4, comments: 1, shares: 0, source: 'MANUAL', capturedAt }],
      ]),
    );

    const views = await service.getSubmissionViews('submission-1', 'brand-user');

    expect(views.posts).toEqual([
      {
        ...YOUTUBE_POST,
        views: 900,
        countedViews: 900,
        likes: 4,
        comments: 1,
        shares: 0,
        source: 'MANUAL',
        capturedAt,
      },
      {
        ...TIKTOK_POST,
        views: 0,
        countedViews: 0,
        likes: 0,
        comments: 0,
        shares: 0,
        source: null,
        capturedAt: null,
      },
    ]);
  });

  it('refuses typed-in views on a Clipping campaign', async () => {
    const { service, recordSnapshot } = build({}, { contentType: 'CLIPPING' });

    await expect(
      service.recordManualViews('submission-1', 'brand-user', { views: 10 }),
    ).rejects.toThrow('Clipping campaigns only count views read from the platform');
    expect(recordSnapshot).not.toHaveBeenCalled();
  });

  it('refuses typed-in views once the post is frozen', async () => {
    const { service, recordSnapshot } = build({}, { frozen: true });

    await expect(
      service.recordManualViews('submission-1', 'brand-user', { views: 10 }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(recordSnapshot).not.toHaveBeenCalled();
  });

  it('does not read a frozen post when syncing', async () => {
    const { service, fetchForPost } = build({}, { frozen: true });

    const { results } = await service.syncSubmission('submission-1', 'brand-user');

    expect(fetchForPost).not.toHaveBeenCalled();
    expect(results[0].outcome).toMatchObject({ status: 'UNAVAILABLE', reason: 'FROZEN' });
  });

  it('the scheduled pass freezes due posts and reads only posts whose read is due', async () => {
    const notDue = build({}, { due: false });
    await notDue.service.refreshAllLiveCampaigns(new Date('2026-12-13T00:00:00Z'));
    expect(notDue.metrics.freezeDuePosts).toHaveBeenCalled();
    expect(notDue.fetchForPost).not.toHaveBeenCalled();

    const due = build({}, { due: true });
    due.fetchForPost.mockResolvedValue({
      platform: 'YOUTUBE',
      metrics: { views: 5, likes: 0, comments: 0, shares: null, capturedAt: new Date() },
    });
    await due.service.refreshAllLiveCampaigns(new Date('2026-12-13T00:00:00Z'));
    expect(due.fetchForPost).toHaveBeenCalledTimes(1);
  });

  it('shows counted views next to raw views for the brand', async () => {
    const { service, latestByPlatformForCreator } = build();
    latestByPlatformForCreator.mockResolvedValue(
      new Map([
        [
          'YOUTUBE',
          {
            views: 1_000,
            countedViews: 700,
            likes: 1,
            comments: 0,
            shares: 0,
            source: 'PLATFORM_API',
          },
        ],
      ]),
    );

    const views = await service.getSubmissionViews('submission-1', 'brand-user');

    expect(views.posts[0]).toMatchObject({ views: 1_000, countedViews: 700 });
  });
});
