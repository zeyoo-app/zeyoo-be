import type { SchemaObject } from '@nestjs/swagger/dist/interfaces/open-api-spec.interface';

/** Response schemas for the public reference (the services return plain interfaces). */

const nullable = (schema: SchemaObject): SchemaObject => ({ ...schema, nullable: true });
const string: SchemaObject = { type: 'string' };
const dateTime: SchemaObject = { type: 'string', format: 'date-time' };
const integer: SchemaObject = { type: 'integer' };

export const ERROR_SCHEMA: SchemaObject = {
  type: 'object',
  properties: {
    statusCode: integer,
    error: string,
    code: { type: 'string', example: 'INSUFFICIENT_SCOPE' },
    message: string,
    retryAfterSeconds: integer,
    path: string,
    timestamp: dateTime,
  },
};

export const CAMPAIGN_SCHEMA: SchemaObject = {
  type: 'object',
  properties: {
    id: { type: 'string', format: 'uuid' },
    object: { type: 'string', enum: ['campaign'] },
    title: string,
    description: string,
    goals: nullable(string),
    audience: nullable(string),
    guidelines: nullable(string),
    hashtags: { type: 'array', items: string },
    mentions: { type: 'array', items: string },
    referenceMaterials: {
      type: 'array',
      items: { type: 'object', properties: { name: string, url: string } },
    },
    coverImageUrl: nullable(string),
    categoryId: nullable(string),
    kind: { type: 'string', enum: ['CASH', 'PERK'] },
    contentType: string,
    visibility: { type: 'string', enum: ['PUBLIC', 'INVITE_ONLY'] },
    status: { type: 'string', enum: ['DRAFT', 'PUBLISHED', 'PAUSED', 'CLOSED'] },
    platforms: { type: 'array', items: string },
    startDate: dateTime,
    endDate: dateTime,
    currencyCode: { type: 'string', example: 'USD' },
    budgetAmount: nullable({ ...integer, description: 'Minor units (cents).' }),
    rewardType: nullable(string),
    rewardAmount: nullable({ ...integer, description: 'Minor units (cents).' }),
    maxRewardPerCreatorAmount: nullable(integer),
    perk: nullable({
      type: 'object',
      properties: {
        title: string,
        details: nullable(string),
        quantity: integer,
        claimed: integer,
        minViews: nullable(integer),
        redeemBy: dateTime,
      },
    }),
    submissionCount: integer,
    pendingSubmissionCount: integer,
    publishedAt: nullable(dateTime),
    closedAt: nullable(dateTime),
    createdAt: dateTime,
    updatedAt: dateTime,
  },
};

export const SUBMISSION_SCHEMA: SchemaObject = {
  type: 'object',
  properties: {
    id: { type: 'string', format: 'uuid' },
    object: { type: 'string', enum: ['submission'] },
    campaignId: { type: 'string', format: 'uuid' },
    creatorUserId: { type: 'string', format: 'uuid' },
    status: { type: 'string', enum: ['PENDING', 'APPROVED', 'NEEDS_CHANGES', 'REJECTED'] },
    creator: nullable({
      type: 'object',
      properties: { displayName: string, username: string, avatarUrl: nullable(string) },
    }),
    accountVerified: { type: 'boolean' },
    revisions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: string,
          contentType: string,
          contentUrl: nullable(string),
          note: nullable(string),
          posts: {
            type: 'array',
            items: { type: 'object', properties: { platform: string, url: string } },
          },
          createdAt: dateTime,
        },
      },
    },
    reviews: {
      type: 'array',
      items: {
        type: 'object',
        properties: { decision: string, note: nullable(string), createdAt: dateTime },
      },
    },
    createdAt: dateTime,
    updatedAt: dateTime,
  },
};

export const CREATOR_SCHEMA: SchemaObject = {
  type: 'object',
  description: 'Public profile fields only: never an email, phone number or payout details.',
  properties: {
    id: { type: 'string', format: 'uuid' },
    object: { type: 'string', enum: ['creator'] },
    displayName: string,
    username: string,
    avatarUrl: nullable(string),
    headline: nullable(string),
    bio: nullable(string),
    country: nullable(string),
    verified: { type: 'boolean' },
    accounts: {
      type: 'array',
      items: {
        type: 'object',
        properties: { platform: string, handle: string, verified: { type: 'boolean' } },
      },
    },
    trackRecord: {
      type: 'object',
      properties: { campaignsJoined: integer, approvedSubmissions: integer, memberSince: dateTime },
    },
  },
};

export const REPORT_SCHEMA: SchemaObject = {
  type: 'object',
  properties: {
    campaignId: string,
    title: string,
    currencyCode: string,
    budgetMinor: integer,
    fundedMinor: integer,
    totalViews: integer,
    applications: { type: 'object', properties: { total: integer, approved: integer } },
    submissions: { type: 'object', properties: { total: integer, approved: integer } },
    spentMinor: integer,
    costPerThousandViewsMinor: nullable(integer),
    topCreators: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          creatorUserId: string,
          name: string,
          views: integer,
          accruedMinor: integer,
          paused: { type: 'boolean' },
        },
      },
    },
  },
};

export const PERFORMANCE_SCHEMA: SchemaObject = {
  type: 'object',
  properties: {
    totalViews: integer,
    paid: {
      type: 'array',
      items: { type: 'object', properties: { currencyCode: string, amountMinor: integer } },
    },
    campaigns: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          campaignId: string,
          title: string,
          status: string,
          currencyCode: string,
          budgetMinor: integer,
          views: integer,
          spentMinor: integer,
        },
      },
    },
  },
};

export const WEBHOOK_ENDPOINT_SCHEMA: SchemaObject = {
  type: 'object',
  properties: {
    id: { type: 'string', format: 'uuid' },
    url: string,
    description: nullable(string),
    events: { type: 'array', items: string },
    disabledAt: nullable(dateTime),
    secret: { type: 'string', description: 'Only returned when the endpoint is created.' },
    createdAt: dateTime,
    updatedAt: dateTime,
  },
};

export const WEBHOOK_DELIVERY_SCHEMA: SchemaObject = {
  type: 'object',
  properties: {
    id: string,
    endpointId: string,
    eventId: string,
    eventType: string,
    status: { type: 'string', enum: ['PENDING', 'SUCCEEDED', 'FAILED'] },
    attempts: integer,
    responseStatus: nullable(integer),
    lastError: nullable(string),
    nextAttemptAt: nullable(dateTime),
    lastAttemptAt: nullable(dateTime),
    createdAt: dateTime,
    completedAt: nullable(dateTime),
    payload: { type: 'object' },
  },
};

/** { object: 'list', data: [...], total, limit, offset, hasMore } */
export function listOf(item: SchemaObject): SchemaObject {
  return {
    type: 'object',
    properties: {
      object: { type: 'string', enum: ['list'] },
      data: { type: 'array', items: item },
      total: integer,
      limit: integer,
      offset: integer,
      hasMore: { type: 'boolean' },
    },
  };
}

export function pageOf(item: SchemaObject): SchemaObject {
  return {
    type: 'object',
    properties: {
      items: { type: 'array', items: item },
      total: integer,
      page: integer,
      pageSize: integer,
    },
  };
}
