import { BadRequestException, ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OrgRole, Prisma, User } from '@prisma/client';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { Env } from '@platform/config/env.schema';
import { PrismaService } from '@platform/database/prisma.service';
import { sha256Hex } from '@platform/security/hashing';
import { AuthTokens, TokenService } from '../services/token.service';
import { UserService } from '../services/user.service';
import { SsoBroker, SsoProfile } from './sso-broker';
import { SsoDirectory } from './sso-directory.service';
import { emailDomain } from './sso-domain';
import { SsoCallbackError, ssoNotAvailable } from './sso-errors';

/** A started sign-in must come back from the provider within this time. */
const LOGIN_TTL_MS = 10 * 60 * 1000;
/** The hand-off code the client spends is short-lived and single-use. */
const HANDOFF_TTL_MS = 2 * 60 * 1000;
/** Where a person lands when we cannot tell which client started the sign-in. */
const WEB_FALLBACK_PATH = '/sign-in';

export interface SsoDiscovery {
  /** Their email's domain belongs to an organization with SSO switched on. */
  sso: boolean;
  /** That organization requires SSO (owners still have the email-code fallback). */
  enforced: boolean;
}

/** The provider round trip failed in a way the person should be told about. */
class SsoCallbackFailure extends Error {
  constructor(readonly code: SsoCallbackError) {
    super(code);
  }
}

function base64UrlSha256(value: string): string {
  return createHash('sha256').update(value).digest('base64url');
}

