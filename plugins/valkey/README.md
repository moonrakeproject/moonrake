# Moonrake Valkey Plugin

Official Moonrake plugin providing managed Valkey (Redis-compatible) in-memory data stores (`valkey` component type) with a zero-dependency RESP2/RESP3 backend and an interactive **Key Browser** UI panel.

Licensed under the [Apache License 2.0](LICENSE).

## Installation

```bash
moonrake plugin install ghcr.io/moonrakeproject/plugin-valkey:0.1.0
```

## Component Type: `valkey`

- **Chart:** `charts/valkey`
- **Kubernetes RBAC Permissions:** None required (zero Kubernetes API permissions)

### Settings

| Field               | Type                                                                                                                                            | Default         | Description                                                                |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | --------------- | -------------------------------------------------------------------------- |
| `version`           | `"8.1" \| "8.0" \| "7.2"`                                                                                                                       | `"8.1"`         | Valkey container image major.minor version                                 |
| `memoryMb`          | `integer`                                                                                                                                       | `256`           | Maximum memory limit in MiB (`32`–`65536`)                                 |
| `maxmemoryPolicy`   | `"noeviction" \| "allkeys-lru" \| "volatile-lru" \| "allkeys-lfu" \| "volatile-lfu" \| "allkeys-random" \| "volatile-random" \| "volatile-ttl"` | `"allkeys-lru"` | Eviction policy when `maxmemory` is reached                                |
| `persistence`       | `"none" \| "rdb" \| "aof"`                                                                                                                      | `"rdb"`         | Data persistence mode                                                      |
| `storageSize`       | `string`                                                                                                                                        | `"1Gi"`         | PersistentVolumeClaim size when persistence is enabled                     |
| `passwordSecretRef` | `string`                                                                                                                                        | `""`            | Optional existing Secret name (key: `password`) instead of auto-generation |

### Outputs

- `VALKEY_HOST` — Cluster-internal DNS hostname for Valkey
- `VALKEY_PORT` — TCP port for Valkey
- `VALKEY_PASSWORD` _(sensitive)_ — Authentication password for Valkey
- `VALKEY_URL` _(sensitive)_ — Connection URI for Valkey clients
- `REDIS_URL` _(sensitive)_ — Redis-compatible connection URI alias

### Actions

- `keys.scan` (`keys-scan`, `viewer`) — Scan keys matching a glob pattern with cursor pagination
- `keys.get` (`keys-get`, `viewer`) — Inspect a key's type, TTL, and value (`string`, `hash`, `list`, `set`, `zset`, `stream`)
- `keys.set` (`keys-set`, `editor`, mutating) — Create or overwrite a key with an optional TTL
- `keys.del` (`keys-del`, `editor`, mutating) — Delete one or more keys from Valkey
- `stats.get` (`stats-get`, `viewer`) — Fetch server health, memory, client, and keyspace metrics

### Panels

- **Key Browser** (`keys`) — Search and browse keys, inspect typed values and TTLs, edit or delete keys, and view server metrics

## Local Development

The plugin uses the Moonrake plugin SDK layout: `src/component.ts` (component & Zod settings), `src/plugin.ts` (actions), `src/api.ts` (typed React RPC client), `src/panels.ts` (lazy UI panels), and `migrations/` (Drizzle-style `gojq` schema migrations).

```bash
npm install
npm run dev              # Local plugin dev server with hot-reloading UI
npm run serve            # Serve ConnectRPC backend directly via moonrake serve
npm run typecheck        # Type-check with tsc --noEmit
npm test                 # Run unit tests
npm run test:integration # Run Testcontainers Valkey integration tests (requires Docker)
npm run build            # Bundle UI panels, migrations, and OCI plugin artifact
```

When changing settings in `src/component.ts`, generate a `.jq` migration and update `migrations/meta/_journal.json`:

```bash
npm run migrate
```

## Contributing & Security

- See [CONTRIBUTING.md](CONTRIBUTING.md) for development conventions and monorepo PR guidelines.
- Report vulnerabilities privately via [SECURITY.md](SECURITY.md).
- Licensed under [Apache-2.0](LICENSE).
