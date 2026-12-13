import { freezeAt, isDueToFreeze, nextReadAt } from './read-cadence';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const posted = new Date('2026-12-01T00:00:00Z');
const after = (ms: number) => new Date(posted.getTime() + ms);

describe('read cadence', () => {
  it('reads hourly for the first 48 hours', () => {
    expect(nextReadAt(posted, after(0))).toEqual(after(HOUR));
    expect(nextReadAt(posted, after(47 * HOUR))).toEqual(after(48 * HOUR));
  });

  it('reads every 6 hours from 48 hours to day 14', () => {
    expect(nextReadAt(posted, after(48 * HOUR))).toEqual(after(54 * HOUR));
    expect(nextReadAt(posted, after(13 * DAY))).toEqual(after(13 * DAY + 6 * HOUR));
  });

  it('reads daily from day 14', () => {
    expect(nextReadAt(posted, after(14 * DAY))).toEqual(after(15 * DAY));
    expect(nextReadAt(posted, after(29 * DAY))).toEqual(after(30 * DAY));
  });

  it('freezes counted views 30 days after posting', () => {
    expect(freezeAt(posted)).toEqual(after(30 * DAY));
    expect(isDueToFreeze(posted, after(30 * DAY - 1))).toBe(false);
    expect(isDueToFreeze(posted, after(30 * DAY))).toBe(true);
  });
});
