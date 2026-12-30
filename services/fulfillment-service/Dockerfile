FROM node:24-slim AS builder
WORKDIR /app

COPY package.json package-lock.json tsconfig.base.json ./
COPY shared/package.json shared/tsconfig.json ./shared/
COPY fulfillment-service/package.json fulfillment-service/tsconfig.json ./fulfillment-service/

RUN npm ci --workspace=@ota/shared --workspace=@ota/fulfillment-service --include-workspace-root=true

COPY shared/src ./shared/src
COPY fulfillment-service/src ./fulfillment-service/src

RUN npm run build --workspace=@ota/shared \
  && npm run build --workspace=@ota/fulfillment-service

FROM node:24-slim AS runtime
WORKDIR /app

COPY package.json package-lock.json ./
COPY shared/package.json ./shared/
COPY fulfillment-service/package.json ./fulfillment-service/

RUN npm ci --omit=dev --workspace=@ota/shared --workspace=@ota/fulfillment-service --include-workspace-root=false \
  && npm cache clean --force

COPY --from=builder --chown=node:node /app/shared/dist ./shared/dist
COPY --from=builder --chown=node:node /app/fulfillment-service/dist ./fulfillment-service/dist

USER node
EXPOSE 3003

HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3003) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "fulfillment-service/dist/index.js"]
