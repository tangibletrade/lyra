# syntax=docker/dockerfile:1
# Lyra — single-container image: builds the Next.js web app and runs it next to
# the engine (REST/WS/MCP/render) in one process group. Behind a reverse proxy
# (see Caddyfile) both are served under ONE origin, so the browser only ever
# talks to Caddy.
#
# Multi-stage:
#   deps   — install the full workspace (dev deps included; the engine runs from
#            TS via tsx and the web build needs the toolchain).
#   build  — compile the timeline package + `next build` the web app with the
#            CLOUD public env baked in (NEXT_PUBLIC_* is inlined at build time).
#   runtime— slim-ish node:24 with headless-Chrome runtime libs for Remotion,
#            the built app, and node_modules. Engine runs via tsx.
#
# node:24-bookworm (NOT -slim) so the Remotion/Chromium runtime has its libs;
# we still add the explicit list below to be safe across base-image drift.

# ----------------------------------------------------------------------------- deps
FROM node:24-bookworm AS deps
WORKDIR /app

# Only copy manifests first for a cacheable install layer.
COPY package.json package-lock.json ./
COPY apps/web/package.json apps/web/
COPY apps/engine/package.json apps/engine/
COPY packages/timeline/package.json packages/timeline/
COPY packages/compositions/package.json packages/compositions/
RUN npm ci

# ----------------------------------------------------------------------------- build
FROM node:24-bookworm AS build
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .

# Single-origin cloud build: an EMPTY engine URL makes every web→engine request
# same-origin relative (`/api`, `/ws`, `/media`, `/mcp`), which Caddy proxies to
# the engine. NEXT_PUBLIC_* is inlined into the client bundle at build time, so
# it MUST be set here (not just at runtime).
ENV NEXT_PUBLIC_LYRA_CLOUD=1
ENV NEXT_PUBLIC_ENGINE_URL=""
ENV NODE_ENV=production

# Build the workspace timeline package first, then the web app.
RUN npm run build -w @lyra/timeline
RUN npm run build -w web

# ----------------------------------------------------------------------------- runtime
FROM node:24-bookworm AS runtime
WORKDIR /app
ENV NODE_ENV=production

# Remotion headless-chrome runtime deps (same set the personal Dockerfile used).
RUN apt-get update && apt-get install -y --no-install-recommends \
    libnss3 libdbus-1-3 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 \
    libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 \
    libpango-1.0-0 libcairo2 libasound2 fonts-liberation fonts-noto-color-emoji \
    ca-certificates tini \
 && rm -rf /var/lib/apt/lists/*

# App + deps + the web build. We copy the whole tree (source is needed because
# the engine runs from TS via tsx, and Next.js `start` serves .next).
COPY --from=deps  /app/node_modules ./node_modules
COPY --from=build /app ./

# data/ (db + media + the ~2.4GB model cache + renders) is a mounted volume.
ENV LYRA_DATA_DIR=/app/data
EXPOSE 3000 3333

# tini as PID 1 so both children reap cleanly on `docker stop`.
# Engine (3333) + built web app (3000). Bound to 0.0.0.0 INSIDE the container;
# the compose file only publishes them on 127.0.0.1 of the host.
ENTRYPOINT ["/usr/bin/tini", "--"]
# Use the workspace scripts so tsx resolves regardless of where npm hoists it:
#   engine: `tsx src/index.ts`  ·  web: `next start`
# bash (present on -bookworm, not on -slim) for `wait -n`: if EITHER child exits,
# the container exits and compose's `restart: unless-stopped` brings it back.
CMD ["bash", "-c", "npm run start -w engine & npm run start -w web -- -p 3000 -H 0.0.0.0 & wait -n"]
