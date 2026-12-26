import { WalletService } from './wallet.service';

describe('WalletService.getWallet', () => {
  it('still shows the balance when the payment provider is unreachable', async () => {
    const gateway = { isPayoutAccountReady: jest.fn().mockRejectedValue(new Error('down')) };
    const prisma = {
      payoutAccount: { findUnique: jest.fn().mockResolvedValue({ stripeAccountId: 'acct_1' }) },
    };
    const service: WalletService = Object.assign(Object.create(WalletService.prototype), {
      gateway,
      prisma,
      logger: { warn: jest.fn() },
      ownerCurrency: () => Promise.resolve('SAR'),
      balanceMinor: () => Promise.resolve(28_000_00),
      sumEntries: () => Promise.resolve(30_000_00),
      openWithdrawals: () => Promise.resolve({ requested: 8_000_00, held: 500_00 }),
      clearingHolds: () => Promise.resolve({ amount: 0, nextAt: null }),
    });

    const wallet = await service.getWallet('creator-1');

    expect(wallet).toMatchObject({
      available: { minorUnits: 19_500_00 },
      payoutConnected: false,
      identityStatus: 'in_progress',
    });
  });
});
