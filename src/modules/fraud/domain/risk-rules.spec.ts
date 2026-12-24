import {
  assessEngagement,
  PostReading,
  riskLevelForScore,
  scoreViewRisk,
  VIEW_RISK_RULES,
} from './risk-rules';

describe('assessEngagement', () => {
  it('flags more interactions than views as HIGH risk', () => {
    expect(assessEngagement({ views: 100, likes: 90, comments: 30, shares: 10 })).toBe('HIGH');
  });

  it('flags interactions with no views as MEDIUM risk', () => {
    expect(assessEngagement({ views: 0, likes: 5, comments: 0, shares: 0 })).toBe('MEDIUM');
  });

  it('treats plausible engagement as LOW risk', () => {
    expect(assessEngagement({ views: 1000, likes: 100, comments: 20, shares: 5 })).toBe('LOW');
  });
});

const HOUR = 3_600_000;
const start = Date.UTC(2026, 11, 1);
const read = (
  hours: number,
  views: number,
  likes: number,
  extra: Partial<PostReading> = {},
): PostReading => ({
  views,
  likes,
  comments: 0,
  shares: 0,
  capturedAt: new Date(start + hours * HOUR),
  ...extra,
});

/** Steady growth: +1,000 views and +50 likes an hour. */
const steady = [read(0, 1_000, 50), read(1, 2_000, 100), read(2, 3_000, 150)];

