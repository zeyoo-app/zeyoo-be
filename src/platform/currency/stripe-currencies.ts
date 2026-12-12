/**
 * Currencies Stripe can charge cards in (presentment) that use two decimal places, the
 * only kind the apps' amounts (minor units / 100) handle today. Stripe's zero-decimal
 * currencies (JPY, KRW, …) and three-decimal ones (KWD, BHD, …) are left out on purpose:
 * adding one needs the amount formatting in every client to learn its decimals first.
 *
 * Source: https://docs.stripe.com/currencies (presentment currencies). Whether a
 * currency can also be paid out to a creator depends on their country's Stripe Connect
 * support, which Stripe checks during payout onboarding.
 */
export const STRIPE_TWO_DECIMAL_CURRENCIES: ReadonlySet<string> = new Set([
  'AED',
  'AFN',
  'ALL',
  'AMD',
  'ANG',
  'AOA',
  'ARS',
  'AUD',
  'AWG',
  'AZN',
  'BAM',
  'BBD',
  'BDT',
  'BGN',
  'BMD',
  'BND',
  'BOB',
  'BRL',
  'BSD',
  'BWP',
  'BZD',
  'CAD',
  'CDF',
  'CHF',
  'CNY',
  'COP',
  'CRC',
  'CZK',
  'DKK',
  'DOP',
  'DZD',
  'EGP',
  'ETB',
  'EUR',
  'FJD',
  'FKP',
  'GBP',
  'GEL',
  'GIP',
  'GMD',
  'GTQ',
  'GYD',
  'HKD',
  'HNL',
  'HTG',
  'IDR',
  'ILS',
  'INR',
  'JMD',
  'KES',
  'KGS',
  'KHR',
  'KYD',
  'KZT',
  'LAK',
  'LBP',
  'LKR',
  'LRD',
  'LSL',
  'MAD',
  'MDL',
  'MKD',
  'MMK',
  'MNT',
  'MOP',
  'MUR',
  'MVR',
  'MWK',
  'MXN',
  'MYR',
  'MZN',
  'NAD',
  'NGN',
  'NIO',
  'NOK',
  'NPR',
  'NZD',
  'PAB',
  'PEN',
  'PGK',
  'PHP',
  'PKR',
  'PLN',
  'QAR',
  'RON',
  'RSD',
  'RUB',
  'SAR',
  'SBD',
  'SCR',
  'SEK',
  'SGD',
  'SHP',
  'SLE',
  'SOS',
  'SRD',
  'SZL',
  'THB',
  'TJS',
  'TOP',
  'TRY',
  'TTD',
  'TWD',
  'TZS',
  'UAH',
  'USD',
  'UYU',
  'UZS',
  'WST',
  'XCD',
  'YER',
  'ZAR',
  'ZMW',
]);

/**
 * Parses SUPPORTED_CURRENCIES ("USD" or "USD,EUR"): upper-cased, de-duplicated, the
 * first one is the default. Throws on a code Stripe cannot handle as two-decimal money,
 * so a typo stops the deploy instead of breaking a checkout.
 */
export function parseSupportedCurrencies(raw: string): string[] {
  const codes = [
    ...new Set(
      raw
        .split(',')
        .map((code) => code.trim().toUpperCase())
        .filter(Boolean),
    ),
  ];
  if (codes.length === 0) {
    throw new Error('SUPPORTED_CURRENCIES must list at least one currency.');
  }
  const unsupported = codes.filter((code) => !STRIPE_TWO_DECIMAL_CURRENCIES.has(code));
  if (unsupported.length > 0) {
    throw new Error(
      `SUPPORTED_CURRENCIES has currencies Stripe cannot charge as two-decimal money: ${unsupported.join(', ')}.`,
    );
  }
  return codes;
}
