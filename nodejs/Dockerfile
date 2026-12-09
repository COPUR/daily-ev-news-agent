FROM node:24.22.1-bookworm-slim@sha256:be8204d4bd327363357f532187b752ff62759c31bedf98e9e18fc08c9cbd605c AS build

WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends openssl ca-certificates \
    && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json* ./
RUN npm ci --no-audit --no-fund

COPY tsconfig.json ./
COPY src ./src
COPY public ./public
COPY config ./config
COPY data ./data
COPY scripts ./scripts
ENV GOMEMLIMIT=1024MiB
RUN NODE_OPTIONS="--max-old-space-size=2048" npm run build
RUN npm prune --omit=dev --ignore-scripts

FROM node:24.22.1-bookworm-slim@sha256:be8204d4bd327363357f532187b752ff62759c31bedf98e9e18fc08c9cbd605c

WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends openssl ca-certificates \
    && rm -rf /var/lib/apt/lists/*

COPY --from=build --chown=1000:1000 /app/node_modules ./node_modules
COPY --from=build --chown=1000:1000 /app/dist ./dist
COPY --from=build --chown=1000:1000 /app/public ./public
COPY --from=build --chown=1000:1000 /app/config ./config
COPY --from=build --chown=1000:1000 /app/data ./data
COPY --from=build --chown=1000:1000 /app/scripts ./scripts
COPY --chown=1000:1000 package.json ./
# Remove bundled npm CLI from runtime image to eliminate npm-toolchain CVEs.
RUN rm -rf /usr/local/lib/node_modules/npm \
    && rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack

EXPOSE 8000

USER 1000:1000

CMD ["node", "dist/server.js"]
