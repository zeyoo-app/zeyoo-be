import { ForbiddenException, NotFoundException } from '@nestjs/common';

/** Machine-readable reasons the clients branch on (the message is for people). */
export const SSO_ERROR = {
  ssoRequired: 'SSO_REQUIRED',
  ssoNotAvailable: 'SSO_NOT_AVAILABLE',
} as const;

/** Codes appended to the client's redirect when the provider round trip fails. */
export type SsoCallbackError =
  | 'sso_failed'
  | 'sso_expired'
  | 'sso_domain_mismatch'
  | 'sso_creator_account'
  | 'sso_account_suspended';

/** This person's company signs them in through its identity provider only. */
export function ssoRequired(): ForbiddenException {
  return new ForbiddenException({
    code: SSO_ERROR.ssoRequired,
    message: 'Your company requires you to sign in with SSO. Choose "Sign in with SSO".',
  });
}

/** No organization has SSO set up for this email's domain. */
export function ssoNotAvailable(): NotFoundException {
  return new NotFoundException({
    code: SSO_ERROR.ssoNotAvailable,
    message: 'Single sign-on is not set up for this email domain. Sign in another way.',
  });
}
