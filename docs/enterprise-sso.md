# Enterprise single sign-on (SAML and OIDC)

Brand organizations can make their team sign in through their company's identity
provider (Microsoft Entra ID, Google Workspace, Okta, or any SAML 2.0 / OIDC
provider). Creators and Zeyoo staff are not affected: the back-office sign-in stays
as it is.

## Why Ory Polis, as a separate service

Zeyoo does not parse SAML or check XML signatures itself; mistakes there are a
well-known cause of account takeovers. Ory Polis (formerly BoxyHQ SAML Jackson) does
that and exposes a plain OAuth 2.0 + PKCE flow to the API.

Polis runs as its **own service** rather than the `@boxyhq/saml-jackson` library
inside the API, because:

- the XML/crypto stack (xml-crypto, xmldom, node-forge) and Polis's own database
  layer stay out of the API process and its dependency tree;
- Polis upgrades (security fixes in SAML handling) ship as an image bump, without
  rebuilding or retesting the API;
- the service comes with an admin UI for support to inspect a customer's connection;
- Ory documents and supports the service deployment; the embedded library is the
  older BoxyHQ path.

The cost is one more small service to host. The API talks to it through the
`SsoBroker` port (`src/modules/iam/sso/sso-broker.ts`); tests swap in a fake.

## How it fits together

```
client ──POST /v1/auth/sso/start──▶ API ──authorizeUrl──▶ browser
browser ─▶ Polis /api/oauth/authorize ─▶ company IdP ─▶ Polis (ACS / OIDC redirect)
Polis ─▶ API GET /v1/auth/sso/callback ─(code exchanged with Polis + PKCE)─▶
API ─302 ?code=<single-use hand-off>─▶ web page or zeyoo:// deep link
client ──POST /v1/auth/sso/exchange (code + PKCE verifier)──▶ session tokens
```

- **Tenant** in Polis = the Zeyoo organization id; **product** = `POLIS_PRODUCT`.
- **Domain verification**: owner adds `acme.com`, publishes a TXT record
  `zeyoo-verification=<token>` on it, and clicks *Check now*. A domain can be
  verified by one organization only; public mailbox domains are refused.
- **Discovery** (`POST /v1/auth/sso/discover`) answers per domain, never per account.
- **JIT provisioning**: the first SSO sign-in creates a brand account and joins the
  organization with the owner's default role (Member unless changed). The IdP's email
  is trusted only if its domain is one the organization verified.
- **Enforce SSO**: brand users on the verified domains cannot use email codes, phone
  codes or Google/Apple. Owners keep the **email-code** fallback. Creators are never
  blocked.
- **Gating**: staff switch SSO on per organization in the back office
  (`PUT /v1/admin/organizations/:id/sso`), off by default, until plan tiers exist.
- **Leaving the company**: when the IdP disables someone, their next SSO sign-in
  fails. Existing sessions run until their refresh token expires. SCIM is a later step.

## Local development

```bash
docker compose -f docker/docker-compose.dev.yml up -d   # postgres, redis, polis
```

On an existing Postgres volume, create Polis's database once:

```bash
docker compose -f docker/docker-compose.dev.yml exec postgres createdb -U zeyoo polis
```

Then in the API `.env`:

```
POLIS_URL=http://localhost:5225
POLIS_API_KEY=dev-polis-api-key
POLIS_CLIENT_SECRET_VERIFIER=dev-polis-verifier
POLIS_SAML_AUDIENCE=https://saml.zeyoo.local
API_PUBLIC_URL=http://localhost:3000
SSO_ALLOWED_REDIRECTS=zeyoo://
```

To try a full SAML round trip without a real company, use the free mock IdP at
<https://mocksaml.com> (its metadata URL is `https://mocksaml.com/api/saml/metadata`)
with a domain you can publish a TXT record on, or mark a domain verified directly in
your local database.

## Deploying Ory Polis on Render

1. **Database.** Create a Render PostgreSQL database for Polis (or a separate
   database `polis` on the existing instance: `CREATE DATABASE polis;`). Do not share
   Zeyoo's own database schema.
2. **Service.** New → Web Service → *Deploy an existing image* →
   `boxyhq/jackson:<pinned version>` (pick the current release tag from Docker Hub;
   avoid `latest`). Instance: Starter is enough to begin. Port: `5225`. Health check
   path: `/api/health`.
3. **Custom domain.** Attach `sso.zeyoo.app` (or similar). Customers paste URLs on
   this host into their IdP, so choose it once and keep it.
4. **Environment variables** on the Polis service (generate secrets with
   `openssl rand -base64 32`):

   | Variable | Value |
   |---|---|
   | `API_KEYS` | a long random key (same as the API's `POLIS_API_KEY`) |
   | `DB_ENGINE` | `sql` |
   | `DB_TYPE` | `postgres` |
   | `DB_URL` | the Polis database's internal connection string |
   | `DB_ENCRYPTION_KEY` | 32 random characters (encrypts stored IdP secrets at rest) |
   | `EXTERNAL_URL` | `https://sso.zeyoo.app` |
   | `NEXTAUTH_URL` | `https://sso.zeyoo.app` |
   | `NEXTAUTH_SECRET` | random |
   | `NEXTAUTH_ADMIN_CREDENTIALS` | `ops@zeyoo.app:<strong password>` (Polis admin UI) |
   | `CLIENT_SECRET_VERIFIER` | random (same as the API's `POLIS_CLIENT_SECRET_VERIFIER`) |
   | `SAML_AUDIENCE` | `https://sso.zeyoo.app` (the SP entity ID customers see; never change it later) |

   Older Polis/Jackson releases read `JACKSON_API_KEYS` instead of `API_KEYS`; set
   both if you pin an old tag.
5. **API environment variables** (zeyoo-be web service):

   | Variable | Value |
   |---|---|
   | `POLIS_URL` | Polis's Render private address, e.g. `http://zeyoo-polis:5225` (or the public URL) |
   | `POLIS_EXTERNAL_URL` | `https://sso.zeyoo.app` |
   | `POLIS_API_KEY` | same as Polis `API_KEYS` |
   | `POLIS_CLIENT_SECRET_VERIFIER` | same as Polis `CLIENT_SECRET_VERIFIER` |
   | `POLIS_SAML_AUDIENCE` | same as Polis `SAML_AUDIENCE` |
   | `POLIS_PRODUCT` | `zeyoo` |
   | `API_PUBLIC_URL` | the API's public origin, e.g. `https://api.zeyoo.app` |
   | `SSO_ALLOWED_REDIRECTS` | `zeyoo://` (add other web origins if the web app has several) |

6. **Deploy order.** Deploy Polis first and open `https://sso.zeyoo.app/api/health`.
   Then deploy the API (its start command runs the `enterprise_sso` migration).
   Leaving `POLIS_API_KEY` unset keeps SSO switched off everywhere.
7. **Turn it on for a customer** in the back office: Organizations → *SSO* switch.

## What the customer configures at their IdP

Shown on the web app's Settings → SSO page with copy buttons:

- **SAML**: ACS URL `https://sso.zeyoo.app/api/oauth/saml`, Entity ID
  `SAML_AUDIENCE`, NameID = email, attributes `email`, `firstName`, `lastName`.
  The owner then pastes the IdP's metadata URL (Entra, Okta) or metadata XML
  (Google Workspace offers a file).
- **OIDC**: redirect URI `https://sso.zeyoo.app/api/oauth/oidc`; the owner pastes the
  issuer, client ID and client secret. The secret is stored in Polis only.
