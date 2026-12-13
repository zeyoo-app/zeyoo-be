import { Money } from '../domain/money';
import { LedgerTransaction } from '../domain/ledger-transaction';
import { LedgerService } from './ledger.service';

function build(): { service: LedgerService; posted: LedgerTransaction[] } {
  const posted: LedgerTransaction[] = [];
  const repository = {
    resolveAccountId: jest.fn(
      async (spec: { ownerType: string; systemKey: string | null }) =>
        spec.systemKey ?? spec.ownerType,
    ),
    post: jest.fn(async (transaction: LedgerTransaction) => {
      posted.push(transaction);
    }),
    balanceMinor: jest.fn(),
  };
  return { service: new LedgerService(repository as never), posted };
}

const lines = (transaction: LedgerTransaction): string[] =>
  transaction.lines.map((line) => `${line.direction} ${line.accountId} ${line.amount.amountMinor}`);

const total = (transaction: LedgerTransaction, direction: 'DEBIT' | 'CREDIT'): number =>
  transaction.lines
    .filter((line) => line.direction === direction)
    .reduce((sum, line) => sum + line.amount.amountMinor, 0);

describe('LedgerService withdrawal postings', () => {
  it('a standard withdrawal pays the whole amount out', async () => {
    const { service, posted } = build();

    await service.recordWithdrawal('creator-1', Money.of(100_000, 'SAR'), 'w-1');

    expect(lines(posted[0])).toEqual([
      'DEBIT CREATOR 100000',
      'CREDIT PLATFORM_PAYOUT_SOURCE 100000',
    ]);
  });

  it('an instant withdrawal keeps the fee as platform revenue and stays balanced', async () => {
    const { service, posted } = build();

    await service.recordWithdrawal(
      'creator-1',
      Money.of(100_000, 'SAR'),
      'w-2',
      Money.of(1_500, 'SAR'),
    );

    expect(posted[0].type).toBe('WITHDRAWAL');
    expect(lines(posted[0])).toEqual([
      'DEBIT CREATOR 100000',
      'CREDIT PLATFORM_PAYOUT_SOURCE 98500',
      'CREDIT PLATFORM_FEE_REVENUE 1500',
    ]);
    expect(total(posted[0], 'DEBIT')).toBe(total(posted[0], 'CREDIT'));
  });

  it('refuses a fee larger than the amount', async () => {
    const { service } = build();

    await expect(
      service.recordWithdrawal('creator-1', Money.of(100, 'SAR'), 'w-3', Money.of(500, 'SAR')),
    ).rejects.toThrow('between zero and the amount');
  });
});
