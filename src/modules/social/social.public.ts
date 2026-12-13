// Public surface of the social module. Other modules import ONLY from here.
export { SocialModule } from './social.module';
export { MetricService, assertManualEntryAllowed } from './services/metric.service';
export { PlatformMetricsService } from './application/platform-metrics.service';
export { PlatformConnectionService } from './application/platform-connection.service';
export { parsePostUrl } from './domain/post-reference';
export { MetricsUnavailableError } from './domain/unified-metrics';
export type { MetricsUnavailableReason, UnifiedPostMetrics } from './domain/unified-metrics';
export type {
  CampaignViewTotals,
  EngagementReading,
  PostCountedViews,
  PostReadingRecord,
} from './services/metric.service';
export { countViews, COUNTED_VIEWS_RULES } from './domain/counted-views';
export { READ_CADENCE } from './domain/read-cadence';