function token(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * Enterprise SSO sign-in: home-realm discovery from the work email, the round trip
 * through Polis to the company's identity provider, just-in-time provisioning, and
 * a single-use hand-off to the client, which then gets ordinary session tokens.
 *
 *   client --start--> API --authorizeUrl--> browser -> Polis -> IdP
 *   IdP -> Polis -> API /callback --?code=handoff--> client --exchange--> tokens
 */
@Injectable()
export class SsoLoginService {
  private readonly logger = new Logger('SsoLogin');

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<Env, true>,
    private readonly broker: SsoBroker,
    private readonly directory: SsoDirectory,
    private readonly users: UserService,
    private readonly tokens: TokenService,
  ) {}

  /** Home-realm discovery. Answers per domain, never per account. */
  async discover(email: string): Promise<SsoDiscovery> {
    const sso = await this.directory.forEmail(email);
    return { sso: sso !== null, enforced: sso?.enforced ?? false };
  }

  async start(input: {
    email: string;
    redirectUri: string;
    codeChallenge: string;
  }): Promise<{ authorizeUrl: string }> {
    if (!this.isAllowedRedirect(input.redirectUri)) {
      throw new BadRequestException('This redirect address is not allowed.');
    }
    const sso = await this.directory.forEmail(input.email);
    if (!sso) {
      throw ssoNotAvailable();
    }

    const state = token();
    const brokerCodeVerifier = token();
    await this.prisma.ssoLogin.create({
      data: {
        organizationId: sso.organizationId,
        stateHash: sha256Hex(state),
        brokerCodeVerifier,
        clientCodeChallenge: input.codeChallenge,
        clientRedirectUri: input.redirectUri,
        email: input.email,
        expiresAt: new Date(Date.now() + LOGIN_TTL_MS),
      },
    });
    return {
      authorizeUrl: this.broker.authorizeUrl({
        tenant: sso.organizationId,
        redirectUri: this.callbackUrl(),
        state,
        codeChallenge: base64UrlSha256(brokerCodeVerifier),
      }),
    };
  }

  /**
   * Polis sends the browser here. Always answers with a redirect: to the client with
   * a hand-off code, or with an error code it can explain.
   */
  async callback(input: { code?: string; state?: string; error?: string }): Promise<string> {
    const login = input.state
      ? await this.prisma.ssoLogin.findUnique({ where: { stateHash: sha256Hex(input.state) } })
      : null;
    if (!login) {
      return this.webFallback('sso_expired');
    }
    if (login.completedAt || login.expiresAt.getTime() <= Date.now()) {
      return withQuery(login.clientRedirectUri, { error: 'sso_expired' });
    }
    if (input.error || !input.code) {
      this.logger.warn(`Provider returned an error for ${login.organizationId}: ${input.error}`);
      return withQuery(login.clientRedirectUri, { error: 'sso_failed' });
    }

    try {
      const profile = await this.broker.exchange({
        code: input.code,
        redirectUri: this.callbackUrl(),
        codeVerifier: login.brokerCodeVerifier,
      });
      const { user, isNewUser } = await this.provision(login.organizationId, profile);

      const handoff = token();
      // Claim the row atomically so a replayed callback cannot mint a second code.
      const claimed = await this.prisma.ssoLogin.updateMany({
        where: { id: login.id, completedAt: null },
        data: {
          completedAt: new Date(),
          handoffCodeHash: sha256Hex(handoff),
          userId: user.id,
          isNewUser,
          expiresAt: new Date(Date.now() + HANDOFF_TTL_MS),
        },
      });
      if (claimed.count !== 1) {
        return withQuery(login.clientRedirectUri, { error: 'sso_expired' });
      }
      return withQuery(login.clientRedirectUri, { code: handoff });
    } catch (error) {
      const code = error instanceof SsoCallbackFailure ? error.code : 'sso_failed';
      if (!(error instanceof SsoCallbackFailure)) {
        this.logger.warn(`SSO callback failed: ${(error as Error).message}`);
      }
      return withQuery(login.clientRedirectUri, { error: code });
    }
  }

  /** The client trades the hand-off code (plus its PKCE verifier) for a session. */
  async exchange(input: {
    code: string;
    codeVerifier: string;
  }): Promise<AuthTokens & { isNewUser: boolean }> {
    const invalid = new BadRequestException('This sign-in link is invalid or has expired.');
    const login = await this.prisma.ssoLogin.findUnique({
      where: { handoffCodeHash: sha256Hex(input.code) },
    });
    if (
      !login?.userId ||
      !login.completedAt ||
      login.consumedAt ||
      login.expiresAt.getTime() <= Date.now()
    ) {
      throw invalid;
    }
    const expected = Buffer.from(login.clientCodeChallenge);
    const actual = Buffer.from(base64UrlSha256(input.codeVerifier));
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
      throw invalid;
    }
    const spent = await this.prisma.ssoLogin.updateMany({
      where: { id: login.id, consumedAt: null },
      data: { consumedAt: new Date() },
    });
    if (spent.count !== 1) {
      throw invalid;
    }

    const user = await this.users.findById(login.userId);
    if (!user || user.status === 'SUSPENDED' || user.status === 'DELETED') {
      throw new ForbiddenException('This account is suspended.');
    }
    return { ...(await this.tokens.issueFor(user)), isNewUser: login.isNewUser };
  }

  /**
   * Just-in-time provisioning. The provider's email is trusted only when its domain
   * is one this organization verified; otherwise one company's IdP could sign in as
   * anyone. A first sign-in creates the brand account and joins the organization
   * with the owner's chosen default role.
   */
  async provision(
    organizationId: string,
    profile: SsoProfile,
  ): Promise<{ user: User; isNewUser: boolean }> {
    if (profile.tenant !== organizationId) {
      throw new SsoCallbackFailure('sso_failed');
    }
    const domain = emailDomain(profile.email);
    if (!domain || !(await this.directory.ownsVerifiedDomain(organizationId, domain))) {
      throw new SsoCallbackFailure('sso_domain_mismatch');
    }
    const settings = await this.prisma.organizationSso.findUnique({ where: { organizationId } });
    if (!settings?.enabled) {
      throw new SsoCallbackFailure('sso_failed');
    }

    let isNewUser = false;
    let user: User;
    const identity = await this.prisma.ssoIdentity.findUnique({
      where: { organizationId_subject: { organizationId, subject: profile.subject } },
      include: { user: true },
    });
    if (identity) {
      user = identity.user;
      await this.prisma.ssoIdentity.update({
        where: { id: identity.id },
        data: { lastSignInAt: new Date() },
      });
    } else {
      const existing = await this.users.findByEmail(profile.email);
      if (existing?.type === 'CREATOR') {
        throw new SsoCallbackFailure('sso_creator_account');
      }
      if (existing) {
        user = existing;
      } else {
        user = await this.createBrandUser(profile.email);
        isNewUser = true;
      }
      await this.prisma.ssoIdentity.upsert({
        where: { organizationId_subject: { organizationId, subject: profile.subject } },
        create: { organizationId, subject: profile.subject, userId: user.id },
        update: { lastSignInAt: new Date() },
      });
    }

    if (user.status === 'SUSPENDED' || user.status === 'DELETED') {
      throw new SsoCallbackFailure('sso_account_suspended');
    }
    if (!user.emailVerifiedAt && user.email === profile.email) {
      user = await this.users.markEmailVerified(user.id);
    }
    await this.ensureMembership(user.id, organizationId, settings.defaultRole);
    return { user, isNewUser };
  }

  private async ensureMembership(
    userId: string,
    organizationId: string,
    role: OrgRole,
  ): Promise<void> {
    await this.prisma.membership.upsert({
      where: { userId_organizationId: { userId, organizationId } },
      create: { userId, organizationId, role },
      // An existing member keeps the role the owner gave them.
      update: {},
    });
  }

  private async createBrandUser(email: string): Promise<User> {
    try {
      return await this.users.createWithEmail({ email, type: 'BRAND_USER' });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        const winner = await this.users.findByEmail(email);
        if (winner) {
          return winner;
        }
      }
      throw error;
    }
  }

  /** Web app pages, configured extra origins, and the app's deep-link prefixes. */
  isAllowedRedirect(uri: string): boolean {
    let url: URL;
    try {
      url = new URL(uri);
    } catch {
      return false;
    }
    const web = new URL(this.config.get('APP_WEB_URL', { infer: true }));
    if (url.origin === web.origin) {
      return true;
    }
    const extras = [
      ...this.config.get('SSO_ALLOWED_REDIRECTS', { infer: true }).split(','),
      ...this.config.get('CORS_ORIGINS', { infer: true }).split(','),
    ]
      .map((value) => value.trim())
      .filter((value) => value.length > 0);
    if (this.config.get('NODE_ENV', { infer: true }) !== 'production') {
      // Expo Go deep links during development.
      extras.push('exp://');
    }
    return extras.some((allowed) => {
      if (/^https?:\/\//.test(allowed)) {
        try {
          return url.origin === new URL(allowed).origin;
        } catch {
          return false;
        }
      }
      return uri.startsWith(allowed);
    });
  }

  private callbackUrl(): string {
    return `${this.config.get('API_PUBLIC_URL', { infer: true }).replace(/\/$/, '')}/v1/auth/sso/callback`;
  }

  private webFallback(error: SsoCallbackError): string {
    const base = this.config.get('APP_WEB_URL', { infer: true }).replace(/\/$/, '');
    return withQuery(`${base}${WEB_FALLBACK_PATH}`, { sso_error: error });
  }
}

/** Appends query parameters to a URL that may be a custom-scheme deep link. */
export function withQuery(uri: string, params: Record<string, string>): string {
  const query = new URLSearchParams(params).toString();
  const [base, hash] = uri.split('#', 2) as [string, string | undefined];
  const joined = `${base}${base.includes('?') ? '&' : '?'}${query}`;
  return hash === undefined ? joined : `${joined}#${hash}`;
}
