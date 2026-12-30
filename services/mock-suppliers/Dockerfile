FROM node:24-slim AS builder
WORKDIR /app

COPY package.json package-lock.json tsconfig.base.json ./
COPY shared/package.json shared/tsconfig.json ./shared/
COPY mock-suppliers/package.json mock-suppliers/tsconfig.json ./mock-suppliers/

RUN npm ci --workspace=@ota/shared --workspace=@ota/mock-suppliers --include-workspace-root=true

COPY shared/src ./shared/src
COPY mock-suppliers/src ./mock-suppliers/src

RUN npm run build --workspace=@ota/shared \
  && npm run build --workspace=@ota/mock-suppliers

FROM node:24-slim AS runtime
WORKDIR /app

COPY package.json package-lock.json ./
COPY shared/package.json ./shared/
COPY mock-suppliers/package.json ./mock-suppliers/

RUN npm ci --omit=dev --workspace=@ota/shared --workspace=@ota/mock-suppliers --include-workspace-root=false \
  && npm cache clean --force

COPY --from=builder --chown=node:node /app/shared/dist ./shared/dist
COPY --from=builder --chown=node:node /app/mock-suppliers/dist ./mock-suppliers/dist

USER node
EXPOSE 4000

HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 4000) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "mock-suppliers/dist/index.js"]
