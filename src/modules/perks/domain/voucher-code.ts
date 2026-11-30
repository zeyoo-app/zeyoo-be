import { randomInt } from 'node:crypto';

// Crockford base32: no I, L, O or U, so a code read aloud at a counter is unambiguous.
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const GROUP = 4;

/**
 * A voucher code such as ZEY-7K4Q-M2XD: eight random characters (about 10^12
 * combinations) from a CSPRNG, so codes can't be guessed at the counter or by lookup.
 */
export function newVoucherCode(): string {
  const chars = Array.from({ length: GROUP * 2 }, () => ALPHABET[randomInt(ALPHABET.length)]);
  return `ZEY-${chars.slice(0, GROUP).join('')}-${chars.slice(GROUP).join('')}`;
}

/** Accepts a code typed by staff with any case, spacing or missing dashes. */
export function normalizeVoucherCode(input: string): string {
  const compact = input
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, '')
    .replace(/^ZEY/, '');
  return compact.length === GROUP * 2
    ? `ZEY-${compact.slice(0, GROUP)}-${compact.slice(GROUP)}`
    : input.trim().toUpperCase();
}
