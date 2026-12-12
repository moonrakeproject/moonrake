# ClickHouse Moonrake Plugin

Moonrake plugin providing managed ClickHouse OLAP instances (`clickhouse` component type), read-only and mutating SQL actions over the ClickHouse HTTP JSON interface, and interactive `SQL Console` and `Tables & Sizes` panels.

## Component Type

- **ID:** `clickhouse`
- **Chart:** `charts/clickhouse` (StatefulSet + PVC + credentials Secret + ClusterIP Service exposing HTTP `8123` and Native `9000`)
- **Outputs:**
  - `CLICKHOUSE_HOST`
  - `CLICKHOUSE_HTTP_PORT`
  - `CLICKHOUSE_NATIVE_PORT`
  - `CLICKHOUSE_DATABASE`
  - `CLICKHOUSE_USER`
  - `CLICKHOUSE_PASSWORD` (sensitive)
  - `CLICKHOUSE_URL` (sensitive)

## Actions

- `query` (`viewer`, read-only): executes SQL with `readonly=1` enforced on the HTTP query string and returns columns, rows, and query telemetry (`elapsed`, `rows_read`, `bytes_read`).
- `execute` (`editor`, mutating): executes DDL/DML SQL statements against ClickHouse.
- `table-sizes` (`viewer`, read-only): inspects `system.parts` for row counts, compressed bytes on disk, uncompressed bytes, compression ratios, and active part counts.

## Panels

- `sql-console` (**SQL Console**): SQL editor with telemetry badges and tabular result viewer.
- `tables` (**Tables & Sizes**): Bar chart comparing compressed vs. uncompressed bytes per table and sortable table metrics.

## Development

```bash
npm install
npm run dev
npm run typecheck
npm test
npm run build
```