describe('scoreViewRisk', () => {
  it('scores nothing with no reads', () => {
    expect(scoreViewRisk({ readings: [] })).toEqual({ score: 0, level: 'LOW', signals: [] });
  });

  it('scores healthy reads as low risk (paid as normal)', () => {
    expect(scoreViewRisk({ readings: [...steady, read(3, 4_000, 200)] })).toEqual({
      score: 0,
      level: 'LOW',
      signals: [],
    });
  });

  describe('interactions exceed views (existing rule)', () => {
    it('scores it high on its own', () => {
      expect(scoreViewRisk({ readings: [read(0, 100, 500)] })).toMatchObject({
        score: 100,
        level: 'HIGH',
        signals: ['INTERACTIONS_EXCEED_VIEWS'],
      });
    });

    it('scores interactions with no views as medium, as today', () => {
      expect(scoreViewRisk({ readings: [read(0, 0, 5)] })).toMatchObject({
        score: 40,
        level: 'MEDIUM',
        signals: ['INTERACTIONS_WITHOUT_VIEWS'],
      });
    });
  });

  describe('spike', () => {
    it('fires when views jump over 10× the usual growth with no matching likes', () => {
      // Usual +1,000/h, then +12,000 in an hour while likes add only 10.
      const risk = scoreViewRisk({ readings: [...steady, read(3, 15_000, 160)] });
      expect(risk.signals).toContain('SPIKE');
      expect(risk.level).toBe('MEDIUM');
    });

    it('does not fire when likes and comments rise with the views', () => {
      // Views ×12, likes ×12 as well: a post going viral.
      const risk = scoreViewRisk({ readings: [...steady, read(3, 15_000, 750)] });
      expect(risk.signals).not.toContain('SPIKE');
    });

    it('does not fire at exactly 10× the usual growth', () => {
      const risk = scoreViewRisk({ readings: [...steady, read(3, 13_000, 151)] });
      expect(risk.signals).not.toContain('SPIKE');
    });

    it('is not set off by two reads seconds apart', () => {
      const usual = [read(0, 0, 0), read(1, 1_000, 50), read(2, 2_000, 100)];
      const secondsLater = read(2.002, 2_060, 100);
      const risk = scoreViewRisk({ readings: [...usual, secondsLater] });
      expect(risk.signals).not.toContain('SPIKE');
    });

    it('compares growth per hour, so a longer gap is not a spike', () => {
      // +10,000 over 10 hours is the usual +1,000/h.
      const risk = scoreViewRisk({ readings: [...steady, read(12, 13_000, 151)] });
      expect(risk.signals).not.toContain('SPIKE');
    });

    it('is skipped without enough reads to know the usual growth', () => {
      const risk = scoreViewRisk({ readings: [read(0, 1_000, 50), read(1, 90_000, 51)] });
      expect(risk.signals).not.toContain('SPIKE');
    });

    it('fires when there was no usual engagement growth and still none', () => {
      const flat = [read(0, 1_000, 0), read(1, 1_100, 0), read(2, 1_200, 0)];
      expect(scoreViewRisk({ readings: [...flat, read(3, 9_000, 0)] }).signals).toContain('SPIKE');
      expect(scoreViewRisk({ readings: [...flat, read(3, 9_000, 30)] }).signals).not.toContain(
        'SPIKE',
      );
    });
  });

  describe('hollow engagement', () => {
    it('fires under 0.2% likes plus comments per view past 10,000 views', () => {
      expect(scoreViewRisk({ readings: [read(0, 20_000, 39)] })).toMatchObject({
        score: 40,
        level: 'MEDIUM',
        signals: ['HOLLOW_ENGAGEMENT'],
      });
    });

    it('counts comments as well as likes', () => {
      const risk = scoreViewRisk({ readings: [read(0, 20_000, 20, { comments: 20 })] });
      expect(risk.signals).not.toContain('HOLLOW_ENGAGEMENT');
    });

    it('does not fire below 10,000 views', () => {
      expect(scoreViewRisk({ readings: [read(0, 9_999, 0)] }).signals).toEqual([]);
    });
  });

  describe('wrong audience', () => {
    const lastRead = (viewsByCountry: Record<string, number> | null) =>
      read(0, 5_000, 250, { viewsByCountry });

    it('fires when over 60% of views come from outside the target countries', () => {
      const risk = scoreViewRisk({
        readings: [lastRead({ AE: 0.3, IN: 0.5, PK: 0.2 })],
        targetCountries: ['AE', 'SA'],
      });
      expect(risk).toMatchObject({ score: 40, level: 'MEDIUM', signals: ['WRONG_AUDIENCE'] });
    });

    it('does not fire at 60% or less outside', () => {
      const risk = scoreViewRisk({
        readings: [lastRead({ ae: 0.4, IN: 0.6 })],
        targetCountries: ['AE'],
      });
      expect(risk.signals).not.toContain('WRONG_AUDIENCE');
    });

    it('is skipped when the platform gives no countries or the campaign has no targets', () => {
      expect(
        scoreViewRisk({ readings: [lastRead(null)], targetCountries: ['AE'] }).signals,
      ).toEqual([]);
      expect(
        scoreViewRisk({ readings: [lastRead({ IN: 1 })], targetCountries: null }).signals,
      ).toEqual([]);
      expect(
        scoreViewRisk({ readings: [lastRead({ IN: 1 })], targetCountries: [] }).signals,
      ).toEqual([]);
    });
  });

  describe('no watching', () => {
    it('fires when the average view lasts under 2 seconds', () => {
      const risk = scoreViewRisk({ readings: [read(0, 5_000, 250, { avgWatchSeconds: 1.4 })] });
      expect(risk).toMatchObject({ score: 40, level: 'MEDIUM', signals: ['NO_WATCHING'] });
    });

    it('does not fire at 2 seconds or more', () => {
      const risk = scoreViewRisk({ readings: [read(0, 5_000, 250, { avgWatchSeconds: 2 })] });
      expect(risk.signals).toEqual([]);
    });

    it('is skipped when the platform gives no watch time', () => {
      const risk = scoreViewRisk({ readings: [read(0, 5_000, 250, { avgWatchSeconds: null })] });
      expect(risk.signals).toEqual([]);
    });
  });

  it('adds signals up: two together reach high (earnings pause)', () => {
    const risk = scoreViewRisk({
      readings: [read(0, 20_000, 10, { avgWatchSeconds: 1 })],
    });
    expect(risk).toMatchObject({
      score: 80,
      level: 'HIGH',
      signals: ['HOLLOW_ENGAGEMENT', 'NO_WATCHING'],
    });
  });

  it('caps the score at 100', () => {
    const risk = scoreViewRisk({
      readings: [read(0, 20_000, 30_000, { avgWatchSeconds: 1 })],
    });
    expect(risk.score).toBe(100);
  });
});

describe('riskLevelForScore', () => {
  it('maps 0–39 to LOW, 40–69 to MEDIUM and 70+ to HIGH', () => {
    expect(riskLevelForScore(0)).toBe('LOW');
    expect(riskLevelForScore(VIEW_RISK_RULES.mediumScore - 1)).toBe('LOW');
    expect(riskLevelForScore(40)).toBe('MEDIUM');
    expect(riskLevelForScore(69)).toBe('MEDIUM');
    expect(riskLevelForScore(70)).toBe('HIGH');
    expect(riskLevelForScore(100)).toBe('HIGH');
  });
});
