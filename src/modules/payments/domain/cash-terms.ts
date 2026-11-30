import { ConflictException } from '@nestjs/common';
import { Campaign, RewardType } from '@prisma/client';

/** A Cash campaign's money terms, which every Cash campaign has (a database CHECK). */
export interface CashTerms {
  budgetAmount: number;
  rewardType: RewardType;
  rewardAmount: number;
}

/**
 * The money terms of a Cash campaign. Perk campaigns have none: their creators are
 * rewarded with a voucher, never through the ledger, so asking is a bug or a misuse.
 */
export function cashTermsOf(campaign: Campaign): CashTerms {
  const { budgetAmount, rewardType, rewardAmount } = campaign;
  if (
    campaign.kind !== 'CASH' ||
    budgetAmount === null ||
    rewardType === null ||
    rewardAmount === null
  ) {
    throw new ConflictException('Perk campaigns reward creators with a perk, not cash.');
  }
  return { budgetAmount, rewardType, rewardAmount };
}
