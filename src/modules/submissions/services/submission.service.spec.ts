import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { Submission } from '@prisma/client';
import { PrismaService } from '@platform/database/prisma.service';
import { ApplicationService } from '@modules/applications/applications.public';
import { CampaignService } from '@modules/campaigns/campaigns.public';
import { CreatorProfileService } from '@modules/creators/creators.public';
import { OrganizationService } from '@modules/iam/iam.public';
import { UploadsService } from '@modules/media/media.public';
import { NotificationService } from '@modules/notifications/notifications.public';
import { SubmissionService } from './submission.service';

interface Mocks {
  findUnique: jest.Mock;
  create: jest.Mock;
  update: jest.Mock;
  joinBySubmitting: jest.Mock;
  assertOwnReadyVideo: jest.Mock;
  notify: jest.Mock;
}

const submitLink = { contentType: 'LINK' as const, contentUrl: 'https://example.com/post' };

function setup(existingSubmission: Submission | null): {
  service: SubmissionService;
  mocks: Mocks;
} {
  const mocks: Mocks = {
    findUnique: jest.fn().mockResolvedValue(existingSubmission),
    create: jest.fn(),
    update: jest.fn(),
    joinBySubmitting: jest.fn().mockResolvedValue(undefined),
    assertOwnReadyVideo: jest.fn().mockResolvedValue(undefined),
    notify: jest.fn().mockResolvedValue(undefined),
  };
  const prisma = {
    submission: {
      findUnique: mocks.findUnique,
      findFirst: mocks.findUnique,
      create: mocks.create, update: mocks.update },
    // Interactive transactions run against the same mock.
    $transaction: (run: (tx: unknown) => Promise<unknown>) => run(prisma),
  } as unknown as PrismaService;
  const campaigns = {
    requireCampaign: jest.fn().mockResolvedValue({
      id: 'campaign-1',
      title: 'Summer',
      organizationId: 'org-1',
      platform: 'TIKTOK',
      platforms: ['TIKTOK', 'INSTAGRAM'],
    }),
  } as unknown as CampaignService;
  const organizations = {
    memberUserIds: jest.fn().mockResolvedValue(['brand-owner']),
  } as unknown as OrganizationService;
  const applications = {
    joinBySubmitting: mocks.joinBySubmitting,
  } as unknown as ApplicationService;
  const profiles = {
    summariesByUserIds: jest
      .fn()
      .mockResolvedValue(new Map([['creator-1', { displayName: 'Ada' }]])),
  } as unknown as CreatorProfileService;
  return {
    service: new SubmissionService(
      prisma,
      campaigns,
      organizations,
      applications,
      profiles,
      { assertOwnReadyVideo: mocks.assertOwnReadyVideo } as unknown as UploadsService,
      { notify: mocks.notify } as unknown as NotificationService,
    ),
    mocks,
  };
}

