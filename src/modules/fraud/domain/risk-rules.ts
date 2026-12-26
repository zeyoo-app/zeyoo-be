import { RiskLevel } from '@prisma/client';

export interface EngagementMetrics {
  views: number;
  likes: number;
  comments: number;
  shares: number;
}

/**
 * Deterministic authenticity heuristic (launch-phase rules engine). More
 * interactions than views is physically impossible and signals fake engagement;
 * interactions with zero views is suspicious.
 */
export function assessEngagement(metrics: EngagementMetrics): RiskLevel {
  const interactions = metrics.likes + metrics.comments + metrics.shares;
  if (metrics.views > 0 && interactions > metrics.views) {
    return 'HIGH';
  }
  if (metrics.views === 0 && interactions > 0) {
    return 'MEDIUM';
  }
  return 'LOW';
}

/**
 * Starting thresholds for the view-risk score (spec §7), to be tuned on real data
 * after launch. Each rule that fires adds its points; the total is capped at 100.
 */
export const VIEW_RISK_RULES = {
  /** Views grew more than this many times the post's usual growth between two reads… */
  spikeGrowthMultiple: 10,
  /** …while likes plus comments grew less than this share of that multiple. */
  spikeEngagementMatchShare: 0.5,
  /** Reads closer than this are skipped: a few views in a few seconds is not a rate. */
  spikeMinGapHours: 0.5,
  /** Likes plus comments per view below this… */
  hollowEngagementRate: 0.002,
  /** …once the post has at least this many views. */
  hollowEngagementMinViews: 10_000,
  /** More than this share of views from outside the campaign's target countries. */
  outOfTargetShare: 0.6,
  /** Average view shorter than this many seconds. */
  minAvgWatchSeconds: 2,
  points: {
    INTERACTIONS_EXCEED_VIEWS: 100,
    INTERACTIONS_WITHOUT_VIEWS: 40,
    SPIKE: 40,
    HOLLOW_ENGAGEMENT: 40,
    WRONG_AUDIENCE: 40,
    NO_WATCHING: 40,
  },
  /** Score bands: below `medium` is LOW (paid), below `high` MEDIUM (brand warned), else HIGH. */
  mediumScore: 40,
  highScore: 70,
  maxScore: 100,
} as const;

const MS_PER_HOUR = 3_600_000;

export type ViewRiskSignal = keyof typeof VIEW_RISK_RULES.points;

/** One read of a post, as the risk rules see it. */
export interface PostReading extends EngagementMetrics {
  capturedAt: Date;
  avgWatchSeconds?: number | null;
  /** Share of views (0 to 1) by ISO country code. */
  viewsByCountry?: Record<string, number> | null;
}

export interface ViewRiskInput {
  /** The post's reads, oldest first; the last one is the read being scored. */
  readings: PostReading[];
  /** The campaign's target countries (ISO codes); null or empty when it has none. */
  targetCountries?: string[] | null;
}

export interface ViewRisk {
  score: number;
  level: RiskLevel;
  signals: ViewRiskSignal[];
}

/** Maps a 0–100 score onto the level that decides what happens to earnings. */
export function riskLevelForScore(score: number): RiskLevel {
  if (score >= VIEW_RISK_RULES.highScore) return 'HIGH';
  if (score >= VIEW_RISK_RULES.mediumScore) return 'MEDIUM';
  return 'LOW';
}

/**
 * Scores one post's latest read from the signals its platform gives. A rule whose
 * signal is missing is skipped, never failed.
 */
export function scoreViewRisk(input: ViewRiskInput): ViewRisk {
  const latest = input.readings.at(-1);
  if (!latest) {
    return { score: 0, level: 'LOW', signals: [] };
  }
  const signals: ViewRiskSignal[] = [];
  const engagementLevel = assessEngagement(latest);
  if (engagementLevel === 'HIGH') signals.push('INTERACTIONS_EXCEED_VIEWS');
  if (engagementLevel === 'MEDIUM') signals.push('INTERACTIONS_WITHOUT_VIEWS');
  if (isSpike(input.readings)) signals.push('SPIKE');
  if (isHollow(latest)) signals.push('HOLLOW_ENGAGEMENT');
  if (isWrongAudience(latest, input.targetCountries)) signals.push('WRONG_AUDIENCE');
  if (isNotWatched(latest)) signals.push('NO_WATCHING');

  const total = signals.reduce((sum, signal) => sum + VIEW_RISK_RULES.points[signal], 0);
  const score = Math.min(VIEW_RISK_RULES.maxScore, total);
  return { score, level: riskLevelForScore(score), signals };
}

