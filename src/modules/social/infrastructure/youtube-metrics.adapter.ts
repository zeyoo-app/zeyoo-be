import { PostReference } from '../domain/post-reference';
import { CreatorCredentials, PlatformMetricsAdapter } from '../domain/platform-metrics-adapter';
import { MetricsUnavailableError, UnifiedPostMetrics } from '../domain/unified-metrics';
import { FetchFn, fetchJson, toCount } from './fetch-json';

const VIDEOS_ENDPOINT = 'https://www.googleapis.com/youtube/v3/videos';
const ANALYTICS_ENDPOINT = 'https://youtubeanalytics.googleapis.com/v2/reports';
// YouTube Analytics' traffic-source value for views that came from ads.
const ADVERTISING_SOURCE = 'ADVERTISING';
// Analytics needs a start date; nothing a creator posts predates YouTube itself.
const EARLIEST_DATE = '2005-01-01';

interface YouTubeVideosResponse {
  items?: {
    statistics?: Record<string, string | undefined>;
    snippet?: { publishedAt?: string; title?: string; description?: string };
    contentDetails?: { duration?: string };
  }[];
}

interface AnalyticsReport {
  columnHeaders?: { name: string }[];
  rows?: (string | number)[][];
}

/** What only the channel owner can see, through YouTube Analytics. */
interface OwnerSignals {
  avgWatchSeconds: number | null;
  viewsByCountry: Record<string, number> | null;
  paidViews: number | null;
}

const NO_OWNER_SIGNALS: OwnerSignals = {
  avgWatchSeconds: null,
  viewsByCountry: null,
  paidViews: null,
};

/**
 * YouTube Data API v3 `videos.list?part=statistics,snippet,contentDetails`. Public videos need only an
 * API key. Counts arrive as strings; `likeCount`/`commentCount` are omitted when the
 * owner hides them, and YouTube exposes no share count.
 *
 * When the creator has connected YouTube (scope `yt-analytics.readonly`), YouTube
 * Analytics adds average view duration, views by country and ad views (traffic source
 * ADVERTISING). YouTube gives no reach. If Analytics fails the public counts still
 * stand and those signals stay null.
 */
export class YouTubeMetricsAdapter implements PlatformMetricsAdapter {
  readonly platform = 'YOUTUBE' as const;
  readonly requiresCreatorToken = false;
  readonly usesCreatorTokenWhenConnected = true;

  constructor(
    private readonly fetchFn: FetchFn,
    private readonly apiKey: string | undefined,
  ) {}

  isConfigured(): boolean {
    return Boolean(this.apiKey);
  }

  async fetchMetrics(
    post: PostReference,
    credentials: CreatorCredentials | null = null,
  ): Promise<UnifiedPostMetrics> {
    const query = new URLSearchParams({
      part: 'statistics,snippet,contentDetails',
      id: post.postId,
      key: this.apiKey ?? '',
    });
    const body = await fetchJson<YouTubeVideosResponse>(
      this.fetchFn,
      `${VIDEOS_ENDPOINT}?${query}`,
    );
    const item = body.items?.[0];
    const statistics = item?.statistics;
    if (!statistics) {
      throw new MetricsUnavailableError('POST_NOT_FOUND', 'The YouTube video was not found.');
    }
    const views = toCount(statistics.viewCount);
    if (views === null) {
      throw new MetricsUnavailableError('UPSTREAM_ERROR', 'YouTube returned no view count.');
    }
    const owner = credentials
      ? await this.ownerSignals(post.postId, credentials.accessToken)
      : NO_OWNER_SIGNALS;
    const publishedAt = item?.snippet?.publishedAt ? new Date(item.snippet.publishedAt) : null;
    return {
      views,
      likes: toCount(statistics.likeCount),
      comments: toCount(statistics.commentCount),
      shares: null,
      capturedAt: new Date(),
      reach: null,
      ...owner,
      publishedAt: publishedAt && !Number.isNaN(publishedAt.getTime()) ? publishedAt : null,
      caption: item?.snippet
        ? [item.snippet.title, item.snippet.description].filter(Boolean).join('\n')
        : null,
      durationSeconds: secondsFrom(item?.contentDetails?.duration),
    };
  }

  private async ownerSignals(videoId: string, accessToken: string): Promise<OwnerSignals> {
    try {
      const [duration, countries, sources] = await Promise.all([
        this.report(videoId, accessToken, { metrics: 'views,averageViewDuration' }),
        this.report(videoId, accessToken, { metrics: 'views', dimensions: 'country' }),
        this.report(videoId, accessToken, {
          metrics: 'views',
          dimensions: 'insightTrafficSourceType',
        }),
      ]);
      return {
        avgWatchSeconds: numberAt(duration, 0, 'averageViewDuration'),
        viewsByCountry: shares(countries, 'country'),
        paidViews: paidViewsFrom(sources),
      };
    } catch (error) {
      if (error instanceof MetricsUnavailableError) return NO_OWNER_SIGNALS;
      throw error;
    }
  }

  private report(
    videoId: string,
    accessToken: string,
    params: { metrics: string; dimensions?: string },
  ): Promise<AnalyticsReport> {
    const query = new URLSearchParams({
      ids: 'channel==MINE',
      startDate: EARLIEST_DATE,
      endDate: new Date().toISOString().slice(0, 10),
      filters: `video==${videoId}`,
      ...params,
    });
    return fetchJson<AnalyticsReport>(this.fetchFn, `${ANALYTICS_ENDPOINT}?${query}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
  }
}

/** YouTube gives lengths as ISO 8601, e.g. PT1M5S. */
function secondsFrom(duration: string | undefined): number | null {
  const match = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(duration ?? '');
  if (!match) return null;
  const [hours, minutes, seconds] = match.slice(1).map((part) => Number(part ?? 0));
  return hours * 3600 + minutes * 60 + seconds;
}

function columnIndex(report: AnalyticsReport, name: string): number {
  return report.columnHeaders?.findIndex((header) => header.name === name) ?? -1;
}

function numberAt(report: AnalyticsReport, row: number, column: string): number | null {
  const index = columnIndex(report, column);
  const value = index >= 0 ? report.rows?.[row]?.[index] : undefined;
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Turns a views-by-dimension report into each value's share of the views. */
function shares(report: AnalyticsReport, dimension: string): Record<string, number> | null {
  const keyIndex = columnIndex(report, dimension);
  const viewsIndex = columnIndex(report, 'views');
  if (keyIndex < 0 || viewsIndex < 0 || !report.rows?.length) return null;
  const counts = new Map<string, number>();
  for (const row of report.rows) {
    const views = row[viewsIndex];
    if (typeof views === 'number') counts.set(String(row[keyIndex]), views);
  }
  const total = [...counts.values()].reduce((sum, views) => sum + views, 0);
  if (total <= 0) return null;
  return Object.fromEntries([...counts].map(([key, views]) => [key, views / total]));
}

function paidViewsFrom(report: AnalyticsReport): number | null {
  const sourceIndex = columnIndex(report, 'insightTrafficSourceType');
  const viewsIndex = columnIndex(report, 'views');
  if (sourceIndex < 0 || viewsIndex < 0 || !report.rows) return null;
  const advertising = report.rows.find((row) => row[sourceIndex] === ADVERTISING_SOURCE);
  const views = advertising?.[viewsIndex];
  return typeof views === 'number' ? views : 0;
}
