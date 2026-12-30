# Zeyoo Backend

Modular-monolith backend for the Zeyoo creator-marketing platform. One deployable
NestJS application over a single PostgreSQL database. See
[`IMPLEMENTATION_PLAN.md`](./IMPLEMENTATION_PLAN.md) for the full architecture.

## Stack

- **NestJS 11** (TypeScript, strict)
- **PostgreSQL 16** via **Prisma**
- **Redis** (BullMQ jobs, realtime, rate limiting)
- **In-house auth** — Passport JWT access tokens + rotating refresh tokens, argon2 hashing

## Prerequisites

- Node.js 22+
- pnpm (via `corepack enable`)
- ffmpeg, for Clipping campaigns (the video worker's [`Dockerfile`](./Dockerfile) includes it)
- PostgreSQL and Redis (locally: `docker compose -f docker/docker-compose.dev.yml up -d`)

## Getting started

```bash
pnpm install
cp .env.example .env          # then fill in real secrets
pnpm prisma migrate deploy    # apply migrations to the database
pnpm prisma:generate          # generate the Prisma client
pnpm seed                     # optional: create the initial admin user
pnpm dev                      # API on http://localhost:3000/v1
```

OpenAPI docs are served at `http://localhost:3000/docs`. The brand-facing Open API
(`/public/v1`, API-key auth) has its own reference at `http://localhost:3000/public/v1/docs`
(JSON at `/public/v1/openapi.json`).

## Scripts

| Script | Purpose |
|---|---|
| `pnpm dev` | Run the API with reload |
| `pnpm dev:worker` | Run the video worker (needs ffmpeg) |
| `pnpm build` | Compile to `dist/` (rewrites path aliases) |
| `pnpm typecheck` | Type-check without emitting |
| `pnpm lint` | ESLint (includes module-boundary rule) |
| `pnpm test` | Unit + DI-graph tests |
| `pnpm test:e2e` | End-to-end tests against a running Postgres |
| `pnpm openapi:export` | Write `openapi.json` (client-SDK generation) and `openapi.public.json` (Open API reference) |

## Deployment

Two services run from this repository, with the same settings:

- **API** — `pnpm start`, which also runs the database migrations.
- **Video worker** — the [`Dockerfile`](./Dockerfile). Clipping campaigns need it. See
  [`docs/video-worker.md`](./docs/video-worker.md).

## Module layout

Bounded contexts live under `src/modules/*`; each exposes a `*.public.ts` barrel
that is the only surface other modules may import (enforced by ESLint). Shared
kernel code (config, database, auth, rbac, http) lives under `src/platform/*`.

Modules: **iam** (auth, orgs, teams, roles), **campaigns**
(lifecycle, discovery, invitations, categories), **creators** (profiles,
verification, social accounts, directory), **applications** (apply, review),
**submissions** (content + review workflow), **payments** (hexagonal:
double-entry ledger, funding, withdrawals), **billing** (Stripe subscriptions),
**notifications**, **social** (metric ingestion), **media** (assets + clips),
**fraud** (rules-based risk), **analytics** (campaign reports), **disputes**,
**admin**, **ai** (Claude-backed assistants), and **public-api** (the Open API at
`/public/v1`: API keys and scopes, per-key rate limits, idempotent POSTs, request log,
signed webhooks with retries).

## Testing

Unit tests run with no infrastructure. The end-to-end suite boots the whole app
against a local Postgres and exercises every module's endpoints, mocking only the
external gateways (Stripe, Anthropic). Point it at a database with
`E2E_DATABASE_URL` (defaults to `postgresql://zeyoo@127.0.0.1:5544/zeyoo`), then:

```bash
pnpm prisma migrate deploy   # migrations, not db push: they enable PostGIS and add its trigger
pnpm test:e2e
```

The database needs the **PostGIS** extension available (Nearby campaigns use a
`geography` column, a GiST index and `ST_DWithin`); the migration runs
`CREATE EXTENSION postgis`. Render Postgres and the `postgis/postgis` Docker image ship
it; Homebrew's `postgis` bottle is built for `postgresql@18`.
