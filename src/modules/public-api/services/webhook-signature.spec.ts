import { createHmac } from 'node:crypto';
import { computeSignature, signatureHeader, verifySignature } from './webhook-signature';

describe('webhook signatures', () => {
  const secret = 'whsec_test';
  const body = '{"id":"evt_1","type":"campaign.published"}';
  const now = new Date('2026-12-13T10:00:00Z');
  const t = Math.floor(now.getTime() / 1000);

  it('is HMAC-SHA256 of "<timestamp>.<body>" in hex', () => {
    const expected = createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
    expect(computeSignature(secret, t, body)).toBe(expected);
    expect(signatureHeader(secret, t, body)).toBe(`t=${t},v1=${expected}`);
  });

  it('verifies a genuine header', () => {
    expect(verifySignature(secret, signatureHeader(secret, t, body), body, { now })).toBe(true);
  });

  it('refuses a changed body, a wrong secret, or a malformed header', () => {
    const header = signatureHeader(secret, t, body);
    expect(verifySignature(secret, header, `${body} `, { now })).toBe(false);
    expect(verifySignature('whsec_other', header, body, { now })).toBe(false);
    expect(verifySignature(secret, 'v1=abc', body, { now })).toBe(false);
    expect(verifySignature(secret, `t=${t},v1=zz`, body, { now })).toBe(false);
  });

  it('refuses a timestamp outside the tolerance (replays)', () => {
    const old = t - 6 * 60;
    const header = signatureHeader(secret, old, body);
    expect(verifySignature(secret, header, body, { now })).toBe(false);
    expect(verifySignature(secret, header, body, { now, toleranceSeconds: 600 })).toBe(true);
  });

  it('accepts any matching v1 when several are sent (secret rotation)', () => {
    const header = `t=${t},v1=${'0'.repeat(64)},v1=${computeSignature(secret, t, body)}`;
    expect(verifySignature(secret, header, body, { now })).toBe(true);
  });
});
