import { headStartEnds } from './head-start';

const at = (hours: number): Date => new Date(Date.UTC(2026, 11, 20, hours));

describe('headStartEnds', () => {
  it('holds others for 24 hours after the first Elite invitation', () => {
    const given = { hasHeadStart: false, firstHeadStartInviteAt: at(0) };
    expect(headStartEnds({ ...given, now: at(5) })).toEqual(at(24));
    expect(headStartEnds({ ...given, now: at(24) })).toBeNull();
  });

  it('never holds an Elite creator, or anyone when no Elite creator was invited', () => {
    expect(
      headStartEnds({ hasHeadStart: true, firstHeadStartInviteAt: at(0), now: at(1) }),
    ).toBeNull();
    expect(
      headStartEnds({ hasHeadStart: false, firstHeadStartInviteAt: null, now: at(1) }),
    ).toBeNull();
  });
});
