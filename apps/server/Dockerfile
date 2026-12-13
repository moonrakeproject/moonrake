FROM --platform=$BUILDPLATFORM node:24-alpine@sha256:21f403ab171f2dc89bad4dd69d7721bfd15f084ccb46cdd225f31f2bc59b5c9a AS web-build

WORKDIR /src

RUN corepack enable

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/web/package.json ./apps/web/
COPY packages/plugin/package.json ./packages/plugin/
COPY packages/ui/package.json ./packages/ui/
RUN pnpm install --frozen-lockfile --filter @moonrake/monorepo --filter @moonrake/web...

COPY nx.json tsconfig.json ./
COPY packages/plugin ./packages/plugin
COPY packages/ui ./packages/ui
COPY apps/web ./apps/web
RUN pnpm exec nx build @moonrake/web

FROM --platform=$BUILDPLATFORM golang:1.27@sha256:69a66737734b5ce5a8fd0d5f4a6f2cfa052d4c5771d9617947b0603680551deb AS build

WORKDIR /src

COPY packages/core/go.mod packages/core/go.sum ./packages/core/
COPY state/crd/go.mod state/crd/go.sum ./state/crd/
COPY runtimes/kubernetes/go.mod runtimes/kubernetes/go.sum ./runtimes/kubernetes/
COPY apps/server/go.mod apps/server/go.sum ./apps/server/

WORKDIR /src/apps/server
RUN go mod download

ARG TARGETOS TARGETARCH
# Pre-compile heavy third-party dependencies into the builder stage's GOCACHE
# layer so BuildKit layer caching avoids recompiling them on every source change.
RUN CGO_ENABLED=0 GOOS=${TARGETOS:-linux} GOARCH=${TARGETARCH} go build -trimpath \
	k8s.io/client-go/kubernetes \
	sigs.k8s.io/controller-runtime/pkg/client \
	github.com/google/go-containerregistry/pkg/v1/remote \
	connectrpc.com/connect \
	github.com/coreos/go-oidc/v3/oidc

WORKDIR /src
COPY packages/core ./packages/core
COPY state/crd ./state/crd
COPY runtimes/kubernetes ./runtimes/kubernetes
COPY apps/server ./apps/server

WORKDIR /src/apps/server
COPY --from=web-build /src/apps/web/dist ./internal/web/dist

RUN CGO_ENABLED=0 GOOS=${TARGETOS:-linux} GOARCH=${TARGETARCH} go build -trimpath -ldflags="-s -w" -o /out/server ./cmd/server

FROM gcr.io/distroless/static:nonroot@sha256:8ce6dd87e9823c5b48dcfb2c8604714ccb351ce59607327bcc4957448da279b5

LABEL org.opencontainers.image.licenses="FSL-1.1-Apache-2.0"

COPY --from=build /out/server /server

EXPOSE 8080

USER 65532:65532

ENTRYPOINT ["/server"]
