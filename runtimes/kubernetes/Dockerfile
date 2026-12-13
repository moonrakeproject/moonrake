# Build context: repository root. The build stage runs on the build platform
# and cross-compiles, so multi-platform builds need no emulation.
FROM --platform=$BUILDPLATFORM golang:1.27@sha256:69a66737734b5ce5a8fd0d5f4a6f2cfa052d4c5771d9617947b0603680551deb AS build
WORKDIR /src
COPY packages/core/go.mod packages/core/go.sum ./packages/core/
COPY state/crd/go.mod state/crd/go.sum ./state/crd/
COPY runtimes/kubernetes/go.mod runtimes/kubernetes/go.sum ./runtimes/kubernetes/
WORKDIR /src/runtimes/kubernetes
RUN go mod download
ARG TARGETOS TARGETARCH
# Pre-compile heavy third-party dependencies into the builder stage's GOCACHE
# layer so BuildKit layer caching avoids recompiling k8s/controller-runtime/helm
# on every source change (discarded in the final distroless stage).
RUN CGO_ENABLED=0 GOOS=${TARGETOS:-linux} GOARCH=${TARGETARCH} go build -trimpath \
	k8s.io/client-go/kubernetes \
	sigs.k8s.io/controller-runtime \
	helm.sh/helm/v3/pkg/engine \
	github.com/google/go-containerregistry/pkg/v1/remote
WORKDIR /src
COPY packages/core ./packages/core
COPY state/crd ./state/crd
COPY runtimes/kubernetes ./runtimes/kubernetes
WORKDIR /src/runtimes/kubernetes
RUN CGO_ENABLED=0 GOOS=${TARGETOS:-linux} GOARCH=${TARGETARCH} go build -trimpath -ldflags="-s -w" -o /operator ./operator/cmd

FROM gcr.io/distroless/static:nonroot@sha256:8ce6dd87e9823c5b48dcfb2c8604714ccb351ce59607327bcc4957448da279b5
LABEL org.opencontainers.image.licenses="Apache-2.0"
COPY --from=build /operator /operator
USER 65532:65532
ENTRYPOINT ["/operator"]
