import { PolisSsoBroker, discoveryUrl } from './sso-broker';

function broker(values: Record<string, string | undefined> = {}): PolisSsoBroker {
  const env: Record<string, string | undefined> = {
    POLIS_URL: 'http://polis:5225',
    POLIS_EXTERNAL_URL: 'https://sso.zeyoo.app',
    POLIS_API_KEY: 'secret-key',
    POLIS_CLIENT_SECRET_VERIFIER: 'verifier',
    POLIS_PRODUCT: 'zeyoo',
    POLIS_SAML_AUDIENCE: 'https://saml.zeyoo.app',
    API_PUBLIC_URL: 'https://api.zeyoo.app',
    ...values,
  };
  return new PolisSsoBroker({ get: (key: string) => env[key] } as never);
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('PolisSsoBroker', () => {
  const fetchMock = jest.fn();
  beforeEach(() => {
    fetchMock.mockReset();
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  it('is off without an API key', () => {
    expect(broker({ POLIS_API_KEY: undefined }).isConfigured()).toBe(false);
    expect(broker().isConfigured()).toBe(true);
  });

  it('builds the authorize URL on the public address with tenant, product and PKCE', () => {
    const url = new URL(
      broker().authorizeUrl({
        tenant: 'org-1',
        redirectUri: 'https://api.zeyoo.app/v1/auth/sso/callback',
        state: 'st',
        codeChallenge: 'ch',
      }),
    );
    expect(url.origin + url.pathname).toBe('https://sso.zeyoo.app/api/oauth/authorize');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      tenant: 'org-1',
      product: 'zeyoo',
      state: 'st',
      code_challenge: 'ch',
      code_challenge_method: 'S256',
    });
  });

  it('replaces the connection, sending OIDC details to the private address', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    fetchMock.mockResolvedValueOnce(json({ clientID: 'cid-1' }));

    const id = await broker().saveConnection('org-1', {
      protocol: 'OIDC',
      issuer: 'https://login.microsoftonline.com/tenant/v2.0',
      clientId: 'app',
      clientSecret: 'shh',
    });

    expect(id).toBe('cid-1');
    expect(fetchMock.mock.calls[0][0]).toBe(
      'http://polis:5225/api/v1/sso?tenant=org-1&product=zeyoo',
    );
    const [url, init] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(url).toBe('http://polis:5225/api/v1/sso');
    expect((init.headers as Record<string, string>).Authorization).toBe('Api-Key secret-key');
    const form = init.body as URLSearchParams;
    expect(form.get('oidcDiscoveryUrl')).toBe(
      'https://login.microsoftonline.com/tenant/v2.0/.well-known/openid-configuration',
    );
    expect(form.get('redirectUrl')).toBe('["https://api.zeyoo.app/v1/auth/sso/callback"]');
  });

  it('exchanges the code and returns the profile from userinfo', async () => {
    fetchMock.mockResolvedValueOnce(json({ access_token: 'at' }));
    fetchMock.mockResolvedValueOnce(
      json({
        id: 'sub-1',
        email: 'Jane@Acme.com',
        firstName: 'Jane',
        requested: { tenant: 'org-1', product: 'zeyoo' },
      }),
    );

    const profile = await broker().exchange({ code: 'c', redirectUri: 'r', codeVerifier: 'v' });

    expect(profile).toEqual({
      subject: 'sub-1',
      email: 'jane@acme.com',
      firstName: 'Jane',
      lastName: null,
      tenant: 'org-1',
    });
    const tokenBody = (fetchMock.mock.calls[0][1] as RequestInit).body as URLSearchParams;
    expect(tokenBody.get('client_secret')).toBe('verifier');
    expect(tokenBody.get('code_verifier')).toBe('v');
  });

  it('rejects a profile for another product', async () => {
    fetchMock.mockResolvedValueOnce(json({ access_token: 'at' }));
    fetchMock.mockResolvedValueOnce(
      json({ id: 's', email: 'a@acme.com', requested: { tenant: 't', product: 'other' } }),
    );
    await expect(
      broker().exchange({ code: 'c', redirectUri: 'r', codeVerifier: 'v' }),
    ).rejects.toThrow();
  });

  it('derives OIDC discovery URLs', () => {
    expect(discoveryUrl('https://accounts.google.com/')).toBe(
      'https://accounts.google.com/.well-known/openid-configuration',
    );
  });
});
