FROM node:24-slim AS builder
WORKDIR /app

COPY package.json package-lock.json tsconfig.base.json ./
COPY shared/package.json shared/tsconfig.json ./shared/
COPY search-service/package.json search-service/tsconfig.json ./search-service/

RUN npm ci --workspace=@ota/shared --workspace=@ota/search-service --include-workspace-root=true

COPY shared/src ./shared/src
COPY search-service/src ./search-service/src

RUN npm run build --workspace=@ota/shared \
  && npm run build --workspace=@ota/search-service

FROM node:24-slim AS runtime
WORKDIR /app

COPY package.json package-lock.json ./
COPY shared/package.json ./shared/
COPY search-service/package.json ./search-service/

RUN npm ci --omit=dev --workspace=@ota/shared --workspace=@ota/search-service --include-workspace-root=false \
  && npm cache clean --force

COPY --from=builder --chown=node:node /app/shared/dist ./shared/dist
COPY --from=builder --chown=node:node /app/search-service/dist ./search-service/dist

USER node
EXPOSE 3001

HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3001) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "search-service/dist/index.js"]
