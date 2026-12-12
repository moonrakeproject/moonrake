# Moonrake PostgreSQL Plugin

Official Moonrake plugin providing managed PostgreSQL relational databases (`postgres` component type), interactive **SQL Console** and **Table Browser** panels, and on-demand `pg_dump` backup jobs.

Licensed under the [Apache License 2.0](LICENSE).

## Installation

```bash
moonrake plugin install ghcr.io/moonrakeproject/plugin-postgres:0.1.0
```

## Component Type: `postgres`

- **Workload:** Declarative `stateful` workload (`postgres:{{ .settings.version }}-alpine`, persistent data volume, auto-generated `password` secret, and `pg_isready` readiness probe)
- **Platform Capabilities:** `jobs:run` (triggers managed `pg_dump` backup jobs via `ctx.platform.jobs`)

### Settings

| Field            | Type                   | Default      | Description                                            |
| ---------------- | ---------------------- | ------------ | ------------------------------------------------------ |
| `version`        | `"15" \| "16" \| "17"` | `"17"`       | PostgreSQL major version                               |
| `database`       | `string`               | `"app"`      | Default database created on initialization (immutable) |
| `username`       | `string`               | `"postgres"` | Primary PostgreSQL superuser role (immutable)          |
| `storageSize`    | `string`               | `"10Gi"`     | Persistent volume size (e.g. `10Gi`, `50Gi`)           |
| `cpu`            | `string`               | `"500m"`     | CPU allocation for the PostgreSQL container            |
| `memory`         | `string`               | `"512Mi"`    | Memory allocation for the PostgreSQL container         |
| `maxConnections` | `integer`              | `100`        | Maximum concurrent client connections (`10`–`5000`)    |
| `sharedBuffers`  | `string`               | `"256MB"`    | Memory allocated to PostgreSQL shared buffers          |

### Outputs

- `PGHOST` — Cluster DNS hostname for PostgreSQL
- `PGPORT` — TCP port for PostgreSQL
- `PGDATABASE` — Default database name
- `PGUSER` — PostgreSQL username
- `PGPASSWORD` _(sensitive)_ — PostgreSQL password
- `DATABASE_URL` _(sensitive)_ — Full PostgreSQL connection URI

### Actions

- `sql.query` (`viewer`) — Execute a read-only SQL query inside `BEGIN TRANSACTION READ ONLY`
- `sql.execute` (`editor`, mutating) — Execute write or DDL SQL statements
- `tables.list` (`viewer`) — List schemas, tables, columns, indexes, and estimated row counts
- `tables.browse` (`viewer`) — Fetch paginated rows from a table with safely quoted identifiers
- `backups.create` (`deployer`, mutating) — Launch a managed `pg_dump` backup job via `ctx.platform.jobs.run`
- `backups.list` (`viewer`) — List `pg_dump` backup jobs for the database via `ctx.platform.jobs.list`

### Panels

- **SQL Console** (`sql-console`) — SQL editor, tabular results, CSV/JSON export, execution telemetry, and capability-gated write execution
- **Table Browser** (`tables`) — Schema/table tree explorer, column/index inspection, paginated row browser, and backup job controls

## Local Development

The plugin uses the Moonrake plugin SDK layout: `src/components/postgres/settings.ts` (Zod settings schema), `src/components/postgres/index.ts` (component & declarative workload), `src/plugin.ts` (actions & capabilities), `src/api.ts` (typed React RPC client), `src/panels.ts` (lazy UI panels), and `migrations/` (Drizzle-style `gojq` schema migrations).

```bash
npm install
npm run dev              # Local plugin dev server with hot-reloading UI
npm run serve            # Serve ConnectRPC backend directly via moonrake serve
npm run typecheck        # Type-check with tsc --noEmit
npm test                 # Run unit tests
npm run test:integration # Run PostgreSQL integration tests (requires Docker)
npm run build            # Bundle UI panels, migrations, and OCI plugin artifact
```

When changing settings in `src/components/postgres/settings.ts`, generate a `.jq` migration and update `migrations/meta/_journal.json`:

```bash
npm run migrate
```

## Contributing & Security

- See [CONTRIBUTING.md](CONTRIBUTING.md) for development conventions and monorepo PR guidelines.
- Report vulnerabilities privately via [SECURITY.md](SECURITY.md).
- Licensed under [Apache-2.0](LICENSE).
