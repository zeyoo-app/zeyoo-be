import { createHmac, timingSafeEqual } from 'node:crypto';

/** The header every webhook delivery carries: "t=<unix seconds>,v1=<hex HMAC>". */
export const SIGNATURE_HEADER = 'Zeyoo-Signature';
/** Receivers should refuse a signature older than this, against replays. */
export const DEFAULT_TOLERANCE_SECONDS = 5 * 60;

/** HMAC-SHA256 of "<timestamp>.<raw body>" with the endpoint's secret, as hex. */
export function computeSignature(secret: string, timestamp: number, body: string): string {
  return createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
}

export function signatureHeader(secret: string, timestamp: number, body: string): string {
  return `t=${timestamp},v1=${computeSignature(secret, timestamp, body)}`;
}

/**
 * Checks a received delivery the way a brand's server should (the scheme Stripe uses):
 * parse t and every v1 from the header, recompute the HMAC over "t.body" with the
 * secret, compare in constant time, and refuse timestamps outside the tolerance.
 */
export function verifySignature(
  secret: string,
  header: string,
  body: string,
  options: { toleranceSeconds?: number; now?: Date } = {},
): boolean {
  const parts = header.split(',').map((part) => part.trim().split('='));
  const timestamp = Number(parts.find(([name]) => name === 't')?.[1]);
  const signatures = parts.filter(([name]) => name === 'v1').map(([, value]) => value ?? '');
  if (!Number.isInteger(timestamp) || signatures.length === 0) return false;
  const tolerance = options.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS;
  const nowSeconds = Math.floor((options.now ?? new Date()).getTime() / 1000);
  if (Math.abs(nowSeconds - timestamp) > tolerance) return false;
  const expected = Buffer.from(computeSignature(secret, timestamp, body), 'hex');
  return signatures.some((signature) => {
    const given = Buffer.from(signature, 'hex');
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}
