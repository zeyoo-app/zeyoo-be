import { Inject, Injectable } from '@nestjs/common';
import { LedgerAccountOwnerType } from '@prisma/client';
import {
  PLATFORM_FEE_REVENUE,
  PLATFORM_FUNDING_SOURCE,
  PLATFORM_PAYOUT_SOURCE,
} from '../domain/ledger-accounts';
import {
  LedgerTransaction,
  LedgerTransactionType,
  PostingLine,
} from '../domain/ledger-transaction';
import { Money } from '../domain/money';
import {
  AccountSpec,
  LEDGER_REPOSITORY,
  LedgerRepository,
} from '../domain/ports/ledger.repository';

@Injectable()
export class LedgerService {
  constructor(@Inject(LEDGER_REPOSITORY) private readonly ledger: LedgerRepository) {}

  async recordFunding(organizationId: string, amount: Money, reference: string): Promise<void> {
    await this.postBalanced('CAMPAIGN_FUNDING', reference, [
      { spec: this.orgAccount(organizationId, amount.currencyCode), direction: 'CREDIT', amount },
      { spec: this.platformFundingSource(amount.currencyCode), direction: 'DEBIT', amount },
    ]);
  }

  /** Returns unspent budget: the reverse of a funding posting. */
  async recordRefund(organizationId: string, amount: Money, reference: string): Promise<void> {
    await this.postBalanced('CAMPAIGN_REFUND', reference, [
      { spec: this.orgAccount(organizationId, amount.currencyCode), direction: 'DEBIT', amount },
      { spec: this.platformFundingSource(amount.currencyCode), direction: 'CREDIT', amount },
    ]);
  }

  /** A card payment into the brand's wallet. */
  async recordTopUp(organizationId: string, amount: Money, reference: string): Promise<void> {
    await this.postBalanced('WALLET_TOPUP', reference, [
      { spec: this.walletAccount(organizationId, amount.currencyCode), direction: 'CREDIT', amount },
      { spec: this.platformFundingSource(amount.currencyCode), direction: 'DEBIT', amount },
    ]);
  }

  /**
   * Pays a campaign from the wallet: the budget becomes the brand's committed campaign
   * money (as a card funding would), and the plan fee goes to the platform.
   */
  async recordWalletFunding(
    organizationId: string,
    budget: Money,
    fee: Money,
    reference: string,
  ): Promise<void> {
    const total = Money.of(budget.amountMinor + fee.amountMinor, budget.currencyCode);
    await this.postBalanced('WALLET_FUNDING', reference, [
      { spec: this.walletAccount(organizationId, budget.currencyCode), direction: 'DEBIT', amount: total },
      { spec: this.orgAccount(organizationId, budget.currencyCode), direction: 'CREDIT', amount: budget },
      ...(fee.amountMinor > 0
        ? [{ spec: this.platformFeeRevenue(fee.currencyCode), direction: 'CREDIT' as const, amount: fee }]
        : []),
    ]);
  }

  /** A closed campaign's unspent budget goes back into the brand's wallet. */
  async recordReturnToWallet(organizationId: string, amount: Money, reference: string): Promise<void> {
    await this.postBalanced('WALLET_RETURN', reference, [
      { spec: this.orgAccount(organizationId, amount.currencyCode), direction: 'DEBIT', amount },
      { spec: this.walletAccount(organizationId, amount.currencyCode), direction: 'CREDIT', amount },
    ]);
  }

  /** Prize money a brand paid by card, held for its campaign's challenge. */
  async recordPrizePoolByCard(poolOwnerId: string, pool: Money, reference: string): Promise<void> {
    await this.postBalanced('CHALLENGE_POOL_FUNDING', reference, [
      { spec: this.prizePoolAccount(poolOwnerId, pool.currencyCode), direction: 'CREDIT', amount: pool },
      { spec: this.platformFundingSource(pool.currencyCode), direction: 'DEBIT', amount: pool },
    ]);
  }

  /** Prize money a brand paid from its wallet, with Zeyoo's fee on it. */
  async recordPrizePoolFromWallet(
    organizationId: string,
    poolOwnerId: string,
    pool: Money,
    fee: Money,
    reference: string,
  ): Promise<void> {
    const total = Money.of(pool.amountMinor + fee.amountMinor, pool.currencyCode);
    await this.postBalanced('CHALLENGE_POOL_FUNDING', reference, [
      { spec: this.walletAccount(organizationId, pool.currencyCode), direction: 'DEBIT', amount: total },
      { spec: this.prizePoolAccount(poolOwnerId, pool.currencyCode), direction: 'CREDIT', amount: pool },
      ...(fee.amountMinor > 0
        ? [{ spec: this.platformFeeRevenue(fee.currencyCode), direction: 'CREDIT' as const, amount: fee }]
        : []),
    ]);
  }

  /** A challenge winner's prize, from the pool to the creator's balance. */
  async recordPrize(
    poolOwnerId: string,
    creatorUserId: string,
    amount: Money,
    reference: string,
  ): Promise<void> {
    await this.postBalanced('CHALLENGE_PRIZE', reference, [
      { spec: this.prizePoolAccount(poolOwnerId, amount.currencyCode), direction: 'DEBIT', amount },
      { spec: this.creatorAccount(creatorUserId, amount.currencyCode), direction: 'CREDIT', amount },
    ]);
  }

