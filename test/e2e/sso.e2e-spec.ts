process.env.NODE_ENV = 'test';
process.env.DATABASE_URL =
  process.env.E2E_DATABASE_URL ?? 'postgresql://zeyoo@127.0.0.1:5544/zeyoo?schema=public';
process.env.REDIS_URL = 'redis://localhost:6379';
process.env.JWT_ACCESS_SECRET = 'e2e-access-secret-value';
process.env.JWT_REFRESH_SECRET = 'e2e-refresh-secret-value';
process.env.STRIPE_SECRET_KEY = 'sk_test_dummy';
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_dummy';
process.env.APP_WEB_URL = 'http://localhost:3000';
process.env.API_PUBLIC_URL = 'http://api.e2e.test';
process.env.SSO_ALLOWED_REDIRECTS = 'zeyoo://';
process.env.R2_ACCOUNT_ID = 'e2e-account';
process.env.R2_ACCESS_KEY_ID = 'e2e-key';
process.env.R2_SECRET_ACCESS_KEY = 'e2e-secret';
process.env.R2_BUCKET = 'e2e-bucket';
process.env.PUBLIC_ASSET_BASE_URL = 'https://cdn.e2e.test';

import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { createHash, randomBytes } from 'node:crypto';
import { ZodValidationPipe } from 'nestjs-zod';
import request from 'supertest';
import { AppModule } from '../../src/app.module';
import { DnsTxtResolver } from '../../src/modules/iam/sso/dns-txt-resolver';
import { SsoBroker, SsoConnectionInput, SsoProfile } from '../../src/modules/iam/sso/sso-broker';
import { PrismaService } from '../../src/platform/database/prisma.service';
import { AllExceptionsFilter } from '../../src/platform/http/all-exceptions.filter';
import { Mailer } from '../../src/platform/mail';

const sentCodes = new Map<string, string>();
const fakeMailer = {
  sendSignInCode: jest.fn().mockImplementation((to: string, code: string) => {
    sentCodes.set(to, code);
    return Promise.resolve();
  }),
  sendNotification: jest.fn().mockResolvedValue(undefined),
};

/** DNS as the owner has (or has not yet) published it. */
const txtRecords = new Map<string, string[]>();
const fakeDns: DnsTxtResolver = {
  resolveTxt: (name: string) => Promise.resolve(txtRecords.get(name) ?? []),
};

/**
 * Stands in for Ory Polis and the company's identity provider. `authorizeUrl`
 * remembers the sign-in it was asked to start; the test then "signs in at the IdP"
 * by choosing which profile the broker hands back for that code.
 */
class FakePolis extends SsoBroker {
  connections = new Map<string, SsoConnectionInput>();
  private readonly pending = new Map<string, { tenant: string; challenge: string }>();
  private readonly issued = new Map<string, SsoProfile>();
  lastState = '';
  lastTenant = '';

  isConfigured(): boolean {
    return true;
  }
  saveConnection(tenant: string, input: SsoConnectionInput): Promise<string> {
    this.connections.set(tenant, input);
    return Promise.resolve(`polis-${tenant}`);
  }
  deleteConnection(tenant: string): Promise<void> {
    this.connections.delete(tenant);
    return Promise.resolve();
  }
  authorizeUrl(input: { tenant: string; state: string; codeChallenge: string }): string {
    this.pending.set(input.state, { tenant: input.tenant, challenge: input.codeChallenge });
    this.lastState = input.state;
    this.lastTenant = input.tenant;
    return `https://polis.e2e.test/api/oauth/authorize?state=${input.state}`;
  }
  /** The IdP vouches for this person; returns the code Polis would send back. */
  idpSignsIn(profile: Omit<SsoProfile, 'tenant'> & { tenant?: string }): string {
    const code = randomBytes(8).toString('hex');
    this.issued.set(code, {
      tenant: profile.tenant ?? this.lastTenant,
      ...profile,
    } as SsoProfile);
    return code;
  }
  exchange(input: { code: string; codeVerifier: string }): Promise<SsoProfile> {
    const profile = this.issued.get(input.code);
    if (!profile) {
      return Promise.reject(new Error('unknown code'));
    }
    this.issued.delete(input.code);
    return Promise.resolve(profile);
  }
  serviceProviderDetails(): { acsUrl: string; entityId: string; oidcRedirectUrl: string } {
    return {
      acsUrl: 'https://polis.e2e.test/api/oauth/saml',
      entityId: 'https://saml.e2e.test',
      oidcRedirectUrl: 'https://polis.e2e.test/api/oauth/oidc',
    };
  }
}

