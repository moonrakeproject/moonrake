# NATS Moonrake Plugin

Official Moonrake plugin providing managed NATS & JetStream messaging (`nats` component type), stream/consumer management, message publishing, and live subject watching over ConnectRPC server-streaming.

## Features

- **Component Type (`nats`)**: StatefulSet with JetStream (`-js`) + PersistentVolumeClaim + authentication Secret + ClusterIP Service.
- **Outputs**: `NATS_HOST`, `NATS_PORT`, `NATS_USER`, sensitive `NATS_PASSWORD`, and sensitive `NATS_URL`.
- **Zero Kubernetes RBAC Permissions**: Runs without any Kubernetes API access.
- **Actions**:
  - `streams.list` (`streams-list`, `viewer`): List JetStream streams and message/byte/consumer statistics.
  - `streams.consumers` (`streams-consumers`, `viewer`): List consumers configured on a JetStream stream.
  - `streams.create` (`streams-create`, `editor`, mutating): Create a new JetStream stream.
  - `subjects.publish` (`subjects-publish`, `editor`, mutating): Publish a message (with optional headers) to a subject.
  - `subjects.watch` (`subjects-watch`, `viewer`, **streaming**): Server-streaming ConnectRPC `StreamAction` subscribing to a NATS subject pattern (e.g. `orders.>`) and yielding live message events until cancelled.
- **Panels** (`src/panels.ts`):
  - **Streams & Subjects** (`src/panels/streams.tsx`): JetStream stream/consumer explorer, stream creation, message publisher, and live subject watcher with JSON payload inspector.

## Development

```bash
npm install
npm run dev
npm run serve
npm run typecheck
npm test
```

## Schema Migrations

When you change settings in `src/component.ts`, generate a `gojq` (`.jq`) migration and update `migrations/meta/_journal.json`:

```bash
npm run migrate
```

## Building & Publishing

`moonrake build` bundles `src/panels.ts` into a lazy ESM UI bundle, packages `migrations/`, and auto-generates a hardened default backend Helm chart:

```bash
npm run build
npm run build -- --push ghcr.io/moonrakeproject/plugin-nats:v0.1.0
```
