import {
  BadGatewayException,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Env } from '@platform/config/env.schema';

/** What the owner set up at their identity provider, in the shape the broker needs. */
export type SsoConnectionInput =
  | { protocol: 'SAML'; metadataUrl?: string; metadataXml?: string }
  | { protocol: 'OIDC'; issuer: string; clientId: string; clientSecret: string };

/** The person the identity provider vouched for, after the broker checked the response. */
export interface SsoProfile {
  /** Stable id at the provider (SAML NameID / OIDC sub). */
  subject: string;
  email: string;
  firstName: string | null;
  lastName: string | null;
  /** The organization (tenant) the sign-in was started for, as the broker saw it. */
  tenant: string;
}

/**
 * Port for the SAML/OIDC broker. Zeyoo never parses SAML or checks signatures
 * itself: the broker (Ory Polis) does, and exposes a plain OAuth 2.0 + PKCE flow.
 */
export abstract class SsoBroker {
  abstract isConfigured(): boolean;
  /** Creates or replaces the organization's connection; returns the broker's client id. */
  abstract saveConnection(tenant: string, input: SsoConnectionInput): Promise<string>;
  abstract deleteConnection(tenant: string): Promise<void>;
  /** The URL the person's browser is sent to; the broker forwards them to their IdP. */
  abstract authorizeUrl(input: {
    tenant: string;
    redirectUri: string;
    state: string;
    codeChallenge: string;
  }): string;
  /** Spends the broker's authorization code and returns the verified profile. */
  abstract exchange(input: {
    code: string;
    redirectUri: string;
    codeVerifier: string;
  }): Promise<SsoProfile>;
  /** URLs and identifiers the customer pastes into their IdP. */
  abstract serviceProviderDetails(): {
    acsUrl: string;
    entityId: string;
    oidcRedirectUrl: string;
  };
}

interface PolisConnection {
  clientID?: string;
}

interface PolisUserInfo {
  id?: string;
  email?: string;
  firstName?: string;
  lastName?: string;
  requested?: { tenant?: string; product?: string };
}

/**
 * Talks to a self-hosted Ory Polis (formerly BoxyHQ SAML Jackson) over its HTTP API.
 * Tenant = Zeyoo organization id, product = POLIS_PRODUCT.
 */
@Injectable()
export class PolisSsoBroker extends SsoBroker {
  private readonly logger = new Logger('PolisSsoBroker');

  constructor(private readonly config: ConfigService<Env, true>) {
    super();
  }

  isConfigured(): boolean {
    return Boolean(this.config.get('POLIS_API_KEY', { infer: true }));
  }

  async saveConnection(tenant: string, input: SsoConnectionInput): Promise<string> {
    // Polis keeps several connections per tenant; Zeyoo keeps one, so replace.
    await this.deleteConnection(tenant);

    const callback = this.callbackUrl();
    const form = new URLSearchParams({
      tenant,
      product: this.product(),
      name: tenant,
      defaultRedirectUrl: callback,
      redirectUrl: JSON.stringify([callback]),
    });
    if (input.protocol === 'SAML') {
      if (input.metadataXml) {
        form.set('rawMetadata', input.metadataXml);
      } else if (input.metadataUrl) {
        form.set('metadataUrl', input.metadataUrl);
      }
    } else {
      form.set('oidcDiscoveryUrl', discoveryUrl(input.issuer));
      form.set('oidcClientId', input.clientId);
      form.set('oidcClientSecret', input.clientSecret);
    }

    const response = await this.call('/api/v1/sso', { method: 'POST', body: form });
    if (!response.ok) {
      const detail = await this.errorMessage(response);
      // Polis rejects bad metadata or an unreachable discovery URL with 400.
      throw new BadGatewayException(
        `Your identity provider's details could not be saved: ${detail}`,
      );
    }
    const body = (await response.json()) as PolisConnection;
    if (!body.clientID) {
      throw new BadGatewayException('The SSO service did not return a connection id.');
    }
    return body.clientID;
  }

  async deleteConnection(tenant: string): Promise<void> {
    const query = new URLSearchParams({ tenant, product: this.product() });
    const response = await this.call(`/api/v1/sso?${query.toString()}`, { method: 'DELETE' });
    if (!response.ok && response.status !== 404) {
      throw new BadGatewayException(
        `The SSO service refused to remove the connection: ${await this.errorMessage(response)}`,
      );
    }
  }

