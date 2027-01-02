# The video worker (clipping): prepares uploaded videos, finds moments, and renders and
# checks clips. Runs beside the API, from the same code and settings. See docs/video-worker.md.

FROM node:22-trixie-slim AS build
WORKDIR /app
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
# Prisma picks its engine by the OpenSSL it finds.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates openssl \
  && rm -rf /var/lib/apt/lists/* \
  && corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/api-client/package.json packages/api-client/
COPY prisma prisma
RUN pnpm install --frozen-lockfile
COPY . .
# Leaves only what runs; the scripts are skipped because they need the Prisma CLI.
RUN pnpm build && CI=true pnpm prune --prod --ignore-scripts

FROM node:22-trixie-slim
WORKDIR /app
ENV NODE_ENV=production
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates ffmpeg openssl \
  && rm -rf /var/lib/apt/lists/*
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/dist dist
# The caption fonts.
COPY assets assets
USER node
CMD ["node", "dist/worker.js"]
