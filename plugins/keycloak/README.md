# Moonrake Keycloak Plugin

Official Moonrake plugin providing managed Keycloak identity and access management (`keycloak` component type), Admin REST API actions for realms, users, and clients, and an interactive **Realms, Users & Clients** administration panel.

Licensed under the [Apache License 2.0](LICENSE).

## Installation

```bash
moonrake plugin install ghcr.io/moonrakeproject/plugin-keycloak:0.1.0
```

## Component Type: `keycloak`

- **Workload:** Declarative `stateless` workload (`quay.io/keycloak/keycloak:<version>`, operator-generated bootstrap admin password secret, HTTP port `8080`, `/realms/master` readiness probe, optional Gateway `HTTPRoute`)
- **Cross-Plugin Database Wiring:** `databaseUrl` supports Moonrake variable references (e.g. `${{ postgres.DATABASE_URL }}`), wiring `KC_DB=postgres`, `KC_DB_URL`, `KC_DB_USERNAME`, and `KC_DB_PASSWORD` into the Keycloak workload and switching args from `start-dev` to `start --optimized`.
- **Platform Capabilities:** None required (`capabilities: []`)

### Settings

| Field          | Type                          | Default        | Description                                                                            |
| -------------- | ----------------------------- | -------------- | -------------------------------------------------------------------------------------- |
| `databaseUrl`  | `string` _(secret / varRef)_  | `""`           | PostgreSQL connection URL (wire a sibling database via `${{ postgres.DATABASE_URL }}`) |
| `version`      | `"26.0" \| "26.1"`            | `"26.1"`       | Keycloak server image version                                                          |
| `adminUser`    | `string`                      | `"admin"`      | Bootstrap administrator username (immutable)                                           |
| `hostname`     | `string`                      | `""`           | Optional public hostname for Keycloak (e.g. `auth.example.com`)                        |
| `proxyHeaders` | `"xforwarded" \| "forwarded"` | `"xforwarded"` | Reverse proxy header mode                                                              |
| `replicas`     | `integer`                     | `1`            | Number of Keycloak replicas (`1`–`10`)                                                 |
| `cpu`          | `string`                      | `"500m"`       | CPU request and limit (e.g. `500m`, `2`)                                               |
| `memory`       | `string`                      | `"1Gi"`        | Memory request and limit (e.g. `1Gi`, `2Gi`)                                           |

### Outputs

- `KEYCLOAK_INTERNAL_URL` — Cluster-internal HTTP URL (`http://<instance>.<namespace>.svc:8080`)
- `KEYCLOAK_URL` — Public or cluster URL for Keycloak
- `KEYCLOAK_ADMIN_USER` — Keycloak bootstrap administrator username
- `KEYCLOAK_ADMIN_PASSWORD` _(sensitive)_ — Keycloak bootstrap administrator password

### Actions

- `realms.list` (`realms-list`, `viewer`) — List all Keycloak realms
- `realms.create` (`realms-create`, `editor`, mutating) — Create a new Keycloak realm
- `users.list` (`users-list`, `viewer`) — List users in a Keycloak realm
- `users.create` (`users-create`, `editor`, mutating) — Create a user in a Keycloak realm
- `users.del` (`users-del`, `editor`, mutating) — Delete a user from a Keycloak realm
- `clients.list` (`clients-list`, `viewer`) — List OIDC/OAuth clients in a Keycloak realm
- `clients.create` (`clients-create`, `editor`, mutating) — Create an OIDC client in a Keycloak realm
- `clients.del` (`clients-del`, `editor`, mutating) — Delete a client from a Keycloak realm

### Panels

- **Realms, Users & Clients** (`admin`) — Split-pane realm browser, user & client management tables, create/delete workflows, and JSON inspector

## Local Development

The plugin uses the Moonrake plugin SDK layout: `src/components/keycloak/` (`settings.ts` Zod schema & `index.ts` component definition), `src/plugin.ts` (actions), `src/api.ts` (typed React RPC client), `src/panels.ts` (lazy UI panels), and `migrations/` (Drizzle-style `gojq` schema migrations).

```bash
npm install
npm run dev              # Local plugin dev server with hot-reloading UI
npm run serve            # Serve ConnectRPC backend directly via moonrake serve
npm run typecheck        # Type-check with tsc --noEmit
npm test                 # Run unit tests
npm run test:integration # Run Testcontainers Keycloak integration tests (requires Docker)
npm run build            # Bundle UI panels, migrations, and OCI plugin artifact
```

When changing settings in `src/components/keycloak/settings.ts`, generate a `.jq` migration and update `migrations/meta/_journal.json`:

```bash
npm run migrate
```

## Contributing & Security

- See [CONTRIBUTING.md](CONTRIBUTING.md) for development conventions and monorepo PR guidelines.
- Report vulnerabilities privately via [SECURITY.md](SECURITY.md).
- Licensed under [Apache-2.0](LICENSE).
