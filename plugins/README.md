# `@moonrake/plugins`

Official Moonrake plugins bundle shipped as a single plugin (`moonrake`) with one backend container and 8 built-in components.

> **Repository:** This package is mirrored at [github.com/moonrakeproject/plugins](https://github.com/moonrakeproject/plugins) from `plugins/` in [moonrakeproject/moonrake](https://github.com/moonrakeproject/moonrake).

## Included Components

| Component | Description | Panels |
| --- | --- | --- |
| `app` | Stateless containerized apps with scaling, rolling restarts, and revision rollbacks | `overview`, `deployments` |
| `postgres` | Managed PostgreSQL databases with SQL console, table browser, and `pg_dump` backup jobs | `postgres-sql-console`, `postgres-tables` |
| `valkey` | Managed Valkey in-memory data store with interactive key browser and stats | `keys` |
| `nats` | Managed NATS JetStream messaging with stream explorer, publisher, and live subject watcher | `streams` |
| `clickhouse` | Managed ClickHouse OLAP analytics databases with SQL console and table storage breakdown | `clickhouse-sql-console`, `clickhouse-tables` |
| `meilisearch` | Managed Meilisearch full-text search with interactive Search Playground | `playground` |
| `seaweedfs` | Managed SeaweedFS S3-compatible object storage with streaming Bucket Browser | `buckets` |
| `keycloak` | Managed Keycloak identity and access management with realm, user, and client admin | `admin` |

## Artifacts

- **OCI Plugin Artifact:** `ghcr.io/moonrakeproject/plugins:<version>`
- **Backend Container Image:** `ghcr.io/moonrakeproject/plugins-backend:<version>`

## Structure

```text
plugins/
├── src/
│   ├── plugin.ts              # Unified definePlugin() definition ("moonrake")
│   ├── api.ts                 # Typed React client (createClient<typeof plugin>())
│   ├── panels.ts              # All 11 panel registrations
│   ├── components/            # Component definitions & Zod settings schemas (8 components)
│   ├── actions/               # Namespaced ConnectRPC actions per component
│   ├── panels/                # React panel UIs per component
│   ├── tests/                 # Unit tests (no Docker required)
│   └── integration/           # ConnectRPC & Testcontainers integration tests
├── migrations/meta/           # Settings schema snapshots and _journal.json
├── Dockerfile                 # Unified backend container image
└── package.json
```

## Development

```bash
npm run typecheck
npm test
npm run test:integration
npm run build
```

## License

[Apache-2.0](LICENSE)
