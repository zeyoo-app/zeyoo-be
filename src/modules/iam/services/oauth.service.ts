import { ForbiddenException, Injectable } from '@nestjs/common';
import { OAuthProvider, User, UserType } from '@prisma/client';
import { accountTypeRequired } from '../auth-errors';
import { SsoPolicy } from '../sso/sso-policy.service';
import { AuthTokens, TokenService } from './token.service';
import { OAuthVerifier } from './oauth-verifier';
import { UserService } from './user.service';

interface OAuthSignInInput {
  provider: OAuthProvider;
  idToken: string;
  // Used only when this identity/email is new; ignored for returning users. Without it,
  // a brand-new person is asked to choose rather than being made a creator by default.
  userType?: UserType;
}

@Injectable()
export class OAuthService {
  constructor(
    private readonly users: UserService,
    private readonly tokens: TokenService,
    private readonly verifier: OAuthVerifier,
    private readonly ssoPolicy: SsoPolicy,
  ) {}

  async signIn(input: OAuthSignInInput): Promise<AuthTokens> {
    const profile = await this.verifier.verify(input.provider, input.idToken);
    // Checked before anything is linked or created: a company that enforces SSO blocks
    // Google/Apple sign-in for its people, owners included.
    if (profile.email) {
      const known = await this.users.findByEmail(profile.email);
      await this.ssoPolicy.assertMaySignInWithoutSso({
        email: profile.email,
        method: 'SOCIAL',
        user: known,
        newUserType: known ? undefined : input.userType,
      });
    }
    const user = await this.resolveUser(
      input,
      profile.providerUserId,
      profile.email,
      profile.emailVerified,
    );

    if (user.status === 'SUSPENDED') {
      throw new ForbiddenException('This account is suspended.');
    }
    // The linked account's own address may differ from the provider's (e.g. Apple relay).
    if (user.email !== profile.email) {
      await this.ssoPolicy.assertMaySignInWithoutSso({ email: user.email, method: 'SOCIAL', user });
    }
    return this.tokens.issueFor(user);
  }

  private async resolveUser(
    input: OAuthSignInInput,
    providerUserId: string,
    email: string | null,
    emailVerified: boolean,
  ): Promise<User> {
    // 1. Returning social user — identity already linked.
    const linked = await this.users.findByOAuthIdentity(input.provider, providerUserId);
    if (linked) {
      return linked;
    }

    // 2. Existing account with the same email — link the social identity to it.
    if (email) {
      const existing = await this.users.findByEmail(email);
      if (existing) {
        await this.users.linkOAuthIdentity(existing.id, input.provider, providerUserId);
        return existing;
      }
    }

    // 3. Brand new account — only once they have said what kind.
    if (!input.userType) {
      throw accountTypeRequired();
    }
    return this.users.createOAuthUser({
      email,
      type: input.userType,
      emailVerified,
      provider: input.provider,
      providerUserId,
    });
  }
}
