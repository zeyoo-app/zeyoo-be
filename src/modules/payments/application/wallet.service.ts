import { BadGatewayException, Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { Env } from '@platform/config/env.schema';
import { AppPaths, returnUrl, type ReturnClient } from '@platform/links';
import { CurrencyPolicy } from '@platform/currency';
import { PrismaService } from '@platform/database/prisma.service';
import { CreatorProfileService } from '@modules/creators/creators.public';
import { OrganizationService, UserService } from '@modules/iam/iam.public';
import { PAYMENT_GATEWAY, PaymentGatewayPort } from '../domain/ports/payment-gateway.port';

const DEFAULT_PAYOUT_COUNTRY = 'US';

export interface MoneyView {
  minorUnits: number;
  currency: string;
}

export interface WalletView {
  available: MoneyView;
  pending: MoneyView;
  held: MoneyView;
  /** Recent earnings still waiting out the risk delay before they can be withdrawn. */
  clearing: MoneyView;
  /** When the next clearing amount becomes available; null when nothing is clearing. */
  clearingUntil: string | null;
  lifetimeEarned: MoneyView;
  payoutConnected: boolean;
  /**
   * Identity verification runs inside the payment provider's hosted onboarding (contract
   * §1.5): `in_progress` once started, `verified` when the provider has checked the
   * person and enabled payouts.
   */
  identityStatus: 'not_started' | 'in_progress' | 'verified';
}

export type CreatorEntryCode =
  | 'campaign_earning'
  | 'challenge_prize'
  | 'withdrawal'
  | 'withdrawal_requested'
  | 'withdrawal_held';

export interface CreatorLedgerEntryView {
  id: string;
  kind: 'earning' | 'withdrawal' | 'hold';
  /** What a posted entry is, for clients that show it in their own language. */
  code: CreatorEntryCode;
  /** English wording, for clients that do not translate the code. */
  description: string;
  /** Signed: positive for earnings, negative for money leaving the wallet. */
  amount: MoneyView;
  date: string;
  status: 'completed' | 'pending' | 'held';
}

/** What a brand activity line is, for clients that show it in their own language. */
export type OrganizationEntryCode =
  | 'wallet_topup'
  | 'wallet_funding'
  | 'wallet_return'
  | 'card_funding'
  | 'creator_payout'
  | 'card_refund'
  | 'prize_pool'
  | 'prize_pool_card'
  | 'challenge_prize'
  | 'prize_pool_return';

export interface OrganizationLedgerEntryView {
  id: string;
  kind: 'topup' | 'campaign';
  code: OrganizationEntryCode;
  /** English wording, for clients that do not translate the code. */
  description: string;
  /** Signed: positive for money coming in, negative for money going out. */
  amount: MoneyView;
  date: string;
}

export interface OrganizationTotals {
  monthlySpend: MoneyView;
  totalFunded: MoneyView;
  /** Prepaid wallet balance in the default currency, not yet committed to a campaign. */
  walletBalance: MoneyView;
  /** The wallet's balance in every currency Zeyoo works in, default currency first. */
  walletBalances: MoneyView[];
}

/**
 * How each ledger line reads in a brand's activity. Moves between the wallet and a
 * campaign or a prize pool post on both accounts; only the wallet side is listed, so it
 * shows once.
 */
function describeOrganizationEntry(
  accountType: string,
  transactionType: string,
  credit: boolean,
): Pick<OrganizationLedgerEntryView, 'kind' | 'code' | 'description'> | null {
  if (accountType === 'ORGANIZATION_WALLET') {
    if (transactionType === 'WALLET_TOPUP') {
      return { kind: 'topup', code: 'wallet_topup', description: 'Wallet top-up' };
    }
    if (transactionType === 'WALLET_FUNDING') {
      return { kind: 'campaign', code: 'wallet_funding', description: 'Campaign paid from wallet' };
    }
    if (transactionType === 'WALLET_RETURN') {
      return {
        kind: 'topup',
        code: 'wallet_return',
        description: 'Unspent budget returned to wallet',
      };
    }
    if (transactionType === 'CHALLENGE_POOL_FUNDING') {
      return { kind: 'campaign', code: 'prize_pool', description: 'Challenge prize pool' };
    }
    if (transactionType === 'CHALLENGE_POOL_RETURN') {
      return {
        kind: 'topup',
        code: 'prize_pool_return',
        description: 'Unwon prize money returned to wallet',
      };
    }
    return null;
  }
  if (accountType === 'CHALLENGE_POOL') {
    if (transactionType === 'CHALLENGE_PRIZE') {
      return { kind: 'campaign', code: 'challenge_prize', description: 'Challenge prize paid' };
    }
    return transactionType === 'CHALLENGE_POOL_FUNDING'
      ? { kind: 'topup', code: 'prize_pool_card', description: 'Challenge prize pool paid by card' }
      : null;
  }
  if (transactionType === 'WALLET_FUNDING' || transactionType === 'WALLET_RETURN') return null;
  if (transactionType === 'CAMPAIGN_REFUND') {
    return {
      kind: 'campaign',
      code: 'card_refund',
      description: 'Unspent budget refunded to card',
    };
  }
  return credit
    ? { kind: 'topup', code: 'card_funding', description: 'Campaign funding' }
    : { kind: 'campaign', code: 'creator_payout', description: 'Creator payout' };
}

function describeCreatorEntry(
  transactionType: string,
  credit: boolean,
): Pick<CreatorLedgerEntryView, 'code' | 'description'> {
  if (transactionType === 'CHALLENGE_PRIZE') {
    return { code: 'challenge_prize', description: 'Challenge prize' };
  }
  return credit
    ? { code: 'campaign_earning', description: 'Campaign earnings' }
    : { code: 'withdrawal', description: 'Withdrawal' };
}

/** Read models over the ledger for the wallet screens, plus creator payout onboarding. */
@Injectable()
export class WalletService {
  private readonly logger = new Logger(WalletService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly organizations: OrganizationService,
    private readonly users: UserService,
    private readonly profiles: CreatorProfileService,
    private readonly config: ConfigService<Env, true>,
    @Inject(PAYMENT_GATEWAY) private readonly gateway: PaymentGatewayPort,
    private readonly currencies: CurrencyPolicy,
  ) {}

  async getWallet(creatorUserId: string): Promise<WalletView> {
    const currency = await this.ownerCurrency('CREATOR', creatorUserId);
    const [balance, earned, open, payoutAccount, clearing] = await Promise.all([
      this.balanceMinor('CREATOR', creatorUserId, currency),
      this.sumEntries('CREATOR', creatorUserId, currency, 'CREDIT'),
      this.openWithdrawals(creatorUserId, currency),
      this.prisma.payoutAccount.findUnique({ where: { creatorUserId } }),
      this.clearingHolds(creatorUserId, currency),
    ]);

    return {
      available: money(
        Math.max(0, balance - open.requested - open.held - clearing.amount),
        currency,
      ),
      pending: money(open.requested, currency),
      held: money(open.held, currency),
      clearing: money(clearing.amount, currency),
      clearingUntil: clearing.nextAt?.toISOString() ?? null,
      lifetimeEarned: money(earned, currency),
      ...(await this.payoutState(payoutAccount?.stripeAccountId ?? null)),
    };
  }

  private async payoutState(
    stripeAccountId: string | null,
  ): Promise<Pick<WalletView, 'payoutConnected' | 'identityStatus'>> {
    if (!stripeAccountId) {
      return { payoutConnected: false, identityStatus: 'not_started' };
    }
    // The balance is ours to show even when the payment provider can't be reached.
    const ready = await this.gateway.isPayoutAccountReady(stripeAccountId).catch((error) => {
      this.logger.warn(
        `Payout readiness check failed for the wallet: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    });
    return { payoutConnected: ready, identityStatus: ready ? 'verified' : 'in_progress' };
  }

  async getCreatorLedger(creatorUserId: string): Promise<CreatorLedgerEntryView[]> {
    const [entries, withdrawals] = await Promise.all([
      this.prisma.ledgerEntry.findMany({
        where: { account: { ownerType: 'CREATOR', ownerId: creatorUserId } },
        include: { transaction: { select: { type: true } } },
        orderBy: { createdAt: 'desc' },
        take: 200,
      }),
      this.prisma.withdrawal.findMany({
        where: { creatorUserId, status: { in: ['REQUESTED', 'HELD'] } },
        orderBy: { createdAt: 'desc' },
      }),
    ]);

    const posted: CreatorLedgerEntryView[] = entries.map((entry) => {
      const credit = entry.direction === 'CREDIT';
      return {
        id: entry.id,
        kind: credit ? 'earning' : 'withdrawal',
        ...describeCreatorEntry(entry.transaction.type, credit),
        amount: money(credit ? entry.amount : -entry.amount, entry.currencyCode),
        date: entry.createdAt.toISOString(),
        status: 'completed',
      };
    });
    const inFlight: CreatorLedgerEntryView[] = withdrawals.map((withdrawal) => ({
      id: withdrawal.id,
      kind: withdrawal.status === 'HELD' ? 'hold' : 'withdrawal',
      code: withdrawal.status === 'HELD' ? 'withdrawal_held' : 'withdrawal_requested',
      description: withdrawal.status === 'HELD' ? 'Withdrawal on hold' : 'Withdrawal requested',
      amount: money(-withdrawal.amount, withdrawal.currencyCode),
      date: withdrawal.createdAt.toISOString(),
      status: withdrawal.status === 'HELD' ? 'held' : 'pending',
    }));

    return [...inFlight, ...posted].sort((a, b) => b.date.localeCompare(a.date));
  }

  async getOrganizationLedger(
    organizationId: string,
    requesterId: string,
  ): Promise<OrganizationLedgerEntryView[]> {
    await this.organizations.assertMember(organizationId, requesterId);
    const challenged = await this.prisma.campaign.findMany({
      where: { organizationId, prizePoolAmount: { not: null } },
      select: { id: true },
    });
    const entries = await this.prisma.ledgerEntry.findMany({
      where: {
        OR: [
          {
            account: {
              ownerType: { in: ['ORGANIZATION', 'ORGANIZATION_WALLET'] },
              ownerId: organizationId,
            },
          },
          {
            account: {
              ownerType: 'CHALLENGE_POOL',
              ownerId: { in: challenged.map((campaign) => campaign.id) },
            },
            // A pool paid from the wallet is already listed on the wallet side.
            NOT: {
              transaction: {
                type: 'CHALLENGE_POOL_FUNDING',
                entries: { some: { account: { ownerType: 'ORGANIZATION_WALLET' } } },
              },
            },
          },
        ],
      },
      orderBy: { createdAt: 'desc' },
      take: 200,
      include: {
        transaction: { select: { type: true } },
        account: { select: { ownerType: true } },
      },
    });
    return entries.flatMap((entry) => {
      const credit = entry.direction === 'CREDIT';
      const reading = describeOrganizationEntry(
        entry.account.ownerType,
        entry.transaction.type,
        credit,
      );
      if (!reading) return [];
      return [
        {
          id: entry.id,
          ...reading,
          amount: money(credit ? entry.amount : -entry.amount, entry.currencyCode),
          date: entry.createdAt.toISOString(),
        },
      ];
    });
  }

  async organizationTotals(organizationId: string): Promise<OrganizationTotals> {
    const currency = await this.ownerCurrency('ORGANIZATION', organizationId);
    const monthStart = new Date();
    monthStart.setUTCDate(1);
    monthStart.setUTCHours(0, 0, 0, 0);

    const [funded, spent, wallets] = await Promise.all([
      this.sumEntries('ORGANIZATION', organizationId, currency, 'CREDIT'),
      this.sumEntries('ORGANIZATION', organizationId, currency, 'DEBIT', monthStart),
      Promise.all(
        this.currencies.supported.map(async (code) =>
          money(await this.balanceMinor('ORGANIZATION_WALLET', organizationId, code), code),
        ),
      ),
    ]);
    return {
      monthlySpend: money(spent, currency),
      totalFunded: money(funded, currency),
      walletBalance: wallets[0],
      walletBalances: wallets,
    };
  }

  /** Starts (or resumes) Stripe Connect onboarding; returns the hosted URL to send the creator to. */
  async connectPayout(
    creatorUserId: string,
    client: ReturnClient = 'web',
  ): Promise<{ url: string }> {
    const base = this.config.get('APP_WEB_URL', { infer: true });
    const page = AppPaths.creatorPayoutMethod;
    const existing = await this.prisma.payoutAccount.findUnique({ where: { creatorUserId } });
    const [user, identity] = await Promise.all([
      this.users.findById(creatorUserId),
      this.profiles.payoutIdentity(creatorUserId),
    ]);
    const onboarding = await this.gateway
      .createPayoutOnboarding({
        existingAccountId: existing?.stripeAccountId,
        email: user?.email ?? null,
        displayName: identity?.displayName ?? user?.email ?? 'Zeyoo creator',
        country: (identity?.country ?? DEFAULT_PAYOUT_COUNTRY).toLowerCase(),
        returnUrl: returnUrl(base, `${page}?payout=return`, client),
        refreshUrl: returnUrl(base, `${page}?payout=refresh`, client),
        metadata: { creatorUserId },
      })
      .catch((error: unknown) => {
        this.logger.error(
          `Payout onboarding failed for creator ${creatorUserId}: ${error instanceof Error ? error.message : String(error)}`,
        );
        throw new BadGatewayException(
          'Payout setup is not available right now. Please try again shortly.',
        );
      });
    if (!existing) {
      await this.prisma.payoutAccount.create({
        data: { creatorUserId, stripeAccountId: onboarding.accountId },
      });
    }
    return { url: onboarding.url };
  }

  /** The currency a creator's wallet is kept in (their latest ledger account, or the default). */
  creatorCurrency(creatorUserId: string): Promise<string> {
    return this.ownerCurrency('CREATOR', creatorUserId);
  }

  private async ownerCurrency(
    ownerType: 'CREATOR' | 'ORGANIZATION',
    ownerId: string,
  ): Promise<string> {
    const account = await this.prisma.ledgerAccount.findFirst({
      where: { ownerType, ownerId },
      orderBy: { createdAt: 'desc' },
      select: { currencyCode: true },
    });
    return account?.currencyCode ?? this.currencies.default;
  }

  private async sumEntries(
    ownerType: 'CREATOR' | 'ORGANIZATION' | 'ORGANIZATION_WALLET',
    ownerId: string,
    currencyCode: string,
    direction: 'CREDIT' | 'DEBIT',
    since?: Date,
  ): Promise<number> {
    const where: Prisma.LedgerEntryWhereInput = {
      direction,
      currencyCode,
      account: { ownerType, ownerId },
      ...(since ? { createdAt: { gte: since } } : {}),
    };
    const result = await this.prisma.ledgerEntry.aggregate({ _sum: { amount: true }, where });
    return result._sum.amount ?? 0;
  }

  private async balanceMinor(
    ownerType: 'CREATOR' | 'ORGANIZATION' | 'ORGANIZATION_WALLET',
    ownerId: string,
    currencyCode: string,
  ): Promise<number> {
    const [credited, debited] = await Promise.all([
      this.sumEntries(ownerType, ownerId, currencyCode, 'CREDIT'),
      this.sumEntries(ownerType, ownerId, currencyCode, 'DEBIT'),
    ]);
    return credited - debited;
  }

  private async clearingHolds(
    creatorUserId: string,
    currencyCode: string,
  ): Promise<{ amount: number; nextAt: Date | null }> {
    const result = await this.prisma.earningHold.aggregate({
      _sum: { amount: true },
      _min: { availableAt: true },
      where: { creatorUserId, currencyCode, availableAt: { gt: new Date() } },
    });
    return { amount: result._sum.amount ?? 0, nextAt: result._min.availableAt ?? null };
  }

  private async openWithdrawals(
    creatorUserId: string,
    currencyCode: string,
  ): Promise<{ requested: number; held: number }> {
    const groups = await this.prisma.withdrawal.groupBy({
      by: ['status'],
      where: { creatorUserId, currencyCode, status: { in: ['REQUESTED', 'HELD'] } },
      _sum: { amount: true },
    });
    const sum = (status: string) =>
      groups.find((group) => group.status === status)?._sum.amount ?? 0;
    return { requested: sum('REQUESTED'), held: sum('HELD') };
  }
}

function money(minorUnits: number, currency: string): MoneyView {
  return { minorUnits, currency };
}
