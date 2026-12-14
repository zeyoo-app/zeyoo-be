import { Injectable } from '@nestjs/common';
import { User, UserType } from '@prisma/client';
import { PrismaService } from '@platform/database/prisma.service';
import { SsoDirectory } from './sso-directory.service';
import { ssoRequired } from './sso-errors';

/** How someone is trying to sign in without SSO. */
export type NonSsoMethod = 'EMAIL_CODE' | 'PHONE_CODE' | 'SOCIAL';

interface PolicyCheck {
  /** The address the sign-in is for (the account's, or the one being signed up). */
  email: string | null | undefined;
  method: NonSsoMethod;
  /**
   * The existing account (null: there is none). Leave undefined to have it looked up
   * by email, which only happens when the domain actually enforces SSO.
   */
  user?: Pick<User, 'id' | 'type'> | null;
  /** For a sign-up: the kind of account being created; omitted before it is known. */
  newUserType?: UserType;
}

/**
 * "Enforce SSO": once an organization switches it on, brand users on its verified
 * domains may only sign in through their identity provider. Creators are never
 * affected. Owners keep the email-code fallback so a broken provider cannot lock
 * the company out; they lose Google/Apple and phone sign-in like everyone else.
 */
@Injectable()
export class SsoPolicy {
  constructor(
    private readonly prisma: PrismaService,
    private readonly directory: SsoDirectory,
  ) {}

  async assertMaySignInWithoutSso(check: PolicyCheck): Promise<void> {
    const sso = await this.directory.forEmail(check.email);
    if (!sso?.enforced) {
      return;
    }

    const user =
      check.user !== undefined
        ? check.user
        : check.email
          ? await this.prisma.user.findUnique({
              where: { email: check.email },
              select: { id: true, type: true },
            })
          : null;
    if (user) {
      if (user.type === 'CREATOR') {
        return;
      }
      if (
        check.method === 'EMAIL_CODE' &&
        (await this.isOwner(user.id, sso.organizationId))
      ) {
        return;
      }
      throw ssoRequired();
    }

    // No account yet. Before the kind is known (asking for a code) let it through;
    // a brand account on the domain must come from SSO, which joins the organization.
    if (check.newUserType === undefined || check.newUserType === 'CREATOR') {
      return;
    }
    throw ssoRequired();
  }

  private async isOwner(userId: string, organizationId: string): Promise<boolean> {
    const membership = await this.prisma.membership.findUnique({
      where: { userId_organizationId: { userId, organizationId } },
      select: { role: true },
    });
    return membership?.role === 'OWNER';
  }
}
