# Community images are no longer available from Docker Hub. Build pinned upstream
# releases instead; use the server release containing the policy security fixes.
FROM golang:1.25-alpine AS client-build
ENV CGO_ENABLED=0 GOMAXPROCS=1 GOMEMLIMIT=768MiB GOFLAGS=-p=1
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
    go install github.com/minio/mc@RELEASE.2025-08-13T08-35-41Z

FROM golang:1.25-alpine AS server-build
ENV CGO_ENABLED=0 GOMAXPROCS=1 GOMEMLIMIT=768MiB GOFLAGS=-p=1
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
    go install github.com/minio/minio@RELEASE.2025-10-15T17-29-55Z

FROM python:3.12-slim AS init
COPY --from=client-build /go/bin/mc /usr/local/bin/mc
COPY scripts/minio-init.py /app/minio-init.py
RUN chmod a+r /app/minio-init.py
USER 10001:10001
ENTRYPOINT ["python", "/app/minio-init.py"]

FROM python:3.12-slim AS server
COPY --from=server-build /go/bin/minio /usr/local/bin/minio
RUN mkdir /minio-data && chown 10001:10001 /minio-data
USER 10001:10001
EXPOSE 9000 9001
ENTRYPOINT ["minio"]
CMD ["server", "/minio-data", "--console-address", ":9001"]
