# SPDX-License-Identifier: Apache-2.0
# Copyright (c) 2026 NVIDIA Corporation

# Scale test runner. Build context: hack/loadtest/exporter (make loadtest-runner-image).
# The module does not import the SDK, so it builds without the rest of the repo.
ARG GO_VERSION=1.27.4
FROM --platform=$BUILDPLATFORM golang:${GO_VERSION} AS build

ARG TARGETOS=linux
ARG TARGETARCH
ENV GOTOOLCHAIN=local

WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY main.go ./
COPY internal ./internal
RUN CGO_ENABLED=0 GOOS=${TARGETOS} GOARCH=${TARGETARCH} go build -trimpath -o /loadtest .

FROM scratch
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/
COPY --from=build /loadtest /loadtest
USER 65532:65532
ENTRYPOINT ["/loadtest"]
