---
title: Introduction
description: What Moonrake is, its five declarative resources, and how its runtime-agnostic model runs on Kubernetes.
---

:::caution[Alpha]
Moonrake is in alpha. Every release is an `-alpha` pre-release, and resources, settings, and behaviour can change in breaking ways between releases. Do not run it in production yet.
:::

Moonrake is a self-hosted platform for deploying applications, databases, and stateful components on your own infrastructure. Describe projects with five declarative resources (`Project`, `Environment`, `Component`, `Instance`, and `Plugin`) and get running, reachable workloads. GitHub Actions builds and pushes container images; a GitHub webhook tells Moonrake when to deploy.

## Five declarative resources

| Kind | Scope | What it manages |
| --- | --- | --- |
| `Project` | Global | Groups Environments and Components and holds shared project variables. |
| `Environment` | Project | An isolated deployment target such as `staging` or `production` with environment-level variables. |
| `Component` | Project | An application or plugin-backed workload (such as Postgres or Valkey) defined once per project with its source or plugin settings, resources, and default env. |
| `Instance` | Environment | A Component running in one Environment: per-environment settings, release policy (`track` or `pin`), replicas, overrides, and domains. |
| `Plugin` | Global | A pinned OCI 1.1 artifact that registers portable component types, typed outputs, backend actions, and React UI panels. |

Every `Component` automatically gets one `Instance` in every active `Environment` of its `Project`.

## Runtime-agnostic architecture

Moonrake's resource model and plugin SDK are designed to be runtime-agnostic. Components and plugins declare portable `workload`, `settings`, `outputs`, `actions`, and React `panels` without coupling to a specific orchestrator.

**Kubernetes** is the first supported runtime backend. When running on Kubernetes, the five resources are represented as `moonrake.io/v1alpha1` custom resources and each `Instance` reconciles into standard Kubernetes objects:

- **Namespace** for every Project (`<project>`) and Environment (`<project>-<environment>`)
- **Deployment** or **StatefulSet** and **ClusterIP Service** for every Instance
- **Gateway API `HTTPRoute`** when domains are configured
- **Secret** for merged environment variables, sensitive outputs, and copied pull credentials

## Design principles

- **Removable at any time:** Moonrake compiles declarative resources into plain underlying runtime objects. On Kubernetes, uninstall the operator and your pods, Deployments, StatefulSets, Services, and HTTPRoutes keep serving traffic untouched.
- **No external control-plane database:** Moonrake stores state directly in the runtime's native store — on Kubernetes, custom resources, annotations, and status fields — with no external Postgres or control-plane database to back up or keep in sync.
- **Portable OCI plugins:** Extend Moonrake with databases, caches, queues, and custom services packaged as OCI 1.1 artifacts without writing orchestrator-specific manifests.
- **Standard networking & access:** On Kubernetes, Moonrake uses standard Gateway API (Envoy Gateway, Cilium, Istio, NGINX Gateway Fabric, Traefik) without vendor-specific Ingress annotations, and enforces permissions for both the web UI and `kubectl` with native Kubernetes RBAC (`moonrake-viewer`, `moonrake-deployer`, `moonrake-editor`, `moonrake-admin`).

## Licensing

Moonrake's Kubernetes operator, CRDs, core libraries, plugin SDK, CLI, and official plugins are licensed under **Apache-2.0**. The control-plane server and web UI are licensed under **FSL-1.1-Apache-2.0** — free to self-host and modify for internal use or client professional services, prohibiting competing commercial hosted services, and automatically converting to Apache-2.0 two years after each release.

## Next steps

- [Install Moonrake](/docs/getting-started/installation/) on Kubernetes 1.30+.
- Follow the [Quickstart](/docs/getting-started/quickstart/) to deploy an app from GitHub and promote it from staging to production.
- Explore [Plugins Overview](/docs/plugins/) to add managed databases and stateful components or build your own.
