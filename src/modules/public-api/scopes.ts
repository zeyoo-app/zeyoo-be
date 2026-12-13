/**
 * What an Open API key may do. Read scopes are open to every organization; the write
 * and review scopes need staff to switch on "API write access" for the organization.
 * Nothing here reaches withdrawals, payout details, wallet top-ups, or creators'
 * emails and phone numbers.
 */
export const ApiScope = {
  CampaignsRead: 'campaigns:read',
  CampaignsWrite: 'campaigns:write',
  SubmissionsRead: 'submissions:read',
  SubmissionsReview: 'submissions:review',
  AnalyticsRead: 'analytics:read',
  CreatorsRead: 'creators:read',
  WebhooksManage: 'webhooks:manage',
} as const;

export type ApiScope = (typeof ApiScope)[keyof typeof ApiScope];

export const ALL_SCOPES: readonly ApiScope[] = Object.values(ApiScope);

/** Scopes that need the organization's "API write access" flag. */
export const WRITE_SCOPES: ReadonlySet<ApiScope> = new Set([
  ApiScope.CampaignsWrite,
  ApiScope.SubmissionsReview,
]);

export function isApiScope(value: string): value is ApiScope {
  return (ALL_SCOPES as readonly string[]).includes(value);
}

/** Requests a minute per key. */
export const STANDARD_RATE_LIMIT = 60;
export const ENTERPRISE_RATE_LIMIT = 600;

/** Every key starts with this, so leaked keys are easy to recognise and scan for. */
export const API_KEY_PREFIX = 'zk_live_';

/** The events webhooks can subscribe to. */
export const WebhookEvent = {
  CampaignPublished: 'campaign.published',
  CampaignClosed: 'campaign.closed',
  SubmissionCreated: 'submission.created',
  SubmissionApproved: 'submission.approved',
  SubmissionRejected: 'submission.rejected',
  MetricsUpdated: 'metrics.updated',
} as const;

export type WebhookEvent = (typeof WebhookEvent)[keyof typeof WebhookEvent];

export const ALL_WEBHOOK_EVENTS: readonly WebhookEvent[] = Object.values(WebhookEvent);

/** Sent only by "Send test event", to one endpoint, so a brand can check its signature code. */
export const PING_EVENT = 'ping';
