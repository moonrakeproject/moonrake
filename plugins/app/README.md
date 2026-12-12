# Moonrake App Plugin

Official Moonrake plugin providing the `app` component type for deploying containerized applications from container registry images or GitHub repositories, with runtime status, rollout history, scaling, and rollback panels and actions.

Licensed under the [Apache License 2.0](LICENSE).

## Installation

```bash
moonrake plugin install ghcr.io/moonrakeproject/plugin-app:0.1.0
```

## Component Type: `app`

- **Chart:** `charts/app`
- **Kubernetes RBAC Permissions:** Scoped `apps` (`deployments`: `get`, `list`, `patch`; `replicasets`: `get`, `list`), core (`pods`: `get`, `list`), and `moonrake.io` (`instances`: `get`, `list`, `patch`)

### Settings

| Field             | Type                  | Default          | Description                                                      |
| ----------------- | --------------------- | ---------------- | ---------------------------------------------------------------- |
| `sourceType`      | `"image" \| "github"` | `"image"`        | Deployment source: container registry image or GitHub repository |
| `image`           | `string`              | `"nginx:alpine"` | Container image repository (or `repository:tag`)                 |
| `tag`             | `string`              | `"latest"`       | Container image tag                                              |
| `githubRepo`      | `string`              | `""`             | GitHub repository in `owner/repo` format                         |
| `branch`          | `string`              | `"main"`         | Git branch tracked for GitHub deployments                        |
| `port`            | `integer`             | `8080`           | Container HTTP port (`1`–`65535`)                                |
| `replicas`        | `integer`             | `1`              | Desired number of running pod replicas (`0`–`100`)               |
| `command`         | `string[]`            | `[]`             | Optional container entrypoint command override                   |
| `args`            | `string[]`            | `[]`             | Optional container command arguments                             |
| `healthCheckPath` | `string`              | `""`             | HTTP readiness and liveness probe path (e.g. `/healthz`)         |
| `cpu`             | `string`              | `"250m"`         | CPU resource request/limit (e.g. `250m`, `1`)                    |
| `memory`          | `string`              | `"256Mi"`        | Memory resource request/limit (e.g. `256Mi`, `1Gi`)              |

### Outputs

- `HOST` — Cluster-internal DNS hostname for the app Service
- `PORT` — Service port exposed by the application
- `INTERNAL_URL` — In-cluster HTTP URL (`http://<HOST>:<PORT>`)
- `URL` — Primary HTTP URL for the application

### Actions

- `runtime.status` (`runtime-status`, `viewer`) — Read Deployment rollout state and pod health
- `runtime.scale` (`runtime-scale`, `deployer`, mutating) — Scale Deployment replicas
- `deployments.list` (`deployments-list`, `viewer`) — List ReplicaSet rollout revisions for the app
- `deployments.deploy` (`deployments-deploy`, `deployer`, mutating) — Trigger a new rollout or update container image/tag/digest
- `deployments.rollback` (`deployments-rollback`, `deployer`, mutating) — Roll back the Deployment to a previous ReplicaSet revision

### Panels

- **Overview** (`overview`) — Live deployment status, replica counts, pod health, and scaling controls
- **Deployments** (`deployments`) — Rollout revision history with deploy and rollback actions

## Local Development

The plugin uses the Moonrake plugin SDK layout: `src/component.ts` (component & Zod settings), `src/plugin.ts` (actions & RBAC), `src/api.ts` (typed React RPC client), `src/panels.ts` (lazy UI panels), and `migrations/` (Drizzle-style `gojq` schema migrations).

```bash
npm install
npm run dev              # Local plugin dev server with hot-reloading UI
npm run serve            # Serve ConnectRPC backend directly via moonrake serve
npm run typecheck        # Type-check with tsc --noEmit
npm test                 # Run unit tests
npm run test:integration # Run k3s-backed integration tests (requires Docker)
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
