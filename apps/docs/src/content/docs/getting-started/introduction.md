---
title: Introduction
description: What Moonrake is and how it works as a light overlay on Kubernetes.
---

:::caution[Alpha]
Moonrake is in alpha. Every release is an `-alpha` pre-release, and resources, settings, and behaviour can change in breaking ways between releases. Do not run it in production yet.
:::

Moonrake is an open source platform for deploying applications on Kubernetes. Describe a project with four custom resources in `moonrake.io/v1alpha1` and get running, reachable workloads. GitHub Actions builds and pushes container images; a GitHub webhook tells Moonrake when to deploy.

## Four resources, plain Kubernetes underneath

| Kind | Scope | What it manages |
| --- | --- | --- |
| `Project` | Cluster | Groups Environments and Services and holds shared project variables. Creates namespace `<project>`. |
| `Environment` | Project namespace | A copy of the project such as `staging` or `production`. Creates namespace `<project>-<environment>`. |
| `Service` | Project namespace | An application defined once per project: image repository, port, health check, resources, and default env. |
| `ServiceInstance` | Environment namespace | A Service running in one Environment: release policy (`track` or `pin`), replicas, overrides, and domains. |

Every Service automatically gets one `ServiceInstance` in every active Environment of its Project. Each instance reconciles into standard Kubernetes resources:

- **Namespace** for every Project and Environment
- **Deployment** and **ClusterIP Service** for every ServiceInstance
- **Gateway API `HTTPRoute`** when domains are configured
- **Secret** for merged environment variables and copied pull credentials

## Design principles

- **Removable at any time:** Everything Moonrake creates is plain Kubernetes. Uninstall the operator and your pods, Services, and HTTPRoutes keep serving traffic untouched.
- **Kubernetes is the only datastore:** No external Postgres or control-plane database to back up or keep in sync. Even webhook delivery deduplication is stored in annotations and status fields.
- **Standard Gateway API:** Works with Envoy Gateway, Cilium, Istio, NGINX Gateway Fabric, Traefik, or any other conformant Gateway API implementation without vendor-specific annotations.
- **Native Kubernetes RBAC:** Permissions for the web UI and `kubectl` use the exact same four ClusterRoles (`moonrake-viewer`, `moonrake-deployer`, `moonrake-editor`, `moonrake-admin`) bound in Project or Environment namespaces.

## Next steps

- [Install Moonrake](/docs/getting-started/installation/) on any Kubernetes 1.30+ cluster.
- Follow the [Quickstart](/docs/getting-started/quickstart/) to deploy an app from GitHub and promote it from staging to production.
