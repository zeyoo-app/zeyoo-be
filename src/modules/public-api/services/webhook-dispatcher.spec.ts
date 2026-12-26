import { nextAttemptAt, RETRY_SCHEDULE_MS } from './webhook-dispatcher.service';
import { isPrivateAddress, urlProblem } from '@platform/http/public-url';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

describe('webhook retry schedule', () => {
  const created = new Date('2026-12-13T00:00:00Z');
  const at = (ms: number): Date => new Date(created.getTime() + ms);

  it('spaces retries with growing gaps and stops after 24 hours', () => {
    const gaps = RETRY_SCHEDULE_MS.map((ms, i) => ms - (RETRY_SCHEDULE_MS[i - 1] ?? 0));
    for (let i = 1; i < gaps.length; i += 1) expect(gaps[i]).toBeGreaterThan(gaps[i - 1]);
    expect(RETRY_SCHEDULE_MS[RETRY_SCHEDULE_MS.length - 1]).toBe(24 * HOUR);
  });

  it('schedules the next slot after each failure', () => {
    expect(nextAttemptAt(created, 1, created)).toEqual(at(MINUTE));
    expect(nextAttemptAt(created, 2, at(MINUTE))).toEqual(at(5 * MINUTE));
    expect(nextAttemptAt(created, 7, at(10 * HOUR))).toEqual(at(24 * HOUR));
  });

  it('skips missed slots instead of firing them back to back', () => {
    expect(nextAttemptAt(created, 2, at(3 * HOUR))).toEqual(at(5 * HOUR));
  });

  it('gives up once the 24-hour attempt has failed', () => {
    expect(nextAttemptAt(created, 8, at(24 * HOUR))).toBeNull();
    expect(nextAttemptAt(created, 3, at(25 * HOUR))).toBeNull();
  });
});

describe('webhook URLs', () => {
  it('requires https to a public host in production', () => {
    expect(urlProblem('https://hooks.example.com/zeyoo', true)).toBeNull();
    expect(urlProblem('http://hooks.example.com/zeyoo', true)).toMatch(/https/);
    expect(urlProblem('https://localhost/hook', true)).toMatch(/public/);
    expect(urlProblem('https://10.0.0.5/hook', true)).toMatch(/public/);
    expect(urlProblem('https://user:pw@example.com', true)).toMatch(/password/);
    expect(urlProblem('not a url', true)).toMatch(/full URL/);
  });

  it('allows http://localhost outside production, for local testing', () => {
    expect(urlProblem('http://127.0.0.1:4100/hook', false)).toBeNull();
    expect(urlProblem('http://example.com/hook', false)).toMatch(/https/);
  });

  it('recognises private and loopback addresses', () => {
    for (const ip of [
      '127.0.0.1',
      '10.1.2.3',
      '172.16.0.1',
      '192.168.1.1',
      '169.254.169.254',
      '::1',
      'fd00::1',
      '::ffff:10.0.0.1',
    ]) {
      expect(isPrivateAddress(ip)).toBe(true);
    }
    for (const ip of ['8.8.8.8', '172.32.0.1', '2606:4700::1111']) {
      expect(isPrivateAddress(ip)).toBe(false);
    }
  });
});
