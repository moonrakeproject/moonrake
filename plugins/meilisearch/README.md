# Moonrake Meilisearch Plugin

Official Moonrake plugin providing managed Meilisearch full-text search instances (`meilisearch` component type), Meilisearch SDK actions, and an interactive **Search Playground** UI panel.

Licensed under the [Apache License 2.0](LICENSE).

## Installation

```bash
moonrake plugin install ghcr.io/moonrakeproject/plugin-meilisearch:0.1.0
```

## Component Type: `meilisearch`

- **Workload:** Stateful (`getmeili/meilisearch:v{{ .settings.version }}`), persistent volume at `/meili_data`, generated `masterKey` secret
- **Platform Capabilities:** None (`capabilities: []`)

### Settings

| Field                 | Type                            | Default        | Description                                                             |
| --------------------- | ------------------------------- | -------------- | ----------------------------------------------------------------------- |
| `version`             | `string`                        | `"1.13"`       | Meilisearch container image version (`getmeili/meilisearch:v<version>`) |
| `env`                 | `"production" \| "development"` | `"production"` | Meilisearch runtime mode (`MEILI_ENV`)                                  |
| `storageSize`         | `string`                        | `"10Gi"`       | Persistent volume size for Meilisearch data                             |
| `maxIndexingMemoryMb` | `integer`                       | `1024`         | Maximum RAM in MiB used during indexing (`128`–`65536`)                 |
| `noAnalytics`         | `boolean`                       | `true`         | Disable Meilisearch anonymous telemetry                                 |

### Outputs

- `MEILI_HOST` — Cluster DNS hostname for the Meilisearch service
- `MEILI_URL` — Internal HTTP URL (`http://<MEILI_HOST>:7700`)
- `MEILI_MASTER_KEY` _(sensitive)_ — Generated master API key managed by Moonrake

### Actions

- `indexes.list` (`viewer`, ID `indexes-list`) — List search indexes in the Meilisearch instance
- `indexes.create` (`editor`, mutating, ID `indexes-create`) — Create a new Meilisearch index
- `indexes.settings` (`viewer`, ID `indexes-settings`) — Inspect configuration settings for a Meilisearch index
- `documents.search` (`viewer`, ID `documents-search`) — Run a full-text search query with optional filter, facets, sort, limit, and offset
- `documents.add` (`editor`, mutating, ID `documents-add`) — Add or replace JSON documents in an index
- `documents.del` (`editor`, mutating, ID `documents-del`) — Delete a document from an index by ID

### Panels

- **Search Playground** (`playground`) — Browse indexes, run full-text searches with filters/facets/sort, inspect documents and index settings, and add or delete documents

## Local Development

The plugin uses the Moonrake plugin SDK layout: `src/components/meilisearch/` (`settings.ts` Zod schema & `index.ts` component definition), `src/plugin.ts` (actions), `src/api.ts` (typed React RPC client), `src/panels.ts` (lazy UI panels), and `migrations/` (Drizzle-style `gojq` schema migrations).

```bash
npm install
npm run dev              # Local plugin dev server with hot-reloading UI
npm run serve            # Serve ConnectRPC backend directly via moonrake serve
npm run typecheck        # Type-check with tsc --noEmit
npm test                 # Run unit tests
npm run test:integration # Run Testcontainers Meilisearch integration tests (requires Docker)
npm run build            # Bundle UI panels, migrations, and OCI plugin artifact
```

When changing settings in `src/components/meilisearch/settings.ts`, generate a `.jq` migration and update `migrations/meta/_journal.json`:

```bash
npm run migrate
```

## Contributing & Security

- See [CONTRIBUTING.md](CONTRIBUTING.md) for development conventions and monorepo PR guidelines.
- Report vulnerabilities privately via [SECURITY.md](SECURITY.md).
- Licensed under [Apache-2.0](LICENSE).
