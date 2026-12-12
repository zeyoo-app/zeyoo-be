import { CurrencyPolicy } from '@platform/currency';
import { ConflictException } from '@nestjs/common';
import { BudgetTransferService } from './budget-transfer.service';

const ORG = 'org-1';

function campaign(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    title: `Campaign ${id}`,
    organizationId: ORG,
    kind: 'CASH',
    status: 'PUBLISHED',
    currencyCode: 'USD',
    budgetAmount: 10_000,
    ...overrides,
  };
}

function build({
  campaigns = { a: campaign('a'), b: campaign('b') } as Record<string, unknown>,
  refundable = 6_000,
  fundings = [{ id: 'f1', amount: 10_000 }],
  alreadyDrawn = 0,
} = {}) {
  const tx = {
    budgetTransfer: {
      create: jest.fn(async ({ data }) => ({ id: 't1', createdAt: new Date(), ...data })),
    },
    campaignFunding: {
      findMany: jest.fn().mockResolvedValue(fundings),
      create: jest.fn().mockResolvedValue({}),
    },
    campaignRefund: {
      aggregate: jest.fn().mockResolvedValue({ _sum: { amount: alreadyDrawn } }),
      create: jest.fn().mockResolvedValue({}),
    },
  };
  const prisma = { $transaction: jest.fn((fn) => fn(tx)) };
  const campaignService = {
    requireCampaign: jest.fn(async (id: string) => campaigns[id]),
    adjustBudget: jest.fn().mockResolvedValue(undefined),
  };
  const memberships = { assertOwner: jest.fn().mockResolvedValue(undefined) };
  const refunds = { refundableMinor: jest.fn().mockResolvedValue(refundable) };
  const ledger = { recordReturnToWallet: jest.fn().mockResolvedValue(undefined) };
  const service = new BudgetTransferService(
    prisma as never,
    campaignService as never,
    {} as never,
    memberships as never,
    refunds as never,
    ledger as never,
    new CurrencyPolicy(['USD']) as never,
  );
  return { service, tx, campaignService, memberships, ledger };
}

describe('BudgetTransferService', () => {
  it('moves budget to another campaign with no fee and an audit record', async () => {
    const { service, tx, campaignService, ledger } = build();
    const result = await service.transfer('a', 'owner', {
      amountMinor: 4_000,
      toCampaignId: 'b',
      reason: 'TikTok is outperforming',
    });

    expect(tx.budgetTransfer.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ fromCampaignId: 'a', toCampaignId: 'b', amount: 4_000 }),
    });
    expect(tx.campaignRefund.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ campaignId: 'a', amount: 4_000, budgetTransferId: 't1' }),
    });
    expect(tx.campaignFunding.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ campaignId: 'b', amount: 4_000, feeAmount: 0 }),
    });
    expect(campaignService.adjustBudget).toHaveBeenCalledWith(tx, 'a', -4_000);
    expect(campaignService.adjustBudget).toHaveBeenCalledWith(tx, 'b', 4_000);
    expect(ledger.recordReturnToWallet).not.toHaveBeenCalled();
    expect(result.toCampaignTitle).toBe('Campaign b');
  });

  it('sends budget back to the wallet through the ledger', async () => {
    const { service, tx, ledger } = build();
    await service.transfer('a', 'owner', { amountMinor: 1_000, reason: 'Ending early' });
    expect(tx.campaignFunding.create).not.toHaveBeenCalled();
    expect(ledger.recordReturnToWallet).toHaveBeenCalledWith(ORG, expect.anything(), 't1');
  });

  it('refuses more than the unspent budget', async () => {
    const { service } = build({ refundable: 500 });
    await expect(
      service.transfer('a', 'owner', { amountMinor: 1_000, toCampaignId: 'b', reason: 'More' }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('refuses a closed source, a Perk target or another currency', async () => {
    const closed = build({
      campaigns: { a: campaign('a', { status: 'CLOSED' }), b: campaign('b') },
    });
    await expect(
      closed.service.transfer('a', 'owner', {
        amountMinor: 100,
        toCampaignId: 'b',
        reason: 'x y z',
      }),
    ).rejects.toBeInstanceOf(ConflictException);

    const perk = build({ campaigns: { a: campaign('a'), b: campaign('b', { kind: 'PERK' }) } });
    await expect(
      perk.service.transfer('a', 'owner', { amountMinor: 100, toCampaignId: 'b', reason: 'x y z' }),
    ).rejects.toBeInstanceOf(ConflictException);

    const eur = build({
      campaigns: { a: campaign('a'), b: campaign('b', { currencyCode: 'EUR' }) },
    });
    await expect(
      eur.service.transfer('a', 'owner', { amountMinor: 100, toCampaignId: 'b', reason: 'x y z' }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('requires the company owner', async () => {
    const { service, memberships } = build();
    memberships.assertOwner.mockRejectedValue(new Error('Owners only'));
    await expect(
      service.transfer('a', 'member', { amountMinor: 100, reason: 'x y z' }),
    ).rejects.toThrow('Owners only');
  });
});
