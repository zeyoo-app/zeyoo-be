import { countViews } from './counted-views';

describe('countViews', () => {
  it('counts every view when the platform gives no reach or paid split', () => {
    expect(countViews({ views: 5_000 })).toEqual({ countedViews: 5_000, exclusions: [] });
    expect(countViews({ views: 5_000, reach: null, paidViews: null })).toEqual({
      countedViews: 5_000,
      exclusions: [],
    });
  });

  it('takes paid views out', () => {
    expect(countViews({ views: 10_000, paidViews: 2_500 })).toEqual({
      countedViews: 7_500,
      exclusions: [{ reason: 'PAID_VIEWS', views: 2_500 }],
    });
  });

  it('never takes out more paid views than there are views', () => {
    expect(countViews({ views: 100, paidViews: 400 })).toEqual({
      countedViews: 0,
      exclusions: [{ reason: 'PAID_VIEWS', views: 100 }],
    });
  });

  it('caps views at reach × 1.5 so a small group looping a video is not paid', () => {
    expect(countViews({ views: 9_000, reach: 2_000 })).toEqual({
      countedViews: 3_000,
      exclusions: [{ reason: 'REPEAT_VIEWERS', views: 6_000 }],
    });
  });

  it('allows normal rewatching under the cap', () => {
    expect(countViews({ views: 2_900, reach: 2_000 })).toEqual({
      countedViews: 2_900,
      exclusions: [],
    });
  });

  it('takes paid views out before applying the cap, recording each reason', () => {
    expect(countViews({ views: 10_000, paidViews: 4_000, reach: 3_000 })).toEqual({
      countedViews: 4_500,
      exclusions: [
        { reason: 'PAID_VIEWS', views: 4_000 },
        { reason: 'REPEAT_VIEWERS', views: 1_500 },
      ],
    });
  });

  it('rounds the cap down to whole views', () => {
    expect(countViews({ views: 100, reach: 3 }).countedViews).toBe(4);
  });
});
