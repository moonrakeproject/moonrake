FROM --platform=$BUILDPLATFORM node:25-alpine@sha256:bdf2cca6fe3dabd014ea60163eca3f0f7015fbd5c7ee1b0e9ccb4ced6eb02ef4 AS web-build

WORKDIR /src

RUN corepack enable

COPY . .
RUN pnpm install --frozen-lockfile
RUN pnpm exec nx build web

FROM --platform=$BUILDPLATFORM golang:1.27@sha256:69a66737734b5ce5a8fd0d5f4a6f2cfa052d4c5771d9617947b0603680551deb AS build

WORKDIR /src

COPY apps/operator/go.mod apps/operator/go.sum ./apps/operator/
COPY apps/operator/api ./apps/operator/api
COPY apps/backend/go.mod apps/backend/go.sum ./apps/backend/

WORKDIR /src/apps/backend
RUN go mod download

COPY apps/backend ./
COPY --from=web-build /src/apps/web/dist ./internal/web/dist

ARG TARGETOS TARGETARCH
RUN CGO_ENABLED=0 GOOS=${TARGETOS:-linux} GOARCH=${TARGETARCH} go build -trimpath -ldflags="-s -w" -o /out/backend ./cmd/backend

FROM gcr.io/distroless/static:nonroot@sha256:8ce6dd87e9823c5b48dcfb2c8604714ccb351ce59607327bcc4957448da279b5

COPY --from=build /out/backend /backend

EXPOSE 8080

USER 65532:65532

ENTRYPOINT ["/backend"]
