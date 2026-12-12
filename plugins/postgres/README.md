# PostgreSQL Moonrake Plugin

Official Moonrake plugin providing managed PostgreSQL databases (`postgres` component type), interactive SQL Console & Table Browser panels, and on-demand Kubernetes `pg_dump` backup jobs.

## Features

- **Component Type (`postgres`)**: StatefulSet + PersistentVolumeClaim + credentials Secret + ClusterIP Service supporting PostgreSQL 15, 16, and 17.
- **Outputs**: `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER`, sensitive `PGPASSWORD`, and sensitive `DATABASE_URL`.
- **RBAC Permissions**: Declares scoped `batch/v1` `jobs` (`create`, `get`, `list`, `watch`) permissions to run `pg_dump` backup jobs in the target environment namespace.
- **Actions**:
  - `sql.query` (`sql-query`, `viewer`): Run read-only SQL queries inside `BEGIN TRANSACTION READ ONLY`.
  - `sql.execute` (`sql-execute`, `editor`, mutating): Run mutating SQL / DDL statements.
  - `tables.list` (`tables-list`, `viewer`): Inspect schemas, tables, columns, indexes, and estimated row counts.
  - `tables.browse` (`tables-browse`, `viewer`): Paginated table data browser with safely quoted identifiers.
  - `backups.create` (`backups-create`, `deployer`, mutating): Launch a Kubernetes `batch/v1` `pg_dump` backup Job.
  - `backups.list` (`backups-list`, `viewer`): List `pg_dump` backup Jobs for the component.
- **Panels** (`src/panels.ts`):
  - **SQL Console** (`src/panels/sql-console.tsx`): CodeMirror SQL editor, DataTable results, CSV/JSON export, execution telemetry, and capability-gated write execution.
  - **Table Browser** (`src/panels/tables.tsx`): SplitPane schema/table TreeView, column/index inspection, paginated data browsing, and backup job controls.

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
npm run build -- --push ghcr.io/moonrakeproject/plugin-postgres:v0.1.0
```
