# Lyra — single-container deployment (web + engine)
FROM node:24-bookworm-slim

# Remotion headless-chrome runtime deps
RUN apt-get update && apt-get install -y --no-install-recommends \
    libnss3 libdbus-1-3 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 \
    libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 \
    libpango-1.0-0 libcairo2 libasound2 fonts-liberation fonts-noto-color-emoji \
    ca-certificates \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/web/package.json apps/web/
COPY apps/engine/package.json apps/engine/
COPY packages/timeline/package.json packages/timeline/
COPY packages/compositions/package.json packages/compositions/
RUN npm ci

COPY . .
RUN npm run build -w web

EXPOSE 3000 3333
# Engine (REST/WS/MCP/render) + built web app
CMD ["sh", "-c", "node node_modules/.bin/tsx apps/engine/src/index.ts & npm run start -w web -- -p 3000 -H 0.0.0.0 & wait"]
