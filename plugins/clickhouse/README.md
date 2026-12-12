# Moonrake ClickHouse Plugin

Official Moonrake plugin providing managed ClickHouse OLAP databases (`clickhouse` component type), read-only and mutating SQL actions over the ClickHouse HTTP JSON interface, and interactive **SQL Console** and **Tables & Sizes** panels.

Licensed under the [Apache License 2.0](LICENSE).

## Installation

```bash
moonrake plugin install ghcr.io/moonrakeproject/plugin-clickhouse:0.1.0
```

## Component Type: `clickhouse`

- **Workload:** Declarative `stateful` workload (`clickhouse/clickhouse-server:<version>-alpine`, persistent volume at `/var/lib/clickhouse`, operator-generated password secret, HTTP `8123` and Native `9000` ports, `/ping` readiness probe)
- **Platform Capabilities:** None required (`capabilities: []`)

### Settings

| Field              | Type                                    | Default     | Description                                          |
| ------------------ | --------------------------------------- | ----------- | ---------------------------------------------------- |
| `version`          | `"24.8" \| "24.12" \| "25.1" \| "25.3"` | `"25.3"`    | ClickHouse server image version                      |
| `database`         | `string`                                | `"default"` | Default database name created at startup (immutable) |
| `username`         | `string`                                | `"default"` | ClickHouse user name (immutable)                     |
| `storageSize`      | `string`                                | `"20Gi"`    | Persistent volume size for table data                |
| `maxMemoryUsageGb` | `integer`                               | `4`         | Maximum memory usage per query in GiB (`1`–`512`)    |
| `cpu`              | `string`                                | `"1000m"`   | CPU request and limit (e.g. `1000m`, `2`)            |
| `memory`           | `string`                                | `"2Gi"`     | Memory request and limit (e.g. `2Gi`, `8Gi`)         |

### Outputs

- `CLICKHOUSE_HOST` — Cluster-internal DNS hostname for ClickHouse
- `CLICKHOUSE_HTTP_PORT` — ClickHouse HTTP interface port
- `CLICKHOUSE_NATIVE_PORT` — ClickHouse native TCP protocol port
- `CLICKHOUSE_HTTP_URL` — ClickHouse HTTP interface URL
- `CLICKHOUSE_DATABASE` — Default ClickHouse database name
- `CLICKHOUSE_USER` — ClickHouse username
- `CLICKHOUSE_PASSWORD` _(sensitive)_ — ClickHouse user password

### Actions

- `sql.query` (`sql-query`, `viewer`) — Execute a read-only SQL query with `readonly=1` enforced, returning columns, rows, and telemetry (`elapsed`, `rows_read`, `bytes_read`)
- `sql.execute` (`sql-execute`, `editor`, mutating) — Execute DDL or DML SQL statements against ClickHouse
- `tables.sizes` (`tables-sizes`, `viewer`) — Inspect `system.parts` for row counts, compressed bytes on disk, uncompressed bytes, compression ratios, and active part counts

### Panels

- **SQL Console** (`sql-console`) — SQL editor with query telemetry badges and tabular result viewer
- **Tables & Sizes** (`tables`) — Storage analytics bar chart comparing compressed vs. uncompressed bytes per table and sortable table metrics

## Local Development

The plugin uses the Moonrake plugin SDK layout: `src/components/clickhouse/` (`settings.ts` Zod schema & `index.ts` component definition), `src/plugin.ts` (actions), `src/api.ts` (typed React RPC client), `src/panels.ts` (lazy UI panels), and `migrations/` (Drizzle-style `gojq` schema migrations).

```bash
npm install
npm run dev              # Local plugin dev server with hot-reloading UI
npm run serve            # Serve ConnectRPC backend directly via moonrake serve
npm run typecheck        # Type-check with tsc --noEmit
npm test                 # Run unit tests
npm run test:integration # Run Testcontainers ClickHouse integration tests (requires Docker)
npm run build            # Bundle UI panels, migrations, and OCI plugin artifact
```

When changing settings in `src/components/clickhouse/settings.ts`, generate a `.jq` migration and update `migrations/meta/_journal.json`:

```bash
npm run migrate
```

## Contributing & Security

- See [CONTRIBUTING.md](CONTRIBUTING.md) for development conventions and monorepo PR guidelines.
- Report vulnerabilities privately via [SECURITY.md](SECURITY.md).
- Licensed under [Apache-2.0](LICENSE).
