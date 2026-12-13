FROM --platform=$BUILDPLATFORM node:25-alpine@sha256:bdf2cca6fe3dabd014ea60163eca3f0f7015fbd5c7ee1b0e9ccb4ced6eb02ef4 AS web-build

WORKDIR /src

RUN corepack enable

COPY . .
RUN pnpm install --frozen-lockfile
RUN pnpm exec nx build web

FROM --platform=$BUILDPLATFORM golang:1.27@sha256:69a66737734b5ce5a8fd0d5f4a6f2cfa052d4c5771d9617947b0603680551deb AS build

WORKDIR /src

COPY packages/core/go.mod packages/core/go.sum ./packages/core/
COPY packages/core ./packages/core
COPY state/crd/go.mod state/crd/go.sum ./state/crd/
COPY state/crd ./state/crd
COPY runtimes/kubernetes/go.mod runtimes/kubernetes/go.sum ./runtimes/kubernetes/
COPY runtimes/kubernetes ./runtimes/kubernetes
COPY apps/server/go.mod apps/server/go.sum ./apps/server/

WORKDIR /src/apps/server
RUN go mod download

COPY apps/server ./
COPY --from=web-build /src/apps/web/dist ./internal/web/dist

ARG TARGETOS TARGETARCH
RUN CGO_ENABLED=0 GOOS=${TARGETOS:-linux} GOARCH=${TARGETARCH} go build -trimpath -ldflags="-s -w" -o /out/server ./cmd/server

FROM gcr.io/distroless/static:nonroot@sha256:8ce6dd87e9823c5b48dcfb2c8604714ccb351ce59607327bcc4957448da279b5

COPY --from=build /out/server /server

EXPOSE 8080

USER 65532:65532

ENTRYPOINT ["/server"]
