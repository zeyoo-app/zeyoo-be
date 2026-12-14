import { ApiAccessService } from './api-access.service';
import { ApiKeysService } from './api-keys.service';
import { sha256Hex } from '@platform/security/hashing';

describe('ApiKeysService', () => {
  let writeAccess: boolean;
  let created: Record<string, unknown> | null;
  let service: ApiKeysService;
  const memberships = {
    assertOwner: jest.fn().mockResolvedValue(undefined),
    ownerUserIds: jest.fn(),
  };
  const organizations = { isMember: jest.fn() };

  beforeEach(() => {
    writeAccess = false;
    created = null;
    const prisma = {
      apiKey: {
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn(({ data }: { data: Record<string, unknown> }) => {
          created = data;
          return Promise.resolve({ id: 'key-1', ...data });
        }),
      },
      apiAccessSettings: {
        findUnique: jest.fn(() => Promise.resolve({ writeAccess, enterpriseLimits: false })),
      },
    };
    service = new ApiKeysService(
      prisma as never,
      memberships as never,
      organizations as never,
      new ApiAccessService(prisma as never),
    );
  });

  it('issues a zk_live_ key, stores only its hash, and records who made it', async () => {
    const { plaintext } = await service.create('org-1', 'owner-1', 'CI', ['campaigns:read']);
    expect(plaintext).toMatch(/^zk_live_[0-9a-f]{12}_[A-Za-z0-9_-]+$/);
    expect(created).toMatchObject({
      keyHash: sha256Hex(plaintext),
      createdByUserId: 'owner-1',
      scopes: ['campaigns:read'],
    });
    expect(JSON.stringify(created)).not.toContain(plaintext.split('_').pop());
    expect(memberships.assertOwner).toHaveBeenCalledWith('org-1', 'owner-1');
  });

  it('refuses unknown scopes', async () => {
    await expect(service.create('org-1', 'o', 'CI', ['wallet:topup'])).rejects.toThrow(
      /Unknown scope/,
    );
  });

  it('refuses write and review scopes until staff enable write access', async () => {
    await expect(service.create('org-1', 'o', 'CI', ['campaigns:write'])).rejects.toMatchObject({
      response: { code: 'API_WRITE_ACCESS_REQUIRED' },
    });
    await expect(service.create('org-1', 'o', 'CI', ['submissions:review'])).rejects.toBeDefined();
    writeAccess = true;
    await expect(service.create('org-1', 'o', 'CI', ['campaigns:write'])).resolves.toBeDefined();
  });

  it('acts as the creator while a member, then as an owner', async () => {
    const apiKey = { organizationId: 'org-1', createdByUserId: 'u1' } as never;
    organizations.isMember.mockResolvedValueOnce(true);
    await expect(service.actingUserId(apiKey)).resolves.toBe('u1');
    organizations.isMember.mockResolvedValueOnce(false);
    memberships.ownerUserIds.mockResolvedValueOnce(['owner-9']);
    await expect(service.actingUserId(apiKey)).resolves.toBe('owner-9');
  });
});
