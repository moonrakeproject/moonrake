# Contributing to `@moonrake/plugin-meilisearch`

Thank you for your interest in contributing to the Moonrake Meilisearch plugin!

> **Note:** `github.com/moonrakeproject/plugin-meilisearch` is a read-only subtree mirror of `plugins/meilisearch` in the [Moonrake monorepo](https://github.com/moonrakeproject/moonrake). Please open issues and pull requests directly against [github.com/moonrakeproject/moonrake](https://github.com/moonrakeproject/moonrake).

## Prerequisites

- [Node.js](https://nodejs.org/) 24+
- [Docker](https://www.docker.com/) (required for container-backed integration tests via `npm run test:integration`)
- [Helm](https://helm.sh/) 3+

## Commands

| Command                        | Description                                                            |
| ------------------------------ | ---------------------------------------------------------------------- |
| `npm run dev`                  | Start the local Moonrake plugin dev server with hot-reloading UI       |
| `npm run serve`                | Run the ConnectRPC plugin backend directly from `src/plugin.ts`        |
| `npm run typecheck`            | Type-check TypeScript sources (`tsc --noEmit`)                         |
| `npm test`                     | Run unit tests (`src/plugin.test.ts`)                                  |
| `npm run test:integration`     | Run Meilisearch Testcontainers integration tests (requires Docker)     |
| `npm run build`                | Bundle UI panels, package migrations, and generate the plugin artifact |
| `npm run migrate`              | Generate a `gojq` (`.jq`) migration after settings schema changes      |
| `helm lint charts/meilisearch` | Lint the `meilisearch` component Helm chart                            |

## Code Conventions

- **No `as` casts**: Use explicit runtime checks, type guards, or proper typing instead of TypeScript `as` assertions.
- **Conventional Commits**: Follow [Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`, `docs:`, `chore:`, `test:`, etc.).
- **Settings Schema Migrations**: Whenever you modify `meilisearchSettings` in `src/component.ts`, run `npm run migrate` (`moonrake migrate`) to generate a Drizzle-style `.jq` migration and update `migrations/meta/_journal.json`.
- **Keep it simple**: Avoid unnecessary abstractions or over-engineering.

## Pull Request Checklist

1. Fork [github.com/moonrakeproject/moonrake](https://github.com/moonrakeproject/moonrake) and create a branch from `main`.
2. Make your changes under `plugins/meilisearch/`.
3. Verify locally:

   ```bash
   npm run typecheck
   npm test
   npm run build
   helm lint charts/meilisearch
   ```

   Run `npm run test:integration` when modifying Meilisearch HTTP client or search/index actions.
4. Open a pull request on `moonrakeproject/moonrake` with a clear description of your change.

## Code of Conduct

This project adheres to the [Contributor Covenant Code of Conduct](CODE_OF_CONDUCT.md). By participating, you agree to uphold its standards.
