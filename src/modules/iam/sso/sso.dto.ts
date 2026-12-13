import { createZodDto } from 'nestjs-zod';
import { z } from 'zod';

const email = z.string().trim().toLowerCase().email().max(254);

export const ssoDiscoverSchema = z.object({ email });
export class SsoDiscoverDto extends createZodDto(ssoDiscoverSchema) {}

export const ssoStartSchema = z.object({
  email,
  // Where the client wants to land afterwards: a page on the web app or the app's
  // deep link. Must be on the server's allow-list.
  redirectUri: z.string().url().max(2048),
  // base64url(SHA-256(codeVerifier)); the verifier is sent to /exchange.
  codeChallenge: z
    .string()
    .regex(/^[A-Za-z0-9_-]{43}$/, 'Expected a base64url SHA-256 PKCE challenge.'),
});
export class SsoStartDto extends createZodDto(ssoStartSchema) {}

export const ssoExchangeSchema = z.object({
  code: z.string().min(20).max(200),
  codeVerifier: z.string().min(43).max(128),
});
export class SsoExchangeDto extends createZodDto(ssoExchangeSchema) {}

export const addSsoDomainSchema = z.object({ domain: z.string().trim().min(3).max(253) });
export class AddSsoDomainDto extends createZodDto(addSsoDomainSchema) {}

const providerKind = z.enum(['ENTRA_ID', 'GOOGLE_WORKSPACE', 'OKTA', 'OTHER']);

// SAML: metadataUrl or metadataXml (Google Workspace offers a file, not a URL).
// OIDC: issuer, clientId and clientSecret.
export const saveSsoConnectionSchema = z
  .object({
    protocol: z.enum(['SAML', 'OIDC']),
    providerKind,
    metadataUrl: z.string().url().max(2048).optional(),
    metadataXml: z.string().min(50).max(200_000).optional(),
    issuer: z.string().url().max(2048).optional(),
    clientId: z.string().trim().min(1).max(500).optional(),
    clientSecret: z.string().min(1).max(2000).optional(),
  })
  .superRefine((value, ctx) => {
    const issue = (path: string, message: string): void =>
      ctx.addIssue({ code: z.ZodIssueCode.custom, message, path: [path] });
    if (value.protocol === 'SAML') {
      if (Boolean(value.metadataUrl) === Boolean(value.metadataXml)) {
        issue('metadataUrl', 'Send either the metadata URL or the metadata XML.');
      }
      return;
    }
    if (!value.issuer) issue('issuer', 'Enter the issuer URL.');
    if (!value.clientId) issue('clientId', 'Enter the client ID.');
    if (!value.clientSecret) issue('clientSecret', 'Enter the client secret.');
  });
export class SaveSsoConnectionDto extends createZodDto(saveSsoConnectionSchema) {}

export const updateSsoPolicySchema = z
  .object({
    enforced: z.boolean().optional(),
    defaultRole: z.enum(['OWNER', 'MEMBER']).optional(),
  })
  .refine((value) => value.enforced !== undefined || value.defaultRole !== undefined, {
    message: 'Nothing to update.',
  });
export class UpdateSsoPolicyDto extends createZodDto(updateSsoPolicySchema) {}

export const setSsoAccessSchema = z.object({ enabled: z.boolean() });
export class SetSsoAccessDto extends createZodDto(setSsoAccessSchema) {}