  /** Prize money nobody won: to the brand's wallet, or back to Zeyoo when it paid. */
  async recordPrizePoolReturn(
    poolOwnerId: string,
    organizationId: string | null,
    amount: Money,
    reference: string,
  ): Promise<void> {
    await this.postBalanced('CHALLENGE_POOL_RETURN', reference, [
      { spec: this.prizePoolAccount(poolOwnerId, amount.currencyCode), direction: 'DEBIT', amount },
      {
        spec: organizationId
          ? this.walletAccount(organizationId, amount.currencyCode)
          : this.platformFundingSource(amount.currencyCode),
        direction: 'CREDIT',
        amount,
      },
    ]);
  }

  async prizePoolBalanceMinor(poolOwnerId: string, currencyCode: string): Promise<number> {
    const accountId = await this.ledger.resolveAccountId(
      this.prizePoolAccount(poolOwnerId, currencyCode),
    );
    return this.ledger.balanceMinor(accountId);
  }

  async walletBalanceMinor(organizationId: string, currencyCode: string): Promise<number> {
    const accountId = await this.ledger.resolveAccountId(
      this.walletAccount(organizationId, currencyCode),
    );
    return this.ledger.balanceMinor(accountId);
  }

  async recordEarning(
    organizationId: string,
    creatorUserId: string,
    amount: Money,
    reference: string,
  ): Promise<void> {
    await this.postBalanced('EARNING_ACCRUAL', reference, [
      { spec: this.orgAccount(organizationId, amount.currencyCode), direction: 'DEBIT', amount },
      {
        spec: this.creatorAccount(creatorUserId, amount.currencyCode),
        direction: 'CREDIT',
        amount,
      },
    ]);
  }

  /**
   * A paid withdrawal. The creator's balance goes down by the full amount; an instant
   * withdrawal's fee stays with the platform as fee revenue and the rest is paid out.
   */
  async recordWithdrawal(
    creatorUserId: string,
    amount: Money,
    reference: string,
    fee: Money = Money.zero(amount.currencyCode),
  ): Promise<void> {
    const paidOut = amount.subtract(fee);
    if (fee.isNegative() || paidOut.isNegative()) {
      throw new Error('A withdrawal fee must be between zero and the amount.');
    }
    await this.postBalanced('WITHDRAWAL', reference, [
      { spec: this.creatorAccount(creatorUserId, amount.currencyCode), direction: 'DEBIT', amount },
      {
        spec: this.platformPayoutSource(amount.currencyCode),
        direction: 'CREDIT',
        amount: paidOut,
      },
      ...(fee.amountMinor > 0
        ? [{ spec: this.platformFeeRevenue(fee.currencyCode), direction: 'CREDIT' as const, amount: fee }]
        : []),
    ]);
  }

  async creatorBalanceMinor(creatorUserId: string, currencyCode: string): Promise<number> {
    const accountId = await this.ledger.resolveAccountId(
      this.creatorAccount(creatorUserId, currencyCode),
    );
    return this.ledger.balanceMinor(accountId);
  }

  private async postBalanced(
    type: LedgerTransactionType,
    reference: string,
    postings: { spec: AccountSpec; direction: PostingLine['direction']; amount: Money }[],
  ): Promise<void> {
    const lines = await Promise.all(
      postings.map(async (posting) => ({
        accountId: await this.ledger.resolveAccountId(posting.spec),
        direction: posting.direction,
        amount: posting.amount,
      })),
    );
    await this.ledger.post(LedgerTransaction.create(type, reference, lines));
  }

  private orgAccount(organizationId: string, currencyCode: string): AccountSpec {
    return this.ownerAccount('ORGANIZATION', organizationId, currencyCode);
  }

  private walletAccount(organizationId: string, currencyCode: string): AccountSpec {
    return this.ownerAccount('ORGANIZATION_WALLET', organizationId, currencyCode);
  }

  private prizePoolAccount(poolOwnerId: string, currencyCode: string): AccountSpec {
    return this.ownerAccount('CHALLENGE_POOL', poolOwnerId, currencyCode);
  }

  private creatorAccount(creatorUserId: string, currencyCode: string): AccountSpec {
    return this.ownerAccount('CREATOR', creatorUserId, currencyCode);
  }

  private ownerAccount(
    ownerType: LedgerAccountOwnerType,
    ownerId: string,
    currencyCode: string,
  ): AccountSpec {
    return { ownerType, ownerId, systemKey: null, currencyCode };
  }

  private platformFundingSource(currencyCode: string): AccountSpec {
    return {
      ownerType: 'PLATFORM',
      ownerId: null,
      systemKey: PLATFORM_FUNDING_SOURCE,
      currencyCode,
    };
  }

  private platformFeeRevenue(currencyCode: string): AccountSpec {
    return {
      ownerType: 'PLATFORM',
      ownerId: null,
      systemKey: PLATFORM_FEE_REVENUE,
      currencyCode,
    };
  }

  private platformPayoutSource(currencyCode: string): AccountSpec {
    return {
      ownerType: 'PLATFORM',
      ownerId: null,
      systemKey: PLATFORM_PAYOUT_SOURCE,
      currencyCode,
    };
  }
}
