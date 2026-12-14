import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { Prisma, StaffAccount, User, UserType } from '@prisma/client';
import { randomInt } from 'node:crypto';
import { PrismaService } from '@platform/database/prisma.service';
import { TooManyRequestsException } from '@platform/http/too-many-requests.exception';
import { Mailer } from '@platform/mail';
import { SmsSender } from '@platform/sms';
import { accountNotFound } from '../auth-errors';
import { SsoPolicy } from '../sso/sso-policy.service';
import { PasswordService } from './password.service';
import { AuthTokens, TokenService } from './token.service';
import { UserService } from './user.service';

/** 'staff' is back-office sign-in: emailed, but kept in its own table. */
type CodeChannel = 'email' | 'phone' | 'staff';

/** The column each code table keys its rows by. */
const CODE_COLUMN: Record<CodeChannel, 'email' | 'phone'> = {
  email: 'email',
  phone: 'phone',
  staff: 'email',
};

/** Which screen asked for the code: sign-in refuses an address with no account. */
export type SignInIntent = 'sign_in' | 'sign_up';

interface StoredCode {
  id: string;
  codeHash: string;
  attempts: number;
}

/** The slice of a Prisma delegate used for one-time codes, identical for both tables. */
interface CodeTable {
  count(args: unknown): Promise<number>;
  findFirst(args: unknown): Promise<unknown>;
  create(args: unknown): Prisma.PrismaPromise<unknown>;
  deleteMany(args: unknown): Prisma.PrismaPromise<unknown>;
  update(args: unknown): Promise<unknown>;
}

const CODE_LENGTH = 6;
const CODE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const MAX_ATTEMPTS = 5;
/** Shortest gap between two messages to the same address or number, to blunt bombing and SMS pumping. */
const RESEND_COOLDOWN_MS = 45 * 1000;
/** Hard ceiling on messages to one address or number per day. */
const MAX_SENDS_PER_DAY = 10;

/** Tokens plus whether this sign-in created the account, so clients can route onboarding. */
export type SignInResult = AuthTokens & { isNewUser: boolean };

@Injectable()
export class AuthService {
  constructor(
    private readonly users: UserService,
    private readonly tokens: TokenService,
    private readonly prisma: PrismaService,
    private readonly passwords: PasswordService,
    private readonly mailer: Mailer,
    private readonly sms: SmsSender,
    private readonly ssoPolicy: SsoPolicy,
  ) {}

  refresh(refreshToken: string): Promise<AuthTokens> {
    return this.tokens.rotate(refreshToken);
  }

  logout(refreshToken: string): Promise<void> {
    return this.tokens.revoke(refreshToken);
  }

  /**
   * Starts email sign-in or sign-up: emails a 6-digit code. The account does not
   * have to exist yet, and nothing is created here. The response never depends on
   * whether the address is registered, so it cannot be used to discover accounts.
   * A delivery failure is reported (the user is waiting on this email) but, being
   * independent of the address, reveals nothing either.
   */
  async requestEmailCode(email: string, intent?: SignInIntent): Promise<void> {
    if (intent === 'sign_in' && !(await this.users.findByEmail(email))) {
      throw accountNotFound('email');
    }
    // A company that enforces SSO blocks codes for its people (owners keep this fallback).
    await this.ssoPolicy.assertMaySignInWithoutSso({ email, method: 'EMAIL_CODE' });
    const code = await this.issueCode('email', email);
    await this.mailer.sendSignInCode(email, code);
  }

