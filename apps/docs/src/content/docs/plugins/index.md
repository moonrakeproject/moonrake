---
title: Plugins Overview
description: Extend Moonrake with portable OCI plugins that add managed component types, typed outputs, backend actions, and React UI panels.
---

:::caution[Alpha]
Moonrake is in alpha. Resources, CLI flags, and plugin APIs can change between releases. Do not run Moonrake in production yet.
:::

A Moonrake plugin is an OCI 1.1 artifact that adds one or more component types to Moonrake. Each plugin declares portable `workload` specs, typed `settings` schemas, `outputs`, backend `actions`, and optional React `panels` — without touching any underlying orchestrator directly.

## How plugins work

Moonrake uses five declarative resources: `Project`, `Environment`, `Component`, `Instance`, and `Plugin`.

- A `Plugin` resource points to a pinned OCI artifact reference and declares its global or per-project scope.
- Moonrake reads the plugin manifest and registers its component types, actions, and UI panels.
- A `Component` resource selects a component type and configures its settings.
- An `Instance` resource reconciles the component in a target `Environment`, translating the plugin's portable workload specification into native resources on the active runtime backend.

If a plugin requests platform capabilities (such as `component:read`, `component:write`, or `jobs:run`), an administrator approves those capabilities during installation.

## Official plugin

Moonrake ships all eight official components in a single built-in plugin (`ghcr.io/moonrakeproject/plugins`), pre-installed by default as `moonrake`. Each component compiles down to native workloads on your runtime backend.

| Component | Purpose |
| --- | --- |
| `app` | Deploy containerized applications from container images or GitHub repositories. |
| `database` | Run managed PostgreSQL databases with a SQL console, table browser, and `pg_dump` backup jobs. |
| `kv` | Run managed Redis-compatible key-value stores with an interactive key browser. |
| `nats` | Run managed NATS JetStream messaging with a stream explorer and live subject watcher. |
| `clickhouse` | Run managed ClickHouse analytics databases with a SQL console and storage views. |
| `meilisearch` | Run managed Meilisearch search engines with an interactive search playground. |
| `object-storage` | Run managed S3-compatible object storage with a bucket browser. |
| `keycloak` | Run managed Keycloak identity servers with realm, user, and client administration. |

## Manage installed plugins

Install, inspect, upgrade, and remove plugins from the **Plugins** page in the Moonrake dashboard:

- **Install:** Paste a pinned OCI reference (for example `ghcr.io/acme/my-plugin:v1.0.0`; Moonrake rejects mutable `:latest` tags), choose cluster-wide or per-project scope, and review any requested platform capabilities or Kubernetes CRD permissions before approving.
- **Update:** Upgrade an installed plugin to a new pinned version tag; Moonrake highlights any newly added capabilities or runtime permissions for approval.
- **Remove:** Uninstall a plugin once no components depend on it (or force-remove if needed).

## Build your own plugin

Follow [Build a Plugin](/docs/plugins/build-a-plugin/) to scaffold, test, and publish a custom plugin with `@moonrake/plugin` and the Moonrake CLI.
