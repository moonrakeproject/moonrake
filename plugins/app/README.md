# Moonrake App Plugin

Official Moonrake plugin providing the `app` component type for deploying containerized applications from container registry images or GitHub repositories, with runtime status, rollout history, scaling, and rollback panels and actions.

Licensed under the [Apache License 2.0](LICENSE).

## Installation

```bash
moonrake plugin install ghcr.io/moonrakeproject/plugin-app:0.1.0
```

## Component Type: `app`

- **Workload:** Declarative `stateless` workload reconciled directly by Moonrake
- **Platform Capabilities:** `component:read`, `component:write`

### Settings

| Field             | Type                  | Default          | Description                                                      |
| ----------------- | --------------------- | ---------------- | ---------------------------------------------------------------- |
| `sourceType`      | `"image" \| "github"` | `"image"`        | Deployment source: container registry image or GitHub repository |
| `image`           | `string`              | `"nginx:alpine"` | Container image repository (or `repository:tag`)                 |
| `tag`             | `string`              | `"latest"`       | Container image tag                                              |
| `githubRepo`      | `string`              | `""`             | GitHub repository in `owner/repo` format                         |
| `branch`          | `string`              | `"main"`         | Git branch tracked for GitHub deployments                        |
| `port`            | `integer`             | `8080`           | Container HTTP port (`1`–`65535`)                                |
| `replicas`        | `integer`             | `1`              | Desired number of running replicas (`0`–`100`)                   |
| `command`         | `string[]`            | `[]`             | Optional container entrypoint command override                   |
| `args`            | `string[]`            | `[]`             | Optional container command arguments                             |
| `healthCheckPath` | `string`              | `""`             | HTTP readiness and liveness probe path (e.g. `/healthz`)         |
| `cpu`             | `string`              | `"250m"`         | CPU resource request (e.g. `250m`, `1`)                          |
| `memory`          | `string`              | `"256Mi"`        | Memory resource request (e.g. `256Mi`, `1Gi`)                    |

### Outputs

- `HOST` — Cluster-internal DNS hostname for the app service
- `PORT` — Service port exposed by the application
- `INTERNAL_URL` — In-cluster HTTP URL (`http://<HOST>:<PORT>`)
- `URL` — Primary HTTP URL for the application (when a route is configured)

### Actions

- `runtime.status` (`runtime-status`, `viewer`) — Read workload rollout state and pod health via `ctx.platform.component.status()`
- `runtime.scale` (`runtime-scale`, `deployer`, mutating) — Scale desired replicas via `ctx.platform.component.updateSettings()`
- `deployments.list` (`deployments-list`, `viewer`) — List rollout revisions via `ctx.platform.component.revisions()`
- `deployments.deploy` (`deployments-deploy`, `deployer`, mutating) — Trigger a new rollout or update container image/tag via `ctx.platform.component.updateSettings()`
- `deployments.rollback` (`deployments-rollback`, `deployer`, mutating) — Roll back to a previous revision via `ctx.platform.component.rollback()`

### Panels

- **Overview** (`overview`) — Live rollout status, replica counts, pod health, and scaling controls
- **Deployments** (`deployments`) — Rollout revision history with deploy and rollback actions

## Local Development

The plugin uses the Moonrake plugin SDK layout: `src/components/app/settings.ts` (Zod settings schema), `src/components/app/index.ts` (component & workload spec), `src/plugin.ts` (actions & capabilities), `src/api.ts` (typed React RPC client), `src/panels.ts` (lazy UI panels), and `migrations/` (Drizzle-style `gojq` schema migrations).

```bash
npm install
npm run dev              # Local plugin dev server with hot-reloading UI
npm run serve            # Serve ConnectRPC backend directly via moonrake serve
npm run typecheck        # Type-check with tsc --noEmit
npm test                 # Run unit tests
npm run test:integration # Run ConnectRPC integration tests against in-memory platform
npm run build            # Bundle UI panels, migrations, and OCI plugin artifact
```

When changing settings in `src/components/app/settings.ts`, generate a `.jq` migration and update `migrations/meta/_journal.json`:

```bash
npm run migrate
```

## Contributing & Security

- See [CONTRIBUTING.md](CONTRIBUTING.md) for development conventions and monorepo PR guidelines.
- Report vulnerabilities privately via [SECURITY.md](SECURITY.md).
- Licensed under [Apache-2.0](LICENSE).
