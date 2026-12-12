# Meilisearch Moonrake Plugin

Moonrake plugin providing managed Meilisearch full-text search instances (`meilisearch` component type), zero-dependency HTTP API actions, and an interactive **Search Playground** UI panel.

## Component Type: `meilisearch`

### Settings

| Field                 | Type                            | Default        | Description                                                             |
| --------------------- | ------------------------------- | -------------- | ----------------------------------------------------------------------- |
| `version`             | `string`                        | `"1.13"`       | Meilisearch container image version (`getmeili/meilisearch:v<version>`) |
| `env`                 | `"production" \| "development"` | `"production"` | Meilisearch runtime mode (`MEILI_ENV`)                                  |
| `storageSize`         | `string`                        | `"10Gi"`       | Persistent volume size for Meilisearch data                             |
| `maxIndexingMemoryMb` | `integer`                       | `1024`         | Maximum RAM in MiB used during indexing                                 |
| `noAnalytics`         | `boolean`                       | `true`         | Disable Meilisearch anonymous telemetry                                 |

### Outputs

- `MEILI_HOST` — Cluster DNS hostname for the Meilisearch service
- `MEILI_URL` — Internal HTTP URL (`http://<MEILI_HOST>:7700`)
- `MEILI_MASTER_KEY` _(sensitive)_ — Generated master API key stored in a Kubernetes Secret

### Actions

- `list-indexes` (`viewer`) — List indexes in the Meilisearch instance
- `search` (`viewer`) — Query an index with optional filter, facets, sort, limit, and offset
- `get-settings` (`viewer`) — Fetch index settings
- `add-documents` (`editor`, mutating) — Add or replace documents in an index
- `delete-document` (`editor`, mutating) — Delete a document from an index by ID
- `create-index` (`editor`, mutating) — Create a new Meilisearch index

### Panel

- **Search Playground** (`playground`) — Browse indexes, run full-text searches with filters/facets/sort, inspect documents, view index settings, and add or delete documents.

## Development

```bash
npm install
npm run dev
```

## Schema Migrations

When you change settings in `src/plugin.ts`, generate a TypeScript migration and update the schema snapshot:

```bash
npm run migrate
```

## Building & Publishing

```bash
npm run build
npm run build -- --push ghcr.io/moonrakeproject/plugin-meilisearch:v0.1.0
```
