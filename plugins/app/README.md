# Moonrake App Plugin

Default Moonrake plugin providing the `app` component type for running containerized applications from a container image or GitHub repository, along with runtime status, rollout history, scaling, and rollback actions.

## Component Type: `app`

- **Settings**: `sourceType` (`image` | `github`), `image`, `tag`, `githubRepo`, `branch`, `port`, `replicas`, `command`, `args`, `healthCheckPath`, `cpu`, `memory`
- **Outputs**: `HOST`, `PORT`, `INTERNAL_URL`, `URL`
- **Panels**: `overview` (Overview), `deployments` (Deployments)
- **Actions**: `get-status`, `list-deployments`, `deploy`, `scale`, `rollback`

## Development

```bash
npm install
npm run dev
```

## Serving the Backend

```bash
npm run serve
```

## Verification

```bash
npm run typecheck
npm test
npm run build
```

## Schema Migrations

When updating settings in `src/component.ts`, generate a `gojq` (`.jq`) migration and update `migrations/meta/_journal.json`:

```bash
npm run migrate
```