const pkce = (): { verifier: string; challenge: string } => {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
};

describe('Enterprise SSO (e2e)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let http: () => request.SuperTest<request.Test>;
  const polis = new FakePolis();

  const runId = Date.now();
  const domain = `acme-${runId}.test`;
  const owner = { email: `owner@${domain}`, token: '', userId: '' };
  let organizationId = '';
  let domainId = '';

  const auth = (token: string): Record<string, string> => ({ Authorization: `Bearer ${token}` });

  /** Asks for a code, forgetting earlier sends so the resend cooldown never interferes. */
  const requestCode = async (email: string): Promise<request.Response> => {
    await prisma.emailVerificationCode.deleteMany({ where: { email } });
    return http().post('/v1/auth/email/code').send({ email });
  };

  const signInWithCode = async (
    email: string,
    userType?: 'BRAND_USER' | 'CREATOR',
  ): Promise<request.Response> => {
    expect((await requestCode(email)).status).toBe(200);
    return http()
      .post('/v1/auth/email/code/verify')
      .send({ email, code: sentCodes.get(email), userType });
  };

  let staffToken = '';
  const staff = async (): Promise<string> => {
    if (staffToken) {
      return staffToken;
    }
    const email = `sso-staff-${runId}@test.dev`;
    await prisma.staffAccount.create({ data: { email, role: 'SUPER_ADMIN' } });
    await http().post('/v1/admin/auth/code').send({ email }).expect(200);
    const session = await http()
      .post('/v1/admin/auth/code/verify')
      .send({ email, code: sentCodes.get(email) })
      .expect(200);
    staffToken = session.body.accessToken as string;
    return staffToken;
  };

  /** Runs the whole browser round trip and returns the client's landing URL. */
  const ssoRoundTrip = async (
    email: string,
    profile: Partial<SsoProfile> & { subject: string },
    redirectUri = 'zeyoo://sso-callback',
  ): Promise<{ landing: URL; verifier: string }> => {
    const { verifier, challenge } = pkce();
    const started = await http()
      .post('/v1/auth/sso/start')
      .send({ email, redirectUri, codeChallenge: challenge })
      .expect(200);
    expect(started.body.authorizeUrl).toContain('https://polis.e2e.test/');
    const code = polis.idpSignsIn({
      email,
      firstName: null,
      lastName: null,
      ...profile,
    });
    const callback = await http()
      .get('/v1/auth/sso/callback')
      .query({ code, state: polis.lastState })
      .expect(302);
    return { landing: new URL(callback.headers.location as string), verifier };
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(Mailer)
      .useValue(fakeMailer)
      .overrideProvider(SsoBroker)
      .useValue(polis)
      .overrideProvider(DnsTxtResolver)
      .useValue(fakeDns)
      .compile();
    app = moduleRef.createNestApplication<NestExpressApplication>({ rawBody: true });
    app.setGlobalPrefix('v1');
    app.useGlobalPipes(new ZodValidationPipe());
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.listen(0, '127.0.0.1');
    prisma = app.get(PrismaService);
    http = () => request(app.getHttpServer()) as unknown as request.SuperTest<request.Test>;

    const signedIn = await signInWithCode(owner.email, 'BRAND_USER');
    owner.token = signedIn.body.accessToken as string;
    owner.userId = (await http().get('/v1/me').set(auth(owner.token))).body.id as string;
    organizationId = (
      await http()
        .post('/v1/organizations')
        .set(auth(owner.token))
        .send({ name: `Acme ${runId}` })
        .expect(201)
    ).body.id as string;
  });

  afterAll(async () => {
    await app.close();
  });

  it('is off until staff switch it on for the organization', async () => {
    const view = await http()
      .get(`/v1/organizations/${organizationId}/sso`)
      .set(auth(owner.token))
      .expect(200);
    expect(view.body).toMatchObject({ enabled: false, connection: null, domains: [] });

    await http()
      .post(`/v1/organizations/${organizationId}/sso/domains`)
      .set(auth(owner.token))
      .send({ domain })
      .expect(403);

    // A brand user cannot flip the staff switch.
    await http()
      .put(`/v1/admin/organizations/${organizationId}/sso`)
      .set(auth(owner.token))
      .send({ enabled: true })
      .expect(403);

    const enabled = await http()
      .put(`/v1/admin/organizations/${organizationId}/sso`)
      .set(auth(await staff()))
      .send({ enabled: true })
      .expect(200);
    expect(enabled.body.enabled).toBe(true);

    const orgs = await http()
      .get('/v1/admin/organizations')
      .set(auth(await staff()));
    const row = (orgs.body.items as { id: string; ssoEnabled: boolean }[]).find(
      (item) => item.id === organizationId,
    );
    expect(row?.ssoEnabled).toBe(true);
  });

  it('verifies a domain with a DNS TXT record, checked on demand', async () => {
    const added = await http()
      .post(`/v1/organizations/${organizationId}/sso/domains`)
      .set(auth(owner.token))
      .send({ domain: `https://${domain.toUpperCase()}/` })
      .expect(201);
    const claim = added.body.domains[0];
    domainId = claim.id;
    expect(claim).toMatchObject({ domain, verified: false, txtRecordName: domain });
    expect(claim.txtRecordValue).toMatch(/^zeyoo-verification=[0-9a-f]{32}$/);

    // Not published yet: the check is recorded but the domain stays unverified.
    const early = await http()
      .post(`/v1/organizations/${organizationId}/sso/domains/${domainId}/verify`)
      .set(auth(owner.token))
      .expect(200);
    expect(early.body.domains[0]).toMatchObject({ verified: false });
    expect(early.body.domains[0].lastCheckedAt).not.toBeNull();

    txtRecords.set(domain, ['google-site-verification=abc', claim.txtRecordValue]);
    const verified = await http()
      .post(`/v1/organizations/${organizationId}/sso/domains/${domainId}/verify`)
      .set(auth(owner.token))
      .expect(200);
    expect(verified.body.domains[0].verified).toBe(true);
  });

  it('will not let a second organization claim a verified domain', async () => {
    const rival = await signInWithCode(`rival-${runId}@other-${runId}.test`, 'BRAND_USER');
    const rivalToken = rival.body.accessToken as string;
    const rivalOrg = (
      await http()
        .post('/v1/organizations')
        .set(auth(rivalToken))
        .send({ name: `Rival ${runId}` })
        .expect(201)
    ).body.id as string;
    await http()
      .put(`/v1/admin/organizations/${rivalOrg}/sso`)
      .set(auth(await staff()))
      .send({ enabled: true })
      .expect(200);
    await http()
      .post(`/v1/organizations/${rivalOrg}/sso/domains`)
      .set(auth(rivalToken))
      .send({ domain })
      .expect(409);
  });

  it('finds no SSO for the domain until a provider is connected', async () => {
    const discovered = await http()
      .post('/v1/auth/sso/discover')
      .send({ email: `someone@${domain}` })
      .expect(200);
    expect(discovered.body).toEqual({ sso: false, enforced: false });
  });

  it('connects an identity provider (SAML metadata URL)', async () => {
    await http()
      .put(`/v1/organizations/${organizationId}/sso/connection`)
      .set(auth(owner.token))
      .send({ protocol: 'SAML', providerKind: 'OKTA' })
      .expect(400);

    const saved = await http()
      .put(`/v1/organizations/${organizationId}/sso/connection`)
      .set(auth(owner.token))
      .send({
        protocol: 'SAML',
        providerKind: 'OKTA',
        metadataUrl: 'https://acme.okta.com/app/abc/sso/saml/metadata',
      })
      .expect(200);
    expect(saved.body.connection).toMatchObject({
      protocol: 'SAML',
      providerKind: 'OKTA',
      samlMetadataUrl: 'https://acme.okta.com/app/abc/sso/saml/metadata',
    });
    expect(saved.body.serviceProvider.acsUrl).toBe('https://polis.e2e.test/api/oauth/saml');
    expect(polis.connections.get(organizationId)).toMatchObject({ protocol: 'SAML' });
  });

  it('discovers SSO from the work email domain (home realm discovery)', async () => {
    const discovered = await http()
      .post('/v1/auth/sso/discover')
      .send({ email: `Someone@${domain.toUpperCase()}` })
      .expect(200);
    expect(discovered.body).toEqual({ sso: true, enforced: false });

    const other = await http()
      .post('/v1/auth/sso/discover')
      .send({ email: 'someone@gmail.com' })
      .expect(200);
    expect(other.body.sso).toBe(false);

    await http()
      .post('/v1/auth/sso/start')
      .send({
        email: 'someone@gmail.com',
        redirectUri: 'zeyoo://sso-callback',
        codeChallenge: pkce().challenge,
      })
      .expect(404);
  });

  it('refuses a redirect address that is not on the allow-list', async () => {
    await http()
      .post('/v1/auth/sso/start')
      .send({
        email: `x@${domain}`,
        redirectUri: 'https://evil.example/steal',
        codeChallenge: pkce().challenge,
      })
      .expect(400);
  });

  let janeUserId = '';
  it('signs in a first-time person and joins them with the default role (JIT)', async () => {
    const email = `jane@${domain}`;
    const { landing, verifier } = await ssoRoundTrip(email, { subject: 'okta-jane' });
    expect(landing.protocol).toBe('zeyoo:');
    const code = landing.searchParams.get('code');
    expect(code).toBeTruthy();

    // The hand-off code is useless without the client's PKCE verifier…
    await http()
      .post('/v1/auth/sso/exchange')
      .send({ code, codeVerifier: pkce().verifier })
      .expect(400);
    // …and spends once with it.
    const session = await http()
      .post('/v1/auth/sso/exchange')
      .send({ code, codeVerifier: verifier })
      .expect(200);
    expect(session.body).toMatchObject({ tokenType: 'Bearer', isNewUser: true });
    await http().post('/v1/auth/sso/exchange').send({ code, codeVerifier: verifier }).expect(400);

    const me = await http()
      .get('/v1/me')
      .set(auth(session.body.accessToken as string));
    expect(me.body).toMatchObject({ email, type: 'BRAND_USER' });
    janeUserId = me.body.id as string;

    const membership = await prisma.membership.findUniqueOrThrow({
      where: { userId_organizationId: { userId: janeUserId, organizationId } },
    });
    expect(membership.role).toBe('MEMBER');

    // The session refreshes like any other.
    await http()
      .post('/v1/auth/refresh')
      .send({ refreshToken: session.body.refreshToken })
      .expect(200);
  });

  it('recognises a returning person and does not create a second account', async () => {
    const { landing, verifier } = await ssoRoundTrip(`jane@${domain}`, { subject: 'okta-jane' });
    const session = await http()
      .post('/v1/auth/sso/exchange')
      .send({ code: landing.searchParams.get('code'), codeVerifier: verifier })
      .expect(200);
    expect(session.body.isNewUser).toBe(false);
    expect(await prisma.ssoIdentity.count({ where: { organizationId } })).toBe(1);
  });

  it('uses the role the owner chose for later joiners', async () => {
    await http()
      .patch(`/v1/organizations/${organizationId}/sso`)
      .set(auth(owner.token))
      .send({ defaultRole: 'OWNER' })
      .expect(200);
    const { landing, verifier } = await ssoRoundTrip(`lead@${domain}`, { subject: 'okta-lead' });
    const session = await http()
      .post('/v1/auth/sso/exchange')
      .send({ code: landing.searchParams.get('code'), codeVerifier: verifier })
      .expect(200);
    const me = await http()
      .get('/v1/me')
      .set(auth(session.body.accessToken as string));
    const membership = await prisma.membership.findUniqueOrThrow({
      where: { userId_organizationId: { userId: me.body.id as string, organizationId } },
    });
    expect(membership.role).toBe('OWNER');
    await http()
      .patch(`/v1/organizations/${organizationId}/sso`)
      .set(auth(owner.token))
      .send({ defaultRole: 'MEMBER' })
      .expect(200);
  });

  it("refuses an IdP that vouches for an email outside the organization's domains", async () => {
    const { landing } = await ssoRoundTrip(`jane@${domain}`, {
      subject: 'okta-mallory',
      email: 'victim@gmail.com',
    });
    expect(landing.searchParams.get('error')).toBe('sso_domain_mismatch');
    expect(landing.searchParams.get('code')).toBeNull();
  });

  it('does not turn a creator account on the domain into a teammate', async () => {
    const creatorEmail = `maker@${domain}`;
    await signInWithCode(creatorEmail, 'CREATOR').then((res) => expect(res.status).toBe(200));
    const { landing } = await ssoRoundTrip(creatorEmail, { subject: 'okta-maker' });
    expect(landing.searchParams.get('error')).toBe('sso_creator_account');
  });

  it('rejects a replayed or unknown state', async () => {
    const response = await http()
      .get('/v1/auth/sso/callback')
      .query({ code: 'x', state: 'never-issued' })
      .expect(302);
    expect(response.headers.location).toBe('http://localhost:3000/sign-in/sso?error=sso_expired');
  });

  describe('Enforce SSO', () => {
    beforeAll(async () => {
      await http()
        .patch(`/v1/organizations/${organizationId}/sso`)
        .set(auth(owner.token))
        .send({ enforced: true })
        .expect(200);
      const discovered = await http()
        .post('/v1/auth/sso/discover')
        .send({ email: `x@${domain}` })
        .expect(200);
      expect(discovered.body).toEqual({ sso: true, enforced: true });
    });

    it('blocks email codes for members', async () => {
      const response = await requestCode(`jane@${domain}`);
      expect(response.status).toBe(403);
      expect(response.body.code).toBe('SSO_REQUIRED');
    });

    it('blocks creating a brand account on the domain without SSO', async () => {
      const email = `newbie@${domain}`;
      expect((await requestCode(email)).status).toBe(200);
      const response = await http()
        .post('/v1/auth/email/code/verify')
        .send({ email, code: sentCodes.get(email), userType: 'BRAND_USER' })
        .expect(403);
      expect(response.body.code).toBe('SSO_REQUIRED');
    });

    it('blocks Google sign-in for members', async () => {
      // Without configured client ids the verifier trusts the decoded token (dev/test only).
      const claims = {
        iss: 'https://accounts.google.com',
        sub: `g-${runId}`,
        email: `jane@${domain}`,
        email_verified: true,
        exp: Math.floor(Date.now() / 1000) + 600,
      };
      const idToken = [
        Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64url'),
        Buffer.from(JSON.stringify(claims)).toString('base64url'),
        'sig',
      ].join('.');
      const response = await http().post('/v1/auth/oauth/google').send({ idToken }).expect(403);
      expect(response.body.code).toBe('SSO_REQUIRED');
      expect(await prisma.oAuthIdentity.count({ where: { userId: janeUserId } })).toBe(0);
    });

    it('keeps the email-code fallback for the owner', async () => {
      const response = await signInWithCode(owner.email);
      expect(response.status).toBe(200);
    });

    it('still lets creators on the domain sign in with a code', async () => {
      const response = await signInWithCode(`maker@${domain}`);
      expect(response.status).toBe(200);
    });

    it('still signs members in through SSO', async () => {
      const { landing, verifier } = await ssoRoundTrip(
        `jane@${domain}`,
        { subject: 'okta-jane' },
        'http://localhost:3000/sso/callback',
      );
      expect(landing.origin).toBe('http://localhost:3000');
      await http()
        .post('/v1/auth/sso/exchange')
        .send({ code: landing.searchParams.get('code'), codeVerifier: verifier })
        .expect(200);
    });

    it('lifts enforcement when staff switch SSO off', async () => {
      await http()
        .put(`/v1/admin/organizations/${organizationId}/sso`)
        .set(auth(await staff()))
        .send({ enabled: false })
        .expect(200);
      expect((await requestCode(`jane@${domain}`)).status).toBe(200);
    });
  });
});