  /**
   * Completes email sign-in or sign-up. A correct code proves control of the
   * inbox, which both authenticates a returning user and creates the account for
   * a first-time one. A returning user's stored role always wins over `userType`.
   */
  async verifyEmailCode(email: string, code: string, userType?: UserType): Promise<SignInResult> {
    await this.consumeCode('email', email, code);

    const existing = await this.users.findByEmail(email);
    await this.ssoPolicy.assertMaySignInWithoutSso({
      email,
      method: 'EMAIL_CODE',
      user: existing,
      newUserType: userType,
    });
    if (existing) {
      if (existing.status === 'SUSPENDED') {
        throw new ForbiddenException('This account is suspended.');
      }
      if (!existing.emailVerifiedAt) {
        await this.users.markEmailVerified(existing.id);
      }
      return { ...(await this.tokens.issueFor(existing)), isNewUser: false };
    }

    // Never sign anyone up silently: an account is only created from the create-account
    // screen, which says which kind of account it is.
    if (!userType) {
      throw accountNotFound('email');
    }
    const user = await this.createEmailUser(email, userType);
    return { ...(await this.tokens.issueFor(user)), isNewUser: true };
  }

  /**
   * Starts phone-number sign-in: texts a 6-digit code to the number. The account
   * does not have to exist yet, so the response never depends on it.
   */
  async requestPhoneCode(phone: string, intent?: SignInIntent): Promise<void> {
    if (intent === 'sign_in' && !(await this.users.findByPhone(phone))) {
      throw accountNotFound('phone');
    }
    const code = await this.issueCode('phone', phone);
    await this.sms.sendVerificationCode(phone, code);
  }

  /** Completes phone-number sign-in or sign-up, mirroring {@link verifyEmailCode}. */
  async verifyPhoneCode(phone: string, code: string, userType?: UserType): Promise<SignInResult> {
    await this.consumeCode('phone', phone, code);

    const existing = await this.users.findByPhone(phone);
    if (existing) {
      await this.ssoPolicy.assertMaySignInWithoutSso({
        email: existing.email,
        method: 'PHONE_CODE',
        user: existing,
      });
      if (existing.status === 'SUSPENDED') {
        throw new ForbiddenException('This account is suspended.');
      }
      return { ...(await this.tokens.issueFor(existing)), isNewUser: false };
    }

    if (!userType) {
      throw accountNotFound('phone');
    }
    const user = await this.createPhoneUser(phone, userType);
    return { ...(await this.tokens.issueFor(user)), isNewUser: true };
  }

  /**
   * Starts back-office sign-in. Only an active staff account is sent a code, but
   * the response is the same either way, so the endpoint does not reveal who has
   * back-office access. Staff never sign up: a super admin adds them.
   */
  async requestStaffCode(email: string): Promise<void> {
    if (!(await this.findActiveStaff(email))) {
      return;
    }
    const code = await this.issueCode('staff', email);
    await this.mailer.sendSignInCode(email, code);
  }

  /** Completes back-office sign-in with a staff session. */
  async verifyStaffCode(email: string, code: string): Promise<AuthTokens> {
    await this.consumeCode('staff', email, code);
    const staff = await this.findActiveStaff(email);
    if (!staff) {
      throw new BadRequestException('This code is invalid or has expired.');
    }
    await this.prisma.staffAccount.update({
      where: { id: staff.id },
      data: { lastSignInAt: new Date() },
    });
    return this.tokens.issueForStaff(staff);
  }

  refreshStaff(refreshToken: string): Promise<AuthTokens> {
    return this.tokens.rotateStaff(refreshToken);
  }

  logoutStaff(refreshToken: string): Promise<void> {
    return this.tokens.revokeStaff(refreshToken);
  }

  private findActiveStaff(email: string): Promise<StaffAccount | null> {
    return this.prisma.staffAccount.findFirst({ where: { email, status: 'ACTIVE' } });
  }

