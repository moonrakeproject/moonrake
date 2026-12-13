# Moonrake

Self-hosted platform for deploying apps. Connect a GitHub repo and Moonrake deploys it to your own Kubernetes cluster.

> **Alpha.** Releases can break things between versions. Not for production yet.

[![CI](https://github.com/moonrakeproject/moonrake/actions/workflows/ci.yml/badge.svg)](https://github.com/moonrakeproject/moonrake/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/moonrakeproject/moonrake?include_prereleases&sort=semver)](https://github.com/moonrakeproject/moonrake/releases)
[![License](https://img.shields.io/badge/license-Apache--2.0%20%2F%20FSL--1.1-blue)](LICENSE)

## What it does

- Deploy apps from GitHub: Actions builds the image, a webhook triggers the rollout
- Run each service in staging, production or any other environment
- Promote by pinning production to the exact image staging runs
- Serve apps on custom domains through any Gateway API implementation
- Manage environment variables per project, environment and service, and wire services together
- Log in with single sign-on from any OpenID Connect provider; who can view, deploy or change each project and environment is Kubernetes RBAC
- Everything is plain Kubernetes, so it keeps running if Moonrake is removed

## Getting started

Install on any Kubernetes 1.30+ cluster:

```bash
kubectl apply -f https://moonrake.io/install.yaml
```

Or with Helm, to configure it:

```bash
helm install moonrake oci://ghcr.io/moonrakeproject/charts/moonrake --version <version> -n moonrake --create-namespace   # e.g. 0.1.0-alpha.1
```

Log in to the UI as `admin` with the generated password:

```bash
kubectl -n moonrake port-forward svc/moonrake-ui 8080:8080
kubectl -n moonrake get secret moonrake-ui-auth -o jsonpath='{.data.password}' | base64 -d
```

See [moonrake.io/docs](https://moonrake.io/docs/getting-started/installation/) for options, single sign-on and granting access.

The core is a Kubernetes operator in [runtimes/kubernetes](runtimes/kubernetes): describe
projects, environments and services as Kubernetes resources, build with GitHub
Actions, and deploy on a GitHub webhook. Its
[README](runtimes/kubernetes/README.md#quickstart-deploy-an-app-from-github) has a
quickstart.

## Docs

Guides and reference at [moonrake.io/docs](https://moonrake.io/docs).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

Moonrake uses two licenses across this repository (see [LICENSE](LICENSE)):

- **[Apache-2.0](LICENSE-APACHE):** Kubernetes operator and Helm chart (`runtimes/`), CRDs and state store (`state/`), core libraries, plugin SDK, UI kit, CLI (`packages/`), protocol (`proto/`), and official plugins (`plugins/`).
- **[FSL-1.1-Apache-2.0](LICENSE-FSL):** Control-plane server (`apps/server`) and web dashboard (`apps/web`). Free to self-host, modify, and use internally or for client professional services; prohibits competing commercial hosted services. Each release automatically converts to Apache-2.0 after two years.
- **Brand & website:** `apps/marketing` and Moonrake trademarks are proprietary (see [apps/marketing/LICENSE](apps/marketing/LICENSE) and [TRADEMARKS.md](TRADEMARKS.md)).
