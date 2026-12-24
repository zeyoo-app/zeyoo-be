import { Injectable } from '@nestjs/common';
import { PrismaService } from '@platform/database/prisma.service';
import { Money } from '../domain/money';
import { EarningsSettlementService } from './earnings-settlement.service';
import { LedgerService } from './ledger.service';

export interface PrizePayment {
  challengeId: string;
  /** Whose pool pays: the campaign for a brand challenge, else the challenge itself. */
  poolOwnerId: string;
  /** Null for a challenge Zeyoo runs. */
  campaignId: string | null;
  creatorUserId: string;
  amountMinor: number;
  currencyCode: string;
}

/**
 * Money held for challenge winners. A pool only ever pays that challenge's prizes; what is
 * left goes back to whoever paid it in. Every posting carries a reference the database
 * accepts only once, so running a settlement twice never pays twice.
 */
@Injectable()
export class PrizePoolService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: LedgerService,
    private readonly earnings: EarningsSettlementService,
  ) {}

  /** Sets Zeyoo's own money aside for a challenge staff run. */
  async fundByZeyoo(challengeId: string, amountMinor: number, currencyCode: string): Promise<void> {
    const reference = `challenge-pool:${challengeId}`;
    if (amountMinor <= 0 || (await this.isPosted(reference))) return;
    await postOnce(() =>
      this.ledger.recordPrizePoolByCard(
        challengeId,
        Money.of(amountMinor, currencyCode),
        reference,
      ),
    );
  }

  balanceMinor(poolOwnerId: string, currencyCode: string): Promise<number> {
    return this.ledger.prizePoolBalanceMinor(poolOwnerId, currencyCode);
  }

  /** Credits a prize as earnings, with the same risk hold as any other earning. */
  async pay(payment: PrizePayment): Promise<void> {
    const reference = `challenge-prize:${payment.challengeId}:${payment.creatorUserId}`;
    if (payment.amountMinor <= 0 || (await this.isPosted(reference))) return;
    const amount = Money.of(payment.amountMinor, payment.currencyCode);
    if ((await this.balanceMinor(payment.poolOwnerId, payment.currencyCode)) < amount.amountMinor) {
      throw new Error(
        `The prize pool of challenge ${payment.challengeId} cannot cover its prizes.`,
      );
    }
    const posted = await postOnce(() =>
      this.ledger.recordPrize(payment.poolOwnerId, payment.creatorUserId, amount, reference),
    );
    if (!posted) return;
    await this.earnings.holdForRisk(payment.campaignId, payment.creatorUserId, amount);
  }

  /** Returns what the pool still holds: to the brand's wallet, or to Zeyoo. */
  async returnRemainder(
    challengeId: string,
    poolOwnerId: string,
    organizationId: string | null,
    currencyCode: string,
  ): Promise<number> {
    const left = await this.balanceMinor(poolOwnerId, currencyCode);
    if (left <= 0) return 0;
    const posted = await postOnce(() =>
      this.ledger.recordPrizePoolReturn(
        poolOwnerId,
        organizationId,
        Money.of(left, currencyCode),
        `challenge-return:${challengeId}`,
      ),
    );
    return posted ? left : 0;
  }

  private async isPosted(reference: string): Promise<boolean> {
    const posted = await this.prisma.ledgerTransaction.findFirst({
      where: { reference },
      select: { id: true },
    });
    return posted !== null;
  }
}

/** False when the same posting was already made by another run. */
async function postOnce(post: () => Promise<void>): Promise<boolean> {
  try {
    await post();
    return true;
  } catch (error) {
    if ((error as { code?: string }).code === 'P2002') return false;
    throw error;
  }
}
