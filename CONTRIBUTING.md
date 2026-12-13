# Contributing to Moonrake

Thank you for your interest in contributing. This document provides guidelines for contributing to the project.

## Prerequisites

- [Node.js](https://nodejs.org/) 24+
- [pnpm](https://pnpm.io/) 10+
- [Go](https://go.dev/), [Docker](https://www.docker.com/), [kubectl](https://kubernetes.io/docs/tasks/tools/) and [Helm](https://helm.sh/) (with [mise](https://mise.jdx.dev/), `mise install` pins Helm from `mise.toml`)
- [kind](https://kind.sigs.k8s.io/) is optional; the scripts fall back to `go run`

## Development Setup

```bash
pnpm install
pnpm dev
```

`pnpm dev` starts a local kind cluster with the operator on first run, then runs the server, web app, marketing site, and docs on your machine against it. The cluster's kubeconfig is written to `.kube/config`, so your own kubeconfig is never touched.

## Commands

| Command | Description |
|---------|-------------|
| `pnpm build` | Build all packages |
| `pnpm test` | Run Nx `test` targets across packages (Playwright uses the separate `e2e` target) |
| `pnpm test:e2e` | Run Playwright (`nx run @moonrake/e2e:e2e`) |
| `pnpm lint` | Run ESLint (web) and golangci-lint (operator) |
| `pnpm dev:app` | Run only the server and web app against the dev cluster |
| `pnpm dev:site` | Run only the marketing and docs sites (no cluster required) |
| `pnpm cluster:up` | Start the kind cluster without installing Moonrake |
| `pnpm cluster:ensure` | Start the cluster and install Moonrake only if it is missing (runs before `pnpm dev`) |
| `pnpm cluster:deploy` | Rebuild the operator and install it on the cluster |
| `pnpm cluster:deploy:ui` | Same, plus the web UI in the cluster |
| `pnpm cluster:deploy:e2e` | Same, plus Dex as a test SSO provider, as the e2e suite needs |
| `pnpm cluster:password` | Print the UI admin password |
| `pnpm cluster:down` | Delete the cluster |
| `pnpm cluster:reset` | Delete and redeploy the cluster |

The e2e suite tests what is deployed in the cluster, not local dev servers. Deploy your changes with `pnpm cluster:deploy:e2e`, then run `pnpm test:e2e`: Playwright port-forwards to the UI and to Dex, logs in as the admin (password read from the cluster) and as Dex users, and checks logins, permissions, admission rules and the app flows. Set `KUBECONFIG` to run it against another cluster, for example one installed from a release with `kubectl apply -f https://moonrake.io/install.yaml` and `hack/dex`. `pnpm test:e2e:site` checks the public site at moonrake.io.

`pnpm dev` runs the server and web app locally against the dev cluster; log in as `admin` with the password from `pnpm cluster:password`. After changing the CRDs' scope, recreate the cluster with `pnpm cluster:reset`.

## Code Style

Formatting uses [Biome](https://biomejs.dev/), applied on save with the Biome extension. Run `pnpm lint` before committing.

## Commit Messages

We use [Conventional Commits](https://www.conventionalcommits.org/) for versioning and changelog generation. Use prefixes such as `feat:`, `fix:`, `docs:`, `chore:`, etc.

## Releasing

Run the **Release** workflow from the Actions tab. [Nx Release](https://nx.dev/features/manage-releases) reads the commits since the last `v*` tag, bumps the version, updates `CHANGELOG.md`, tags the release commit and creates the GitHub release. The workflow then publishes the images, the Helm chart and `install.yaml`, and refreshes moonrake.io.

`feat` and `fix` commits bump the patch version and breaking changes (`feat!:` or a `BREAKING CHANGE:` footer) bump the minor while the version is below 1.0; after that, standard semver applies. Pick a bump in the workflow to override it. Preview a release locally with `pnpm nx release --skip-publish --dry-run`.

## Pull Request Process

1. Fork the repository and create a branch from `main`
2. Make your changes and ensure `pnpm lint` and `pnpm test` pass (run `pnpm test:e2e` when you change flows covered there)
3. Open a pull request with a clear description of the change
4. Address any review feedback

## Licensing & Contributor License Agreement

This repository uses [Apache-2.0](LICENSE-APACHE) for the core libraries, operator, CRDs, plugin SDK, CLI, and official plugins, and [FSL-1.1-Apache-2.0](LICENSE-FSL) for the control-plane server (`apps/server`) and web UI (`apps/web`). See [LICENSE](LICENSE) for the full breakdown.

By submitting a pull request or other contribution to Moonrake, you agree to the terms of the [Moonrake Contributor License Agreement](CLA.md).

## Code of Conduct

This project adheres to the [Contributor Covenant Code of Conduct](CODE_OF_CONDUCT.md). By participating, you agree to uphold its standards.