  authorizeUrl(input: {
    tenant: string;
    redirectUri: string;
    state: string;
    codeChallenge: string;
  }): string {
    const query = new URLSearchParams({
      response_type: 'code',
      // With tenant + product the client id is a placeholder (Polis convention).
      client_id: 'dummy',
      tenant: input.tenant,
      product: this.product(),
      redirect_uri: input.redirectUri,
      state: input.state,
      code_challenge: input.codeChallenge,
      code_challenge_method: 'S256',
    });
    return `${this.externalUrl()}/api/oauth/authorize?${query.toString()}`;
  }

  async exchange(input: {
    code: string;
    redirectUri: string;
    codeVerifier: string;
  }): Promise<SsoProfile> {
    this.assertConfigured();
    const tokenResponse = await fetch(`${this.internalUrl()}/api/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: 'dummy',
        client_secret: this.config.get('POLIS_CLIENT_SECRET_VERIFIER', { infer: true }),
        code: input.code,
        redirect_uri: input.redirectUri,
        code_verifier: input.codeVerifier,
      }),
    });
    if (!tokenResponse.ok) {
      this.logger.warn(`Polis token exchange failed (${tokenResponse.status}).`);
      throw new UnauthorizedException('Single sign-on could not be completed.');
    }
    const { access_token: accessToken } = (await tokenResponse.json()) as {
      access_token?: string;
    };
    if (!accessToken) {
      throw new UnauthorizedException('Single sign-on could not be completed.');
    }

    const infoResponse = await fetch(`${this.internalUrl()}/api/oauth/userinfo`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!infoResponse.ok) {
      throw new UnauthorizedException('Single sign-on could not be completed.');
    }
    const info = (await infoResponse.json()) as PolisUserInfo;
    if (!info.id || !info.email || !info.requested?.tenant) {
      throw new UnauthorizedException('Your identity provider did not send an email address.');
    }
    if (info.requested.product && info.requested.product !== this.product()) {
      throw new UnauthorizedException('Single sign-on could not be completed.');
    }
    return {
      subject: info.id,
      email: info.email.trim().toLowerCase(),
      firstName: info.firstName ?? null,
      lastName: info.lastName ?? null,
      tenant: info.requested.tenant,
    };
  }

  serviceProviderDetails(): { acsUrl: string; entityId: string; oidcRedirectUrl: string } {
    return {
      acsUrl: `${this.externalUrl()}/api/oauth/saml`,
      entityId: this.config.get('POLIS_SAML_AUDIENCE', { infer: true }),
      oidcRedirectUrl: `${this.externalUrl()}/api/oauth/oidc`,
    };
  }

  private async call(path: string, init: RequestInit): Promise<Response> {
    this.assertConfigured();
    try {
      return await fetch(`${this.internalUrl()}${path}`, {
        ...init,
        headers: {
          Authorization: `Api-Key ${this.config.get('POLIS_API_KEY', { infer: true }) ?? ''}`,
          ...(init.body instanceof URLSearchParams
            ? { 'Content-Type': 'application/x-www-form-urlencoded' }
            : {}),
        },
      });
    } catch (error) {
      this.logger.error(`Polis is unreachable: ${(error as Error).message}`);
      throw new ServiceUnavailableException('The SSO service is unavailable. Try again shortly.');
    }
  }

  private async errorMessage(response: Response): Promise<string> {
    try {
      const body = (await response.json()) as { error?: { message?: string } | string };
      const message = typeof body.error === 'string' ? body.error : body.error?.message;
      return message ?? `status ${response.status}`;
    } catch {
      return `status ${response.status}`;
    }
  }

  private assertConfigured(): void {
    if (!this.isConfigured()) {
      throw new ServiceUnavailableException('Single sign-on is not configured on this server.');
    }
  }

  private callbackUrl(): string {
    return `${this.config.get('API_PUBLIC_URL', { infer: true }).replace(/\/$/, '')}/v1/auth/sso/callback`;
  }

  private product(): string {
    return this.config.get('POLIS_PRODUCT', { infer: true });
  }

  private internalUrl(): string {
    return this.config.get('POLIS_URL', { infer: true }).replace(/\/$/, '');
  }

  private externalUrl(): string {
    return (this.config.get('POLIS_EXTERNAL_URL', { infer: true }) ?? this.internalUrl()).replace(
      /\/$/,
      '',
    );
  }
}

/** OIDC discovery document location for an issuer. */
export function discoveryUrl(issuer: string): string {
  const trimmed = issuer.replace(/\/$/, '');
  return trimmed.endsWith('/.well-known/openid-configuration')
    ? trimmed
    : `${trimmed}/.well-known/openid-configuration`;
}
