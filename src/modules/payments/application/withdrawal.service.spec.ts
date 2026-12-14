import { ConflictException } from '@nestjs/common';
import { Withdrawal } from '@prisma/client';
import { WithdrawalService } from './withdrawal.service';

interface Setup {
  balance?: number;
  clearing?: number;
  risk?: 'LOW' | 'MEDIUM' | 'HIGH';
  fee?: number;
  localProvider?: boolean;
}

function build({
  balance = 1_000_000,
  clearing = 0,
  risk = 'LOW',
  fee = 1_500,
  localProvider = false,
}: Setup = {}) {
  const rows = new Map<string, Withdrawal>();
  let seq = 0;
  const prisma = {
    payoutAccount: { findUnique: jest.fn().mockResolvedValue({ stripeAccountId: 'acct_1' }) },
    withdrawal: {
      aggregate: jest.fn().mockResolvedValue({ _sum: { amount: 0 } }),
      create: jest.fn(async ({ data }) => {
        const row = {
          id: `w-${++seq}`,
          status: 'REQUESTED',
          holdReason: null,
          speed: 'STANDARD',
          feeAmount: 0,
          ...data,
        } as Withdrawal;
        rows.set(row.id, row);
        return row;
      }),
      update: jest.fn(async ({ where, data }) => {
        const row = { ...rows.get(where.id)!, ...data } as Withdrawal;
        rows.set(row.id, row);
        return row;
      }),
      findUnique: jest.fn(async ({ where }) => rows.get(where.id) ?? null),
    },
    earningHold: { aggregate: jest.fn().mockResolvedValue({ _sum: { amount: clearing } }) },
  };
  const ledger = {
    creatorBalanceMinor: jest.fn().mockResolvedValue(balance),
    recordWithdrawal: jest.fn().mockResolvedValue(undefined),
  };
  const notifications = { notify: jest.fn().mockResolvedValue(undefined) };
  const riskMonitor = { creatorRiskLevel: jest.fn().mockResolvedValue(risk) };
  const kyc = {
    quote: jest.fn(
      async (_creator: string, amountMinor: number, currencyCode: string, speed: string) => ({
        amount: { amountMinor, currencyCode },
        speed,
        fee: { amountMinor: speed === 'INSTANT' ? fee : 0, currencyCode },
        net: { amountMinor: amountMinor - (speed === 'INSTANT' ? fee : 0), currencyCode },
      }),
    ),
  };
  const stripe = {
    key: 'stripe',
    canPay: () => true,
    send: jest.fn().mockResolvedValue({ reference: 'tr_1' }),
  };
  const local = {
    key: 'local_sar',
    canPay: ({ speed, currencyCode }: { speed: string; currencyCode: string }) =>
      localProvider && speed === 'INSTANT' && currencyCode === 'SAR',
    send: jest.fn().mockResolvedValue({ reference: 'local_1' }),
  };
  const router = { pick: (input: never) => [local, stripe].find((p) => p.canPay(input))! };
  const service = new WithdrawalService(
    prisma as never,
    ledger as never,
    notifications as never,
    riskMonitor as never,
    kyc as never,
    router as never,
  );
  return { service, prisma, ledger, kyc, stripe, local, notifications };
}

describe('WithdrawalService with tiers and instant payouts', () => {
  it('a standard withdrawal checks the tier limits and waits for staff', async () => {
    const { service, kyc, stripe, ledger } = build();

    const withdrawal = await service.request('creator-1', 100_000, 'SAR');

    expect(kyc.quote).toHaveBeenCalledWith('creator-1', 100_000, 'SAR', 'STANDARD');
    expect(withdrawal).toMatchObject({ status: 'REQUESTED', speed: 'STANDARD', feeAmount: 0 });
    expect(stripe.send).not.toHaveBeenCalled();
    expect(ledger.recordWithdrawal).not.toHaveBeenCalled();
  });

  it('an instant withdrawal is paid at once, net of the fee, with the fee in the ledger', async () => {
    const { service, stripe, ledger } = build();

    const withdrawal = await service.request('creator-1', 100_000, 'SAR', 'INSTANT');

    expect(withdrawal).toMatchObject({
      status: 'PAID',
      speed: 'INSTANT',
      feeAmount: 1_500,
      payoutProvider: 'stripe',
      providerPayoutId: 'tr_1',
      decidedByUserId: null,
    });
    expect(stripe.send).toHaveBeenCalledWith(
      expect.objectContaining({ amountMinor: 98_500, speed: 'INSTANT', stripeAccountId: 'acct_1' }),
    );
    const [, amount, , fee] = ledger.recordWithdrawal.mock.calls[0];
    expect([amount.amountMinor, fee.amountMinor]).toEqual([100_000, 1_500]);
  });

  it('routes instant SAR payouts to the local provider when it is switched on', async () => {
    const { service, local, stripe } = build({ localProvider: true });

    const withdrawal = await service.request('creator-1', 100_000, 'SAR', 'INSTANT');

    expect(withdrawal).toMatchObject({ payoutProvider: 'local_sar', stripePayoutId: null });
    expect(local.send).toHaveBeenCalled();
    expect(stripe.send).not.toHaveBeenCalled();
  });

  it('a high-risk creator’s instant withdrawal is still held for review, not paid', async () => {
    const { service, stripe, ledger, notifications } = build({ risk: 'HIGH' });

    const withdrawal = await service.request('creator-1', 100_000, 'SAR', 'INSTANT');

    expect(withdrawal).toMatchObject({ status: 'HELD', speed: 'INSTANT' });
    expect(stripe.send).not.toHaveBeenCalled();
    expect(ledger.recordWithdrawal).not.toHaveBeenCalled();
    expect(notifications.notify).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'WITHDRAWAL_HELD' }),
    );
  });

  it('earnings still clearing are not available to an instant withdrawal', async () => {
    const { service, stripe } = build({ balance: 100_000, clearing: 60_000 });

    await expect(service.request('creator-1', 50_000, 'SAR', 'INSTANT')).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(stripe.send).not.toHaveBeenCalled();
  });

  it('a failed instant payout stays in the staff queue instead of failing the request', async () => {
    const { service, stripe, ledger } = build();
    stripe.send.mockRejectedValueOnce(new Error('Stripe down'));

    const withdrawal = await service.request('creator-1', 100_000, 'SAR', 'INSTANT');

    expect(withdrawal.status).toBe('REQUESTED');
    expect(ledger.recordWithdrawal).not.toHaveBeenCalled();
  });

  it('staff approval of a held instant withdrawal pays it with the fee', async () => {
    const { service, prisma, ledger } = build({ risk: 'HIGH' });
    const held = await service.request('creator-1', 100_000, 'SAR', 'INSTANT');
    await service.release(held.id);

    const paid = await service.approve(held.id, 'admin-1');

    expect(paid).toMatchObject({ status: 'PAID', decidedByUserId: 'admin-1' });
    expect(ledger.recordWithdrawal.mock.calls[0][3].amountMinor).toBe(1_500);
    expect(prisma.withdrawal.update).toHaveBeenCalled();
  });
});
