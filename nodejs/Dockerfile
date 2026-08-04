FROM node:24.18.0-bookworm-slim AS build

WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends openssl ca-certificates \
    && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json* ./
RUN npm ci --no-audit --no-fund

COPY prisma ./prisma
COPY prisma.config.ts ./prisma.config.ts
RUN npx prisma generate

COPY tsconfig.json ./
COPY src ./src
COPY public ./public
COPY config ./config
COPY data ./data
COPY scripts/prepare-prisma-sqlite.mjs ./scripts/prepare-prisma-sqlite.mjs
RUN npm run build

FROM node:24.18.0-bookworm-slim

WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends openssl ca-certificates \
    && rm -rf /var/lib/apt/lists/*

COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/prisma ./prisma
COPY --from=build /app/prisma.config.ts ./prisma.config.ts
COPY --from=build /app/public ./public
COPY --from=build /app/config ./config
COPY --from=build /app/data ./data
COPY --from=build /app/scripts ./scripts
COPY package.json ./
RUN mkdir -p /app/prisma/data

# Remove bundled npm CLI from runtime image to eliminate npm-toolchain CVEs.
RUN rm -rf /usr/local/lib/node_modules/npm \
    && rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack

EXPOSE 8000

CMD ["sh", "-c", "node scripts/prepare-prisma-sqlite.mjs && ./node_modules/.bin/prisma db push && node dist/server.js"]
