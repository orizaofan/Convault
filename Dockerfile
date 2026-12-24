# syntax=docker/dockerfile:1
FROM node:22-alpine AS web
WORKDIR /web
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY frontend/ ./
# The temporary design-preview copy is built with CONVAULT_BASE=/design-preview/ VITE_DESIGN_PREVIEW=1.
ARG CONVAULT_BASE=/
ARG VITE_DESIGN_PREVIEW=
RUN CONVAULT_BASE="$CONVAULT_BASE" VITE_DESIGN_PREVIEW="$VITE_DESIGN_PREVIEW" npm run build

FROM python:3.12-slim
# ORT_DISABLE_TELEMETRY: the OCR runtime (content index) records no usage telemetry.
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 \
    DATA_DIR=/data SERVE_FRONTEND_DIR=/app/frontend-dist ORT_DISABLE_TELEMETRY=1
RUN useradd --uid 10001 --create-home convault && mkdir -p /data && chown convault:convault /data
WORKDIR /app/backend
COPY backend/requirements.txt ./
RUN pip install -r requirements.txt
RUN install -d -o convault -g convault /app/ui-assets /app/task-reader
COPY backend/alembic.ini backend/alembic_core.ini backend/alembic_tenant.ini ./
COPY backend/alembic ./alembic
COPY backend/alembic_core ./alembic_core
COPY backend/alembic_tenant ./alembic_tenant
COPY backend/app ./app
COPY agent /app/agent
COPY --from=web /web/dist /app/frontend-dist
# Checkouts created with a restrictive umask must still be readable by the runtime user.
RUN chmod -R a+rX /app/backend /app/agent /app/frontend-dist
USER convault
VOLUME ["/data"]
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD ["python", "-m", "app.healthcheck", "web"]
CMD ["sh", "-c", "exec uvicorn app.main:app_factory --factory --host 0.0.0.0 --port 8080 --proxy-headers --forwarded-allow-ips=\"${FORWARDED_ALLOW_IPS:-127.0.0.1}\" --timeout-keep-alive 75"]
