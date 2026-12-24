import { z } from 'zod';

const secondsFromString = z.coerce.number().int().positive();

export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),

  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().url(),

  JWT_ACCESS_SECRET: z.string().min(16),
  JWT_ACCESS_TTL: secondsFromString.default(900),
  JWT_REFRESH_SECRET: z.string().min(16),
  JWT_REFRESH_TTL: secondsFromString.default(1_209_600),

  STRIPE_SECRET_KEY: z.string().min(1),
  STRIPE_WEBHOOK_SECRET: z.string().min(1),
  // Stripe signs each webhook endpoint with its own secret. Set this when the billing
  // endpoint is registered separately; otherwise STRIPE_WEBHOOK_SECRET is used for both.
  STRIPE_BILLING_WEBHOOK_SECRET: z.string().optional(),
  // Currencies Zeyoo works in, comma-separated; the first is the default. Any two-decimal
  // currency Stripe can charge is allowed (see platform/currency). Launch: USD only.
  SUPPORTED_CURRENCIES: z.string().default('USD'),
  // Temporary launch switch: records funding as succeeded and runs the normal
  // fulfillment path without contacting Stripe. Keep false once Stripe is live.
  PAYMENTS_BYPASS_STRIPE: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),

  // Outreach negotiation (spec §9): whether a creator's agreed rate may be higher than
  // the campaign's standard reward. Undecided by the Client, so off by default.
  OUTREACH_ALLOW_RATE_ABOVE_STANDARD: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),

  APP_WEB_URL: z.string().url().default('http://localhost:3000'),
  // Extra browser origins allowed to call the API (comma-separated, e.g. the www
  // and apex web domains). APP_WEB_URL is always allowed.
  CORS_ORIGINS: z.string().default(''),

  // Image uploads (brand logos, campaign covers) are stored in Cloudflare R2.
  // PUBLIC_ASSET_BASE_URL is the bucket's public origin (a custom domain or the
  // r2.dev URL); an object's URL is that base plus its key.
  R2_ACCOUNT_ID: z.string().min(1),
  R2_ACCESS_KEY_ID: z.string().min(1),
  R2_SECRET_ACCESS_KEY: z.string().min(1),
  R2_BUCKET: z.string().min(1),
  PUBLIC_ASSET_BASE_URL: z.string().url(),

  // From-address for transactional email (verification codes, password resets).
  // Accepts a bare address or display-name form; the adapter splits the two.
  MAIL_FROM: z.string().default('Zeyoo <no-reply@zeyoo.app>'),

  // Transactional email delivery for verification codes and password resets.
  // `auto` uses Plunk whenever an API key is present and otherwise falls back to
  // logging codes (fine in development, refused in production). The sender domain
  // in MAIL_FROM must be verified in the Plunk project. Point this at another
  // adapter to migrate.
  MAIL_PROVIDER: z.enum(['auto', 'log', 'plunk']).default('auto'),
  PLUNK_API_KEY: z.string().optional(),

  // SMS delivery for phone-number sign-in. `auto` uses Twilio whenever its
  // credentials are present and otherwise falls back to logging codes (fine in
  // development, never in production). Point this at another adapter to migrate.
  SMS_PROVIDER: z.enum(['auto', 'log', 'twilio']).default('auto'),
  TWILIO_ACCOUNT_SID: z.string().optional(),
  TWILIO_AUTH_TOKEN: z.string().optional(),
  TWILIO_FROM_NUMBER: z.string().optional(),

  // Social sign-in. Comma-separated list of accepted OAuth client IDs (audiences)
  // per provider — one per platform (iOS / Android / web). When a provider's list
  // is empty in production, that provider's endpoint is disabled.
  GOOGLE_OAUTH_CLIENT_IDS: z.string().default(''),
  APPLE_OAUTH_CLIENT_IDS: z.string().default(''),

  // Enterprise single sign-on (SAML/OIDC) through a self-hosted Ory Polis service.
  // Without POLIS_API_KEY the SSO endpoints answer "not configured".
  // POLIS_URL is how the API reaches Polis (may be a private address);
  // POLIS_EXTERNAL_URL is Polis's public address, used for browser redirects and the
  // ACS / redirect URLs shown to customers (defaults to POLIS_URL).
  POLIS_URL: z.string().url().default('http://localhost:5225'),
  POLIS_EXTERNAL_URL: z.string().url().optional(),
  POLIS_API_KEY: z.string().optional(),
  // Must equal Polis's CLIENT_SECRET_VERIFIER; sent as the client secret on token exchange.
  POLIS_CLIENT_SECRET_VERIFIER: z.string().default('dummy'),
  // Groups Zeyoo's connections inside Polis (tenant = organization id).
  POLIS_PRODUCT: z.string().min(1).default('zeyoo'),
  // The SAML entity ID (audience); must equal Polis's SAML_AUDIENCE.
  POLIS_SAML_AUDIENCE: z.string().min(1).default('https://saml.boxyhq.com'),
  // This API's public origin, so Polis can send people back to /v1/auth/sso/callback.
  API_PUBLIC_URL: z.string().url().default('http://localhost:3000'),
  // Where an SSO sign-in may land besides APP_WEB_URL: app deep-link prefixes and
  // extra web origins, comma-separated.
  SSO_ALLOWED_REDIRECTS: z.string().default('zeyoo://'),

  // Reading a post's views from each platform. Every key is optional: a platform
  // whose key is missing falls back to manual view entry. YouTube and X use an
  // app-level key; Instagram and TikTok also need each creator to connect their own
  // account (OAuth), which is why they have an app id/secret pair and a redirect URI.
  YOUTUBE_API_KEY: z.string().optional(),
  X_BEARER_TOKEN: z.string().optional(),
  TIKTOK_CLIENT_KEY: z.string().optional(),
  TIKTOK_CLIENT_SECRET: z.string().optional(),
  INSTAGRAM_APP_ID: z.string().optional(),
  INSTAGRAM_APP_SECRET: z.string().optional(),
  // Creator account connection for YouTube (a Google OAuth client with the YouTube Data
  // API enabled) and Snapchat (Snap Login Kit). Same redirect URI as the others.
  YOUTUBE_OAUTH_CLIENT_ID: z.string().optional(),
  YOUTUBE_OAUTH_CLIENT_SECRET: z.string().optional(),
  SNAPCHAT_CLIENT_ID: z.string().optional(),
  SNAPCHAT_CLIENT_SECRET: z.string().optional(),
  // Where Instagram/TikTok send the creator back after they authorise (a page on
  // the web app that forwards the code to the API).
  SOCIAL_OAUTH_REDIRECT_URI: z.string().url().optional(),
  // 32-byte key, base64 or hex, that encrypts creators' stored platform tokens and
  // signs the OAuth state. Without it, account connection is disabled.
  SOCIAL_TOKEN_ENCRYPTION_KEY: z.string().optional(),
  // Geocodes company store addresses for Perk campaigns ("Nearest to me"). Without it
  // the client must send the store's coordinates (e.g. a pin dropped on a map). Also
  // powers the city and district search in Nearby (Places API, New).
  GOOGLE_MAPS_API_KEY: z.string().optional(),

  // Withdrawal tiers (KYC). Placeholder amounts for the Client to set, all in whole SAR.
  // Withdrawals in other currencies are converted with KYC_RATES_TO_SAR before checking.
  KYC_TIER1_MONTHLY_LIMIT_SAR: z.coerce.number().int().nonnegative().default(10_000),
  KYC_TIER2_MONTHLY_LIMIT_SAR: z.coerce.number().int().nonnegative().default(50_000),
  KYC_INSTANT_DAILY_LIMIT_SAR: z.coerce.number().int().nonnegative().default(5_000),
  // Instant withdrawal fee in basis points (150 = 1.5%) with a floor in whole SAR.
  KYC_INSTANT_FEE_BPS: z.coerce.number().int().min(0).max(10_000).default(150),
  KYC_INSTANT_FEE_MIN_SAR: z.coerce.number().nonnegative().default(5),
  // Tier 2 requirements besides the ID check.
  KYC_TIER2_MIN_ACCOUNT_DAYS: z.coerce.number().int().nonnegative().default(30),
  KYC_TIER2_MIN_APPROVED_SUBMISSIONS: z.coerce.number().int().nonnegative().default(3),
  // SAR per one unit of each currency, comma-separated CODE:RATE (SAR is pegged to USD).
  KYC_RATES_TO_SAR: z.string().default('USD:3.75,SAR:1'),
  // Local SAR payout provider (Moyasar or Tap, not chosen yet) for instant SAR
  // withdrawals. Off by default: until it is on, every payout goes through Stripe.
  LOCAL_SAR_PAYOUTS_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),

  // Minutes between checks for posts due a view read (posts are read hourly for 48 hours,
  // every 6 hours to day 14, then daily), so keep it at 60 or less; 0 disables it.
  VIEW_SYNC_INTERVAL_MINUTES: z.coerce.number().int().nonnegative().default(15),

  // Video work (clipping). Jobs run where MEDIA_WORKER is on; `auto` means only in the
  // worker process (start:worker), never in the API servers. Needs ffmpeg installed.
  MEDIA_WORKER: z.enum(['auto', 'on', 'off']).default('auto'),
  MEDIA_WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(8).default(1),
  FFMPEG_PATH: z.string().min(1).default('ffmpeg'),
  FFPROBE_PATH: z.string().min(1).default('ffprobe'),
  // Speech to text for "Find clips": ElevenLabs Scribe, or a self-hosted Whisper server with
  // the OpenAI transcription API (WHISPER_BASE_URL ends in /v1). `auto` takes whichever is
  // set up, Scribe first; without either, "Find clips" is off and clippers cut by hand.
  // `sample` returns made-up words and is refused in production.
  SPEECH_PROVIDER: z.enum(['auto', 'elevenlabs', 'whisper', 'sample']).default('auto'),
  ELEVENLABS_API_KEY: z.string().optional(),
  ELEVENLABS_SPEECH_MODEL: z.string().min(1).default('scribe_v2'),
  WHISPER_BASE_URL: z.string().url().optional(),
  WHISPER_API_KEY: z.string().optional(),
  WHISPER_MODEL: z.string().min(1).default('large-v3'),

  // AI assistants. LLM_PROVIDER picks the default provider; staff can switch the
  // provider and model at runtime from the admin console (among configured ones).
  LLM_PROVIDER: z.enum(['ollama', 'anthropic']).default('ollama'),
  // Ollama: a local server (no key) or Ollama Cloud (https://ollama.com, with a key).
  OLLAMA_BASE_URL: z.string().url().default('http://localhost:11434'),
  OLLAMA_API_KEY: z.string().optional(),
  OLLAMA_MODEL: z.string().min(1).default('gpt-oss:20b'),
  ANTHROPIC_API_KEY: z.string().optional(),
  ANTHROPIC_MODEL: z.string().min(1).default('claude-opus-5-5'),
  // One model call, and a whole assistant run (calls, repairs and tool rounds).
  AI_REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
  AI_RUN_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),
  AI_MAX_RETRIES: z.coerce.number().int().min(0).max(5).default(2),
  AI_CONTEXT_TOKENS: z.coerce.number().int().positive().default(8192),
  AI_MAX_OUTPUT_TOKENS: z.coerce.number().int().positive().default(4096),
});

export type Env = z.infer<typeof envSchema>;

export function validateEnv(raw: Record<string, unknown>): Env {
  const result = envSchema.safeParse(raw);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`)
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }
  return result.data;
}
