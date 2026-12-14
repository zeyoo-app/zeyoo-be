import { ConfigService } from '@nestjs/config';
import { SsoLoginService, withQuery } from './sso-login.service';

const ORG = 'org-1';
const PROFILE = {
  subject: 'idp-123',
  email: 'jane@acme.com',
  firstName: 'Jane',
  lastName: 'Doe',
  tenant: ORG,
};

function config(values: Record<string, string>): ConfigService {
  const defaults: Record<string, string> = {
    APP_WEB_URL: 'https://zeyoo.app',
    SSO_ALLOWED_REDIRECTS: 'zeyoo://,https://admin.zeyoo.app',
    CORS_ORIGINS: '',
    NODE_ENV: 'production',
    API_PUBLIC_URL: 'https://api.zeyoo.app',
    ...values,
  };
  return { get: (key: string) => defaults[key] } as unknown as ConfigService;
}

function build(
  options: {
    identityUser?: object | null;
    byEmail?: object | null;
    ownsDomain?: boolean;
    enabled?: boolean;
  } = {},
) {
  const created = { id: 'new-user', email: PROFILE.email, type: 'BRAND_USER', status: 'ACTIVE' };
  const prisma = {
    organizationSso: {
      findUnique: jest
        .fn()
        .mockResolvedValue({ enabled: options.enabled ?? true, defaultRole: 'MEMBER' }),
    },
    ssoIdentity: {
      findUnique: jest
        .fn()
        .mockResolvedValue(
          options.identityUser ? { id: 'ident-1', user: options.identityUser } : null,
        ),
      update: jest.fn(),
      upsert: jest.fn(),
    },
    membership: { upsert: jest.fn() },
  };
  const directory = {
    ownsVerifiedDomain: jest.fn().mockResolvedValue(options.ownsDomain ?? true),
    forEmail: jest.fn(),
  };
  const users = {
    findByEmail: jest.fn().mockResolvedValue(options.byEmail ?? null),
    createWithEmail: jest.fn().mockResolvedValue(created),
    markEmailVerified: jest.fn().mockImplementation((id: string) => ({ id, emailVerifiedAt: 1 })),
    findById: jest.fn(),
  };
  const service = new SsoLoginService(
    prisma as never,
    config({}) as never,
    {} as never,
    directory as never,
    users as never,
    {} as never,
  );
  return { service, prisma, users, directory };
}

describe('SsoLoginService.provision (JIT)', () => {
  it('creates a brand account and joins the organization with the default role', async () => {
    const { service, prisma, users } = build();
    const result = await service.provision(ORG, PROFILE);

    expect(result.isNewUser).toBe(true);
    expect(users.createWithEmail).toHaveBeenCalledWith({
      email: 'jane@acme.com',
      type: 'BRAND_USER',
    });
    expect(prisma.ssoIdentity.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        create: { organizationId: ORG, subject: 'idp-123', userId: 'new-user' },
      }),
    );
    expect(prisma.membership.upsert).toHaveBeenCalledWith({
      where: { userId_organizationId: { userId: 'new-user', organizationId: ORG } },
      create: { userId: 'new-user', organizationId: ORG, role: 'MEMBER' },
      update: {},
    });
  });

  it('links an existing brand account with the same email instead of creating one', async () => {
    const existing = {
      id: 'u1',
      email: PROFILE.email,
      type: 'BRAND_USER',
      status: 'ACTIVE',
      emailVerifiedAt: new Date(),
    };
    const { service, users } = build({ byEmail: existing });
    const result = await service.provision(ORG, PROFILE);
    expect(result).toEqual({ user: existing, isNewUser: false });
    expect(users.createWithEmail).not.toHaveBeenCalled();
  });

  it('recognises a returning person by their provider id', async () => {
    const returning = {
      id: 'u2',
      email: PROFILE.email,
      type: 'BRAND_USER',
      status: 'ACTIVE',
      emailVerifiedAt: new Date(),
    };
    const { service, prisma, users } = build({ identityUser: returning });
    const result = await service.provision(ORG, PROFILE);
    expect(result.user).toBe(returning);
    expect(users.findByEmail).not.toHaveBeenCalled();
    expect(prisma.ssoIdentity.update).toHaveBeenCalled();
  });

  it("refuses an email outside the organization's verified domains", async () => {
    const { service, users } = build({ ownsDomain: false });
    await expect(service.provision(ORG, { ...PROFILE, email: 'ceo@other.com' })).rejects.toThrow(
      'sso_domain_mismatch',
    );
    expect(users.createWithEmail).not.toHaveBeenCalled();
  });

  it('refuses a profile issued for another organization', async () => {
    const { service } = build();
    await expect(service.provision(ORG, { ...PROFILE, tenant: 'org-2' })).rejects.toThrow(
      'sso_failed',
    );
  });

  it('never turns a creator account into a brand teammate', async () => {
    const { service, prisma } = build({
      byEmail: { id: 'c1', type: 'CREATOR', status: 'ACTIVE' },
    });
    await expect(service.provision(ORG, PROFILE)).rejects.toThrow('sso_creator_account');
    expect(prisma.membership.upsert).not.toHaveBeenCalled();
  });

  it('refuses a suspended account', async () => {
    const { service } = build({
      byEmail: { id: 'u3', type: 'BRAND_USER', status: 'SUSPENDED', email: PROFILE.email },
    });
    await expect(service.provision(ORG, PROFILE)).rejects.toThrow('sso_account_suspended');
  });
});

describe('SsoLoginService.isAllowedRedirect', () => {
  const { service } = build();

  it.each([
    ['https://zeyoo.app/sso/callback', true],
    ['https://admin.zeyoo.app/anything', true],
    ['zeyoo://sso-callback', true],
    ['https://evil.example/sso', false],
    ['https://zeyoo.app.evil.example/', false],
    ['exp://192.168.1.2:8081/--/sso-callback', false],
    ['not a url', false],
  ])('%s -> %s', (uri, allowed) => {
    expect(service.isAllowedRedirect(uri)).toBe(allowed);
  });
});

describe('withQuery', () => {
  it('appends to web URLs and deep links', () => {
    expect(withQuery('zeyoo://sso-callback', { code: 'a b' })).toBe(
      'zeyoo://sso-callback?code=a+b',
    );
    expect(withQuery('https://x.test/p?x=1#h', { error: 'sso_failed' })).toBe(
      'https://x.test/p?x=1&error=sso_failed#h',
    );
  });
});
