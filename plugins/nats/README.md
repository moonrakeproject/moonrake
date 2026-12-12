# Moonrake NATS Plugin

Official Moonrake plugin providing managed NATS & JetStream messaging (`nats` component type), stream and consumer management, message publishing, and live subject watching over ConnectRPC server-streaming.

Licensed under the [Apache License 2.0](LICENSE).

## Installation

```bash
moonrake plugin install ghcr.io/moonrakeproject/plugin-nats:0.1.0
```

## Component Type: `nats`

- **Workload:** Declarative `stateful` workload (`nats:{{ .settings.version }}-alpine`, generated `/etc/nats/nats.conf` with token auth and optional JetStream block, conditional persistent volume, and `/healthz` HTTP readiness probe)
- **Platform Capabilities:** None required (`capabilities: []`)

### Settings

| Field              | Type               | Default  | Description                                              |
| ------------------ | ------------------ | -------- | -------------------------------------------------------- |
| `version`          | `"2.10" \| "2.11"` | `"2.11"` | NATS server version                                      |
| `jetstreamEnabled` | `boolean`          | `true`   | Enable JetStream persistence engine                      |
| `maxMemoryMb`      | `integer`          | `256`    | JetStream maximum in-memory storage in MB (`32`–`65536`) |
| `maxStorageGb`     | `integer`          | `10`     | JetStream maximum file storage in GB (`1`–`1024`)        |
| `storageSize`      | `string`           | `"10Gi"` | Persistent volume size for JetStream store               |
| `maxPayloadKb`     | `integer`          | `1024`   | Maximum NATS message payload size in KB (`64`–`65536`)   |

### Outputs

- `NATS_HOST` — Cluster DNS hostname for NATS
- `NATS_PORT` — NATS client TCP port
- `NATS_MONITOR_URL` — NATS HTTP monitoring endpoint URL
- `NATS_TOKEN` _(sensitive)_ — NATS client authentication token
- `NATS_URL` _(sensitive)_ — Authenticated NATS connection URL

### Actions

- `streams.list` (`viewer`) — List JetStream streams and message/byte/consumer statistics
- `streams.consumers` (`viewer`) — List consumers configured on a JetStream stream
- `streams.create` (`editor`, mutating) — Create a new JetStream stream
- `subjects.publish` (`editor`, mutating) — Publish a message (with optional headers) to a subject
- `subjects.watch` (`viewer`, **streaming**) — Server-streaming ConnectRPC action subscribing to a NATS subject pattern (e.g. `orders.>`) and yielding live message events

### Panels

- **Streams & Subjects** (`streams`) — JetStream stream/consumer explorer, stream creation, message publisher, and live subject watcher with JSON payload inspector

## Local Development

The plugin uses the Moonrake plugin SDK layout: `src/components/nats/settings.ts` (Zod settings schema), `src/components/nats/index.ts` (component & declarative workload), `src/plugin.ts` (actions & capabilities), `src/api.ts` (typed React RPC client), `src/panels.ts` (lazy UI panels), and `migrations/` (Drizzle-style `gojq` schema migrations).

```bash
npm install
npm run dev              # Local plugin dev server with hot-reloading UI
npm run serve            # Serve ConnectRPC backend directly via moonrake serve
npm run typecheck        # Type-check with tsc --noEmit
npm test                 # Run unit tests
npm run test:integration # Run Testcontainers NATS JetStream integration tests (requires Docker)
npm run build            # Bundle UI panels, migrations, and OCI plugin artifact
```

When changing settings in `src/components/nats/settings.ts`, generate a `.jq` migration and update `migrations/meta/_journal.json`:

```bash
npm run migrate
```

## Contributing & Security

- See [CONTRIBUTING.md](CONTRIBUTING.md) for development conventions and monorepo PR guidelines.
- Report vulnerabilities privately via [SECURITY.md](SECURITY.md).
- Licensed under [Apache-2.0](LICENSE).
