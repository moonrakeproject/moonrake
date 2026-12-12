# NATS Moonrake Plugin

Official Moonrake plugin providing managed NATS & JetStream messaging (`nats` component type), stream/consumer management, message publishing, and live subject watching over ConnectRPC server-streaming.

## Features

- **Component Type (`nats`)**: StatefulSet with JetStream (`-js`) + PersistentVolumeClaim + authentication Secret + ClusterIP Service.
- **Outputs**: `NATS_HOST`, `NATS_PORT`, `NATS_USER`, sensitive `NATS_PASSWORD`, and sensitive `NATS_URL`.
- **Zero Kubernetes RBAC Permissions**: Runs without any Kubernetes API access.
- **Actions**:
  - `list-streams` (`viewer`): List JetStream streams and message/byte/consumer statistics.
  - `list-consumers` (`viewer`): List consumers configured on a JetStream stream.
  - `create-stream` (`editor`, mutating): Create a new JetStream stream.
  - `publish` (`editor`, mutating): Publish a message (with optional headers) to a subject.
  - `watch-subject` (`viewer`, **streaming**): Server-streaming ConnectRPC `StreamAction` subscribing to a NATS subject pattern (e.g. `orders.>`) and yielding live message events until cancelled.
- **Panels**:
  - **Streams & Subjects** (`src/panels/streams.tsx`): JetStream stream/consumer explorer, stream creation, message publisher, and live subject watcher with JSON payload inspector.

## Development

```bash
npm install
npm run dev
npm run typecheck
npm test
```

## Building & Publishing

```bash
npm run build
npm run build -- --push ghcr.io/moonrakeproject/plugin-nats:v0.1.0
```
