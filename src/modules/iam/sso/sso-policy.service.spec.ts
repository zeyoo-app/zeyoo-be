import { ForbiddenException } from '@nestjs/common';
import { SsoDirectory } from './sso-directory.service';
import { SsoPolicy } from './sso-policy.service';

const ORG = 'org-1';

function build(options: {
  enforced?: boolean;
  active?: boolean;
  role?: 'OWNER' | 'MEMBER';
  lookup?: object;
}) {
  const directory = {
    forEmail: jest.fn().mockResolvedValue(
      options.active === false
        ? null
        : {
            organizationId: ORG,
            organizationName: 'Acme',
            enforced: options.enforced ?? true,
            defaultRole: 'MEMBER',
          },
    ),
  };
  const prisma = {
    user: { findUnique: jest.fn().mockResolvedValue(options.lookup ?? null) },
    membership: {
      findUnique: jest.fn().mockResolvedValue(options.role ? { role: options.role } : null),
    },
  };
  return new SsoPolicy(prisma as never, directory as unknown as SsoDirectory);
}

const brandUser = { id: 'u1', type: 'BRAND_USER' as const };

async function errorOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (caught: unknown) => caught,
  );
}

describe('SsoPolicy (Enforce SSO)', () => {
  it('lets anyone through when the domain has no SSO', async () => {
    const policy = build({ active: false });
    await expect(
      policy.assertMaySignInWithoutSso({ email: 'a@acme.com', method: 'SOCIAL', user: brandUser }),
    ).resolves.toBeUndefined();
  });

  it('lets anyone through when SSO is set up but not enforced', async () => {
    const policy = build({ enforced: false });
    await expect(
      policy.assertMaySignInWithoutSso({
        email: 'a@acme.com',
        method: 'EMAIL_CODE',
        user: brandUser,
      }),
    ).resolves.toBeUndefined();
  });

  it('blocks email codes for a member once SSO is enforced', async () => {
    const policy = build({ role: 'MEMBER' });
    const error = await errorOf(
      policy.assertMaySignInWithoutSso({
        email: 'a@acme.com',
        method: 'EMAIL_CODE',
        user: brandUser,
      }),
    );
    expect(error).toBeInstanceOf(ForbiddenException);
    expect((error as ForbiddenException).getResponse()).toMatchObject({ code: 'SSO_REQUIRED' });
  });

  it('keeps the email-code fallback for an owner', async () => {
    const policy = build({ role: 'OWNER' });
    await expect(
      policy.assertMaySignInWithoutSso({
        email: 'boss@acme.com',
        method: 'EMAIL_CODE',
        user: brandUser,
      }),
    ).resolves.toBeUndefined();
  });

  it('blocks Google/Apple and phone sign-in even for an owner', async () => {
    const policy = build({ role: 'OWNER' });
    for (const method of ['SOCIAL', 'PHONE_CODE'] as const) {
      await expect(
        policy.assertMaySignInWithoutSso({ email: 'boss@acme.com', method, user: brandUser }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    }
  });

  it('never affects creators', async () => {
    const policy = build({});
    await expect(
      policy.assertMaySignInWithoutSso({
        email: 'maker@acme.com',
        method: 'SOCIAL',
        user: { id: 'c1', type: 'CREATOR' },
      }),
    ).resolves.toBeUndefined();
    await expect(
      policy.assertMaySignInWithoutSso({
        email: 'maker@acme.com',
        method: 'EMAIL_CODE',
        newUserType: 'CREATOR',
      }),
    ).resolves.toBeUndefined();
  });

  it('sends a new brand sign-up on the domain to SSO, but lets the code request through', async () => {
    const policy = build({});
    await expect(
      policy.assertMaySignInWithoutSso({ email: 'new@acme.com', method: 'EMAIL_CODE' }),
    ).resolves.toBeUndefined();
    await expect(
      policy.assertMaySignInWithoutSso({
        email: 'new@acme.com',
        method: 'EMAIL_CODE',
        newUserType: 'BRAND_USER',
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('looks the account up itself only when the domain enforces SSO', async () => {
    const policy = build({ role: 'MEMBER', lookup: brandUser });
    await expect(
      policy.assertMaySignInWithoutSso({ email: 'a@acme.com', method: 'EMAIL_CODE' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });
});
