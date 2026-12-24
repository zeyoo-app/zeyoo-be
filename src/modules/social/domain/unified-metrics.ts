/**
 * One post's performance in a platform-neutral shape. A count a platform does not
 * expose is null rather than 0, so "unknown" is never mistaken for "none".
 */
export interface UnifiedPostMetrics {
  views: number;
  likes: number | null;
  comments: number | null;
  shares: number | null;
  capturedAt: Date;
  /**
   * Signals for counted views and the risk score, where the platform offers them.
   * Left out or null when it doesn't, so the rule that needs it is skipped.
   */
  /** Unique accounts that saw the post. */
  reach?: number | null;
  /** Views from ads or boosting. */
  paidViews?: number | null;
  /** Average seconds a view lasted. */
  avgWatchSeconds?: number | null;
  /** Share of views (0 to 1) by ISO country code. */
  viewsByCountry?: Record<string, number> | null;
  /** When the post went live, used to pace reads and freeze its counted views. */
  publishedAt?: Date | null;
  /** The post's own text, for the caption check; null when the platform does not give it. */
  caption?: string | null;
  /** How long the video is; null when the platform does not say. */
  durationSeconds?: number | null;
}

export type MetricsUnavailableReason =
  /** The platform has no usable public API, so views must be entered manually. */
  | 'UNSUPPORTED_PLATFORM'
  /** The adapter's platform credentials have not been configured on the server. */
  | 'NOT_CONFIGURED'
  /** The creator must connect (or reconnect) their account before metrics can be read. */
  | 'NEEDS_CREATOR_CONNECTION'
  | 'POST_NOT_FOUND'
  | 'RATE_LIMITED'
  /** The post's counted views are frozen (30 days after posting, or the campaign closed). */
  | 'FROZEN'
  | 'UPSTREAM_ERROR';

/** Raised when a platform's metrics cannot be read; the reason drives the user message. */
export class MetricsUnavailableError extends Error {
  constructor(
    readonly reason: MetricsUnavailableReason,
    message: string,
  ) {
    super(message);
    this.name = 'MetricsUnavailableError';
  }
}