function buildSubmission(overrides: Partial<Submission> = {}): Submission {
  return {
    id: 'submission-1',
    campaignId: 'campaign-1',
    creatorUserId: 'creator-1',
    slot: 0,
    status: 'NEEDS_CHANGES',
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

describe('SubmissionService.submit', () => {
  it('joins the creator to the campaign by submitting, passing on their terms acceptance', async () => {
    const { service, mocks } = setup(null);

    await service.submit('campaign-1', 'creator-1', { ...submitLink, acceptedTerms: true });

    expect(mocks.joinBySubmitting).toHaveBeenCalledWith('campaign-1', 'creator-1', true);
    expect(mocks.create).toHaveBeenCalled();
  });

  it('stores nothing when the creator may not join', async () => {
    const { service, mocks } = setup(null);
    mocks.joinBySubmitting.mockRejectedValue(new ForbiddenException('private'));

    await expect(service.submit('campaign-1', 'creator-1', submitLink)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(mocks.create).not.toHaveBeenCalled();
  });
});

describe('SubmissionService.submit with an upload', () => {
  const submitUpload = {
    contentType: 'UPLOAD' as const,
    contentUrl: 'https://cdn.test/videos/a.mp4',
  };

  it('checks the upload is a video the creator finished uploading', async () => {
    const { service, mocks } = setup(null);
    mocks.create.mockResolvedValue({ id: 'submission-1' });

    await service.submit('campaign-1', 'creator-1', submitUpload);

    expect(mocks.assertOwnReadyVideo).toHaveBeenCalledWith('creator-1', submitUpload.contentUrl);
  });

  it("refuses an upload that is not the creator's own finished video", async () => {
    const { service, mocks } = setup(null);
    mocks.assertOwnReadyVideo.mockRejectedValue(new Error('Upload the video first'));

    await expect(service.submit('campaign-1', 'creator-1', submitUpload)).rejects.toThrow(
      'Upload the video first',
    );
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('tells the brand team there is new content to review', async () => {
    const { service, mocks } = setup(null);
    mocks.create.mockResolvedValue({ id: 'submission-1' });

    await service.submit('campaign-1', 'creator-1', submitLink);

    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'brand-owner',
        type: 'SUBMISSION_RECEIVED',
        body: 'Ada submitted content to "Summer".',
      }),
    );
  });

  it('does not check links against uploads', async () => {
    const { service, mocks } = setup(null);
    mocks.create.mockResolvedValue({ id: 'submission-1' });

    await service.submit('campaign-1', 'creator-1', submitLink);

    expect(mocks.assertOwnReadyVideo).not.toHaveBeenCalled();
  });
});

describe('SubmissionService.resubmit', () => {
  it('rejects revising a submission the caller does not own', async () => {
    const { service } = setup(buildSubmission({ creatorUserId: 'someone-else' }));

    await expect(service.resubmit('submission-1', 'creator-1', submitLink)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it('rejects revising unless changes were requested', async () => {
    const { service } = setup(buildSubmission({ status: 'PENDING' }));

    await expect(service.resubmit('submission-1', 'creator-1', submitLink)).rejects.toBeInstanceOf(
      ConflictException,
    );
  });
});

describe('SubmissionService.listForCampaign', () => {
  const TIKTOK_POST = {
    platform: 'TIKTOK',
    url: 'https://www.tiktok.com/@creator/video/7234567890123456789',
  };
  const INSTAGRAM_POST = { platform: 'INSTAGRAM', url: 'https://www.instagram.com/reel/Abc123/' };

  function buildForListing(
    accounts: { platform: string; handle: string; verified: boolean }[],
    posts: { platform: string; url: string }[] = [TIKTOK_POST],
  ): SubmissionService {
    const revision = { contentType: 'LINK', contentUrl: posts[0].url, posts };
    const prisma = {
      submission: {
        findMany: jest
          .fn()
          .mockResolvedValue([
            { ...buildSubmission({ status: 'APPROVED' }), revisions: [revision] },
          ]),
      },
    };
    const campaigns = { requireCampaign: jest.fn().mockResolvedValue({ organizationId: 'org-1' }) };
    const organizations = { assertMember: jest.fn().mockResolvedValue(undefined) };
    const profiles = {
      summariesByUserIds: jest
        .fn()
        .mockResolvedValue(
          new Map([
            ['creator-1', { displayName: 'Ada', username: 'ada', avatarUrl: null, accounts }],
          ]),
        ),
    };
    return new SubmissionService(
      prisma as never,
      campaigns as never,
      organizations as never,
      {} as never,
      profiles as never,
      {} as never,
      {} as never,
    );
  }

  it('names the creator instead of exposing only their id', async () => {
    const service = buildForListing([]);

    const [submission] = await service.listForCampaign('campaign-1', 'brand-user');

    expect(submission.creator).toEqual({ displayName: 'Ada', username: 'ada', avatarUrl: null });
  });

  it('marks the post verified when the creator signed in to that platform', async () => {
    const service = buildForListing([{ platform: 'TIKTOK', handle: 'ada', verified: true }]);

    const [submission] = await service.listForCampaign('campaign-1', 'brand-user');

    expect(submission.accountVerified).toBe(true);
  });

  it('leaves the post unverified when the creator only typed a handle', async () => {
    const service = buildForListing([{ platform: 'TIKTOK', handle: 'ada', verified: false }]);

    const [submission] = await service.listForCampaign('campaign-1', 'brand-user');

    expect(submission.accountVerified).toBe(false);
  });

  it('leaves the post unverified when the verified account is on another platform', async () => {
    const service = buildForListing([{ platform: 'INSTAGRAM', handle: 'ada', verified: true }]);

    const [submission] = await service.listForCampaign('campaign-1', 'brand-user');

    expect(submission.accountVerified).toBe(false);
  });

  it('marks a multi-platform submission verified only when every post is verified', async () => {
    const service = buildForListing(
      [{ platform: 'TIKTOK', handle: 'ada', verified: true }],
      [TIKTOK_POST, INSTAGRAM_POST],
    );

    const [submission] = await service.listForCampaign('campaign-1', 'brand-user');

    expect(submission.accountVerified).toBe(false);
    expect(submission.verifiedPlatforms).toEqual(['TIKTOK']);
  });
});

describe('SubmissionService.submit with posts', () => {
  const tiktok = { platform: 'TIKTOK' as const, url: 'https://www.tiktok.com/@ada/video/123' };
  const instagram = { platform: 'INSTAGRAM' as const, url: 'https://www.instagram.com/reel/Ab1/' };

  function revisionCreated(mocks: Mocks): {
    contentUrl: string;
    posts: { create: { platform: string; url: string }[] };
  } {
    return mocks.create.mock.calls[0][0].data.revisions.create;
  }

  it('stores one post per platform and keeps the first as the content link', async () => {
    const { service, mocks } = setup(null);

    await service.submit('campaign-1', 'creator-1', {
      contentType: 'LINK',
      posts: [tiktok, instagram],
    });

    const revision = revisionCreated(mocks);
    expect(revision.posts.create).toEqual([tiktok, instagram]);
    expect(revision.contentUrl).toBe(tiktok.url);
  });

  it('files a single legacy link under the platform it belongs to', async () => {
    const { service, mocks } = setup(null);

    await service.submit('campaign-1', 'creator-1', {
      contentType: 'LINK',
      contentUrl: instagram.url,
    });

    expect(revisionCreated(mocks).posts.create).toEqual([instagram]);
  });

  it("refuses a platform the campaign doesn't include", async () => {
    const { service, mocks } = setup(null);

    await expect(
      service.submit('campaign-1', 'creator-1', {
        contentType: 'LINK',
        posts: [{ platform: 'YOUTUBE', url: 'https://www.youtube.com/shorts/dQw4w9WgXcQ' }],
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('refuses a link filed under the wrong platform', async () => {
    const { service } = setup(null);

    await expect(
      service.submit('campaign-1', 'creator-1', {
        contentType: 'LINK',
        posts: [{ platform: 'TIKTOK', url: instagram.url }],
      }),
    ).rejects.toThrow('The TikTok link is a post on Instagram.');
  });

  it("accepts a short link it can't read, on the creator's word", async () => {
    const { service, mocks } = setup(null);
    const shortLink = { platform: 'TIKTOK' as const, url: 'https://vm.tiktok.com/ZMabc/' };

    await service.submit('campaign-1', 'creator-1', { contentType: 'LINK', posts: [shortLink] });

    expect(revisionCreated(mocks).posts.create).toEqual([shortLink]);
  });
});