function engagementOf(reading: EngagementMetrics): number {
  return reading.likes + reading.comments;
}

/** Growth per hour between two reads; null when they are not in time order. */
function ratePerHour(
  from: PostReading,
  to: PostReading,
  count: (reading: PostReading) => number,
): number | null {
  const hours = (to.capturedAt.getTime() - from.capturedAt.getTime()) / MS_PER_HOUR;
  return hours > 0 ? Math.max(0, count(to) - count(from)) / hours : null;
}

/**
 * The last read's view growth against the post's usual growth (the average over the
 * reads before it). Needs at least three reads and some usual growth to compare with.
 */
function isSpike(allReadings: PostReading[]): boolean {
  const readings = spaced(allReadings);
  if (readings.length < 3) return false;
  const views = (reading: PostReading): number => reading.views;
  const viewRates: number[] = [];
  const engagementRates: number[] = [];
  for (let i = 1; i < readings.length; i += 1) {
    const viewRate = ratePerHour(readings[i - 1], readings[i], views);
    const engagementRate = ratePerHour(readings[i - 1], readings[i], engagementOf);
    if (viewRate === null || engagementRate === null) return false;
    viewRates.push(viewRate);
    engagementRates.push(engagementRate);
  }
  const latestViewRate = viewRates.pop() as number;
  const latestEngagementRate = engagementRates.pop() as number;
  const usualViewRate = average(viewRates);
  if (usualViewRate <= 0) return false;
  const viewMultiple = latestViewRate / usualViewRate;
  if (viewMultiple <= VIEW_RISK_RULES.spikeGrowthMultiple) return false;
  const usualEngagementRate = average(engagementRates);
  if (usualEngagementRate <= 0) {
    // No usual engagement growth to compare with: any rise at all counts as matching.
    return latestEngagementRate <= 0;
  }
  const engagementMultiple = latestEngagementRate / usualEngagementRate;
  return engagementMultiple < viewMultiple * VIEW_RISK_RULES.spikeEngagementMatchShare;
}

/** The last read and, going back from it, only reads far enough apart to measure growth. */
function spaced(readings: PostReading[]): PostReading[] {
  const kept: PostReading[] = [];
  for (const reading of [...readings].reverse()) {
    const next = kept.at(0);
    const gapMs = next ? next.capturedAt.getTime() - reading.capturedAt.getTime() : Infinity;
    if (gapMs >= VIEW_RISK_RULES.spikeMinGapHours * MS_PER_HOUR) kept.unshift(reading);
  }
  return kept;
}

function isHollow(reading: PostReading): boolean {
  if (reading.views < VIEW_RISK_RULES.hollowEngagementMinViews) return false;
  return engagementOf(reading) / reading.views < VIEW_RISK_RULES.hollowEngagementRate;
}

function isWrongAudience(reading: PostReading, targetCountries?: string[] | null): boolean {
  const byCountry = reading.viewsByCountry;
  if (!byCountry || !targetCountries?.length || Object.keys(byCountry).length === 0) {
    return false;
  }
  const targets = new Set(targetCountries.map((code) => code.toUpperCase()));
  const outside = Object.entries(byCountry)
    .filter(([code]) => !targets.has(code.toUpperCase()))
    .reduce((sum, [, share]) => sum + share, 0);
  return outside > VIEW_RISK_RULES.outOfTargetShare;
}

function isNotWatched(reading: PostReading): boolean {
  const seconds = reading.avgWatchSeconds;
  if (seconds === null || seconds === undefined || reading.views === 0) return false;
  return seconds < VIEW_RISK_RULES.minAvgWatchSeconds;
}

function average(values: number[]): number {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
}
