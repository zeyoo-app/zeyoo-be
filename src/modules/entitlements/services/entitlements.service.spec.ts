import { EntitlementsService } from './entitlements.service';

function build(subscription: unknown, cashFeeBps = 500): EntitlementsService {
  const prisma = { subscription: { findUnique: jest.fn().mockResolvedValue(subscription) } };
  const settings = { cashFeeBpsFor: jest.fn().mockResolvedValue(cashFeeBps) };
  return new EntitlementsService(prisma as never, settings as never);
}

describe('EntitlementsService', () => {
  it('lets a company with an active Perks plan publish Perk campaigns', async () => {
    await expect(
      build({ planKey: 'perks', status: 'ACTIVE' }).forOrganization('org-1'),
    ).resolves.toEqual({ canPublishPerks: true, cashFeeBps: 500 });
  });

  it.each([
    null,
    { planKey: 'perks', status: 'INCOMPLETE' },
    { planKey: 'perks', status: 'PAST_DUE' },
    { planKey: 'perks', status: 'CANCELED' },
  ])('does not without an active plan (%j)', async (subscription) => {
    await expect(build(subscription).forOrganization('org-1')).resolves.toEqual({
      canPublishPerks: false,
      cashFeeBps: 500,
    });
  });

  it('uses the fee staff set for the company', async () => {
    await expect(build(null, 300).forOrganization('org-1')).resolves.toMatchObject({
      cashFeeBps: 300,
    });
  });

  it('rounds the fee to the minor unit', () => {
    expect(EntitlementsService.feeMinor(50_000)).toBe(2_500);
    expect(EntitlementsService.feeMinor(333)).toBe(17);
    expect(EntitlementsService.feeMinor(100_000, 1000)).toBe(10_000);
  });
});
