FROM node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS node-base
WORKDIR /app

FROM node-base AS dependencies
RUN npm install --global pnpm@10.33.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./

FROM dependencies AS build
RUN pnpm install --frozen-lockfile
COPY tsconfig.json tsconfig.server.json vite.config.ts ./
COPY src/ ./src/
COPY tests/fixtures/worked-comparison/build-fixture.ts ./tests/fixtures/worked-comparison/
RUN pnpm build && pnpm fixture:build /app/data/demo

FROM dependencies AS production-dependencies
RUN pnpm install --prod --frozen-lockfile

FROM node-base AS runtime
ENV NODE_ENV=production \
    PORT=8787 \
    FAIRCARE_DATA_DIR=/app/data/demo
COPY package.json ./
COPY config/ ./config/
COPY --from=production-dependencies /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/data/demo ./data/demo
# DuckDB can spill to .tmp when a query exceeds its memory budget.
RUN install -d -o node -g node .tmp
USER node
EXPOSE 8787
# The server binds its port after checking every Parquet file at startup.
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=3 \
  CMD ["node", "--input-type=module", "-e", "const response = await fetch('http://127.0.0.1:' + process.env.PORT + '/api/health'); if (!response.ok || (await response.json()).ok !== true) process.exit(1)"]
CMD ["node", "dist/server/server/index.js"]
