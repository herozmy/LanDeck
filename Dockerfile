FROM node:22-alpine AS frontend
WORKDIR /src/web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web/ ./
RUN npm run build

FROM golang:1.25-alpine AS backend
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY *.go ./
COPY VERSION ./
COPY internal/ ./internal/
COPY --from=frontend /src/web/dist ./web/dist
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/landeck .

FROM alpine:3.22
RUN apk add --no-cache ca-certificates tzdata && addgroup -S landeck && adduser -S -G landeck landeck && mkdir /data && chown landeck:landeck /data
COPY --from=backend /out/landeck /usr/local/bin/landeck
ENV LANDECK_ADDR=0.0.0.0:8080 LANDECK_DATA_DIR=/data
EXPOSE 8080
VOLUME ["/data"]
USER landeck
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
    CMD port="${LANDECK_ADDR##*:}"; \
        wget -q -O /dev/null "http://127.0.0.1:${port:-8080}/api/health" || exit 1
ENTRYPOINT ["/usr/local/bin/landeck"]
