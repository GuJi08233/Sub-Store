FROM node:24-alpine AS backend-builder
WORKDIR /app

RUN corepack enable

COPY .node-version /app/.node-version
COPY backend/package.json backend/pnpm-lock.yaml backend/pnpm-workspace.yaml /app/backend/
COPY backend/patches /app/backend/patches

RUN cd /app/backend && pnpm install --frozen-lockfile

COPY backend /app/backend
RUN cd /app/backend && pnpm bundle:esbuild

FROM alpine:3.21 AS frontend-downloader
ARG FRONTEND_RELEASE_URL=https://github.com/sub-store-org/Sub-Store-Front-End/releases/latest/download/dist.zip
RUN apk add --no-cache curl unzip \
    && curl -fsSL "$FRONTEND_RELEASE_URL" -o /tmp/dist.zip \
    && mkdir -p /tmp/fe \
    && unzip -q /tmp/dist.zip -d /tmp/fe \
    && if [ -f /tmp/fe/dist/index.html ]; then mv /tmp/fe/dist /frontend; else mv /tmp/fe /frontend; fi \
    && test -f /frontend/index.html \
    && rm -rf /tmp/dist.zip /tmp/fe

FROM node:24-alpine
WORKDIR /opt/app

RUN apk add --no-cache tzdata && mkdir -p /opt/app/data

COPY --from=backend-builder /app/backend/dist/sub-store.bundle.js /opt/app/sub-store.bundle.js
COPY --from=frontend-downloader /frontend /opt/app/frontend

ENV NODE_ENV=production \
    SUB_STORE_AUTH_ENABLED=true \
    SUB_STORE_BACKEND_MERGE=true \
    SUB_STORE_FRONTEND_BACKEND_PATH=/ \
    SUB_STORE_FRONTEND_PATH=/opt/app/frontend \
    SUB_STORE_BACKEND_API_HOST=0.0.0.0 \
    SUB_STORE_BACKEND_API_PORT=3001 \
    SUB_STORE_DATA_BASE_PATH=/opt/app/data

EXPOSE 3001
VOLUME ["/opt/app/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:' + (process.env.SUB_STORE_BACKEND_API_PORT || 3001) + '/auth/api/status').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "/opt/app/sub-store.bundle.js"]
