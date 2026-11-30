FROM node:22-slim AS builder

WORKDIR /app

COPY package.json package-lock.json ./
COPY web/package.json ./web/package.json
RUN npm ci --ignore-scripts

COPY shared ./shared
COPY server ./server
COPY web ./web
COPY tsconfig.json ./

RUN npm --workspace=web run build

FROM node:22-slim AS runner

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=3456
ENV WIRECUT_DB=/app/data/wirecut.db
ENV HF_HOME=/app/cache
ENV NODE_OPTIONS=--no-warnings=ExperimentalWarning

COPY package.json package-lock.json ./
COPY web/package.json ./web/package.json
RUN npm ci --omit=dev --ignore-scripts

COPY --chown=node:node shared ./shared
COPY --chown=node:node server ./server
COPY --chown=node:node tsconfig.json ./
COPY --from=builder --chown=node:node /app/web/dist ./web/dist

RUN mkdir -p /app/data /app/cache && chown -R node:node /app/data /app/cache

USER node

VOLUME ["/app/data", "/app/cache"]
EXPOSE 3456

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3456) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["./node_modules/.bin/tsx", "server/index.ts"]
