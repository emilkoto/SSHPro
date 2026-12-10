# syntax=docker/dockerfile:1

# The compiler runs on the build machine and cross-compiles for the target
# platform, so a multi-platform build needs no emulation.
FROM --platform=$BUILDPLATFORM golang:1.24-alpine AS build
ARG TARGETOS
ARG TARGETARCH
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
ARG VERSION=dev
# Pure-Go SQLite driver: no cgo, so the binary is fully static.
RUN CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH go build -trimpath \
      -ldflags "-s -w -X main.version=${VERSION}" \
      -o /out/sshpro-server ./cmd/sshpro-server \
 && mkdir -p /out/data

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /out/sshpro-server /sshpro-server
# Pre-created so a fresh named volume is owned by the unprivileged user.
COPY --from=build --chown=65532:65532 /out/data /data
ENV SSHPRO_LISTEN=:8080 \
    SSHPRO_DATA_DIR=/data
VOLUME /data
EXPOSE 8080
USER 65532:65532
ENTRYPOINT ["/sshpro-server"]