  /**
   * Creates and persists a fresh code for an email address or phone number and
   * returns the plaintext for delivery. Codes are keyed by the identifier, not the
   * user, because the account may not exist yet. Only an argon2 hash is stored, and
   * issuing a new code invalidates any earlier one. Throws
   * {@link TooManyRequestsException} past the cooldown or daily ceiling.
   */
  private async issueCode(channel: CodeChannel, identifier: string): Promise<string> {
    const table = this.codeTable(channel);
    await this.assertWithinSendLimits(channel, identifier);

    const code = randomInt(0, 10 ** CODE_LENGTH)
      .toString()
      .padStart(CODE_LENGTH, '0');
    const codeHash = await this.passwords.hash(code);

    await this.prisma.$transaction([
      // Spent rows are dropped so the send history cannot grow without bound.
      table.deleteMany({
        where: {
          [CODE_COLUMN[channel]]: identifier,
          OR: [{ consumedAt: { not: null } }, { expiresAt: { lte: new Date() } }],
        },
      }),
      table.create({
        data: {
          [CODE_COLUMN[channel]]: identifier,
          codeHash,
          expiresAt: new Date(Date.now() + CODE_TTL_MS),
        },
      }),
    ] as Prisma.PrismaPromise<unknown>[]);
    return code;
  }

  /**
   * Single-use, attempt-limited check. Every failure (unknown, expired, too many
   * attempts, mismatch) throws the same message so callers cannot tell the cause.
   */
  private async consumeCode(channel: CodeChannel, identifier: string, code: string): Promise<void> {
    const table = this.codeTable(channel);
    const record = (await table.findFirst({
      where: {
        [CODE_COLUMN[channel]]: identifier,
        consumedAt: null,
        expiresAt: { gt: new Date() },
      },
      orderBy: { createdAt: 'desc' },
    })) as StoredCode | null;
    if (!record || record.attempts >= MAX_ATTEMPTS) {
      throw new BadRequestException('This code is invalid or has expired.');
    }

    if (!(await this.passwords.verify(record.codeHash, code))) {
      await table.update({ where: { id: record.id }, data: { attempts: { increment: 1 } } });
      throw new BadRequestException('This code is invalid or has expired.');
    }

    await table.update({ where: { id: record.id }, data: { consumedAt: new Date() } });
  }

  private async assertWithinSendLimits(channel: CodeChannel, identifier: string): Promise<void> {
    const table = this.codeTable(channel);
    const now = Date.now();
    const sendsToday = await table.count({
      where: {
        [CODE_COLUMN[channel]]: identifier,
        createdAt: { gte: new Date(now - 24 * 60 * 60 * 1000) },
      },
    });
    if (sendsToday >= MAX_SENDS_PER_DAY) {
      throw new TooManyRequestsException(
        `Too many codes requested for this ${channel === 'phone' ? 'number' : 'email'}. Try again later.`,
      );
    }

    const last = (await table.findFirst({
      where: { [CODE_COLUMN[channel]]: identifier },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    })) as { createdAt: Date } | null;
    if (last && now - last.createdAt.getTime() < RESEND_COOLDOWN_MS) {
      const retryAfterSeconds = Math.ceil(
        (RESEND_COOLDOWN_MS - (now - last.createdAt.getTime())) / 1000,
      );
      throw new TooManyRequestsException(
        `Please wait ${retryAfterSeconds} ${retryAfterSeconds === 1 ? 'second' : 'seconds'} before requesting another code.`,
        retryAfterSeconds,
      );
    }
  }

  /** The code tables share one shape, differing only in the identifier column. */
  private codeTable(channel: CodeChannel): CodeTable {
    const tables = {
      email: this.prisma.emailVerificationCode,
      phone: this.prisma.phoneVerificationCode,
      staff: this.prisma.staffSignInCode,
    };
    return tables[channel] as unknown as CodeTable;
  }

  /**
   * Two clients can race to claim the same new address; the loser gets the unique
   * violation and is treated as the winner's, so both end up signed in as the
   * single account that now holds it.
   */
  private async createEmailUser(email: string, type: UserType): Promise<User> {
    try {
      return await this.users.createWithEmail({ email, type });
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

  private async createPhoneUser(phone: string, type: UserType): Promise<User> {
    try {
      return await this.users.createWithPhone({ phone, type });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        const winner = await this.users.findByPhone(phone);
        if (winner) {
          return winner;
        }
      }
      throw error;
    }
  }
}
