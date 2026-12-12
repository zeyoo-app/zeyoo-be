import { CurrencyPolicy } from './currency-policy';
import { parseSupportedCurrencies } from './stripe-currencies';

describe('parseSupportedCurrencies', () => {
  it('reads a list, first is the default', () => {
    expect(parseSupportedCurrencies(' usd, EUR ,usd')).toEqual(['USD', 'EUR']);
  });

  it('rejects currencies Stripe cannot charge as two-decimal money', () => {
    expect(() => parseSupportedCurrencies('USD,JPY')).toThrow('JPY');
    expect(() => parseSupportedCurrencies('XYZ')).toThrow('XYZ');
    expect(() => parseSupportedCurrencies(' , ')).toThrow('at least one');
  });
});

describe('CurrencyPolicy', () => {
  const policy = new CurrencyPolicy(['USD']);

  it('defaults to the first currency and refuses others', () => {
    expect(policy.resolve(undefined)).toBe('USD');
    expect(policy.resolve('usd')).toBe('USD');
    expect(() => policy.resolve('SAR')).toThrow('SAR is not available');
  });
});
