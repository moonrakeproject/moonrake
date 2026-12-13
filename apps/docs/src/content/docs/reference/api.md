---
title: API Reference
description: Complete moonrake.io/v1alpha1 reference for Project, Environment, Component, Instance, and Plugin.
---

Moonrake's five declarative resources belong to API group `moonrake.io/v1alpha1` and category `moonrake`. On the Kubernetes runtime backend, they are installed as CustomResourceDefinitions and can be inspected directly with `kubectl`:

```bash
kubectl get moonrake -A   # list all Moonrake resources across namespaces
kubectl get comp -A       # short name for Component
kubectl get inst -A       # short name for Instance
kubectl get plugins       # list installed Plugins
```

## Project

Cluster-scoped (`projects`). Groups Environments and Components and owns a namespace matching `metadata.name` on the Kubernetes backend.

- Name must match `^[a-z]([-a-z0-9]*[a-z0-9])?$` and be at most 61 characters.
- Reserved names rejected: `default`, `kube`, `moonrake`, `moonrake-plugin`, `kube-*`, and `moonrake-plugin-*`.

### `Project.spec`

| Field | Type | Description |
| --- | --- | --- |
| `spec.displayName` | `string` | Label shown in the UI (defaults to `metadata.name`, max 63 chars). |
| `spec.variables` | `[]EnvVar` | Plain key/value variables injected into every Component in every Environment (max 256 items; `value` only). |

### `Project.status`

| Field | Type | Description |
| --- | --- | --- |
| `status.phase` | `string` | `Pending`, `Active`, or `Terminating`. |
| `status.namespace` | `string` | Owned namespace holding Environments and Components. |
| `status.environments` | `[]string` | Names of Environments belonging to this Project. |
| `status.conditions` | `[]Condition` | Includes `Ready` (`NamespaceConflict`, `NamespaceTerminating`, `Terminating`). |

## Environment

Namespaced (`environments`), created inside its Project's namespace. Owns namespace `<project>-<environment>` (combined length must be at most 63 characters).

### `Environment.spec`

| Field | Type | Description |
| --- | --- | --- |
| `spec.displayName` | `string` | Label shown in the UI (defaults to `metadata.name`, max 63 chars). |
| `spec.variables` | `[]EnvVar` | Plain key/value variables injected into every Component in this Environment, overriding Project variables (max 256 items; `value` only). |

### `Environment.status`

| Field | Type | Description |
| --- | --- | --- |
| `status.phase` | `string` | `Pending`, `Active`, or `Terminating`. |
| `status.namespace` | `string` | Owned namespace `<project>-<environment>` holding Instances. |
| `status.conditions` | `[]Condition` | Includes `Ready` (`ProjectNotFound`, `NamespaceConflict`, `NamespaceTerminating`). |

## Component

Namespaced (`components`, short name `comp`), defined once inside its Project's namespace. Automatically creates one `Instance` with the same name in every active Environment.

A Component uses either a plugin-backed type (`spec.plugin` + `spec.componentType`) or a direct container app source (`spec.source` + `spec.port`). The two forms are mutually exclusive.

### `Component.spec`

| Field | Type | Description |
| --- | --- | --- |
| `spec.displayName` | `string` | Label shown in the UI (defaults to `metadata.name`). |
| `spec.plugin` | `string` | Installed `Plugin` name providing this Component's type (required with `spec.componentType`). |
| `spec.componentType` | `string` | Component type ID contributed by `spec.plugin` (e.g. `app`, `postgres`, `valkey`). |
| `spec.schemaVersion` | `integer` | Settings schema version that `spec.settings` conforms to. |
| `spec.settings` | `object` | Plugin component type configuration validated against the plugin's JSON Schema. |
| `spec.source.type` | `string` | Direct app source type (`github`). |
| `spec.source.config.repo` | `string` | GitHub repository as `owner/name`. |
| `spec.source.config.image` | `string` | Registry & repository without tag/digest (e.g. `ghcr.io/acme/api`). |
| `spec.source.config.tag` | `string` | Default tag instances track (default `latest`). |
| `spec.source.config.pullSecret` | `object` | `{ name, scope }` where `scope` is `Project` (default) or `Cluster`. |
| `spec.source.trigger` | `object` | Optional `type: githubWebhook` with `events` (`registry_package`, `workflow_run`) and `secretRef: { name, key }`. |
| `spec.port` | `integer` | Container port (`1`–`65535`) for direct app Components. |
| `spec.replicas` | `integer` | Default replica count (default `1`, min `0`). |
| `spec.healthCheck.path` | `string` | HTTP probe path starting with `/` (sets readiness & liveness probes). |
| `spec.healthCheck.port` | `integer` | Probe port (defaults to `spec.port`). |
| `spec.resources.cpu` | `quantity` | Default CPU request & limit per replica (e.g. `250m`). |
| `spec.resources.memory` | `quantity` | Default memory request & limit per replica (e.g. `256Mi`). |
| `spec.env` | `[]EnvVar` | Default env vars (`value`, `valueFrom.secretRef`, or `valueFrom.componentRef`). |

## Instance

Namespaced (`instances`, short name `inst`), living in `<project>-<environment>`. `metadata.name` must equal `spec.component`.

### `Instance.spec`

| Field | Type | Description |
| --- | --- | --- |
| `spec.component` | `string` | **Required, immutable.** Name of the parent `Component`. |
| `spec.release.type` | `string` | Release policy for direct app Components: `track` (follow a tag) or `pin` (run an exact digest). |
| `spec.release.config.tag` | `string` | Optional tag override when `type: track`. |
| `spec.release.config.digest` | `string` | Required `sha256:<64 hex>` digest when `type: pin`. |
| `spec.schemaVersion` | `integer` | Settings schema version that `spec.settings` conforms to. |
| `spec.settings` | `object` | Per-environment JSON overrides deep-merged over the parent Component's `spec.settings`. |
| `spec.replicas` | `integer` | Optional replica override for this Environment. |
| `spec.resources` | `object` | Optional `{ cpu, memory }` override merged over Component defaults. |
| `spec.env` | `[]EnvVar` | Environment-specific env vars overriding Component defaults. |
| `spec.domains` | `[]string` | Up to 10 hostnames exposed via Gateway API `HTTPRoute` on the Kubernetes backend. |

### `Instance.status`

| Field | Type | Description |
| --- | --- | --- |
| `status.phase` | `string` | `Pending`, `Deploying`, `Running`, or `Failed`. |
| `status.digest` | `string` | Exact `sha256` digest currently running. |
| `status.image` | `string` | Full running image reference (`image:tag@digest` or `image@digest`). |
| `status.readyReplicas` | `integer` | Number of ready replicas. |
| `status.url` | `string` | Public URL of the first domain, if configured. |
| `status.outputs` | `object` | `{ host, port, internalUrl, url }` readable via `componentRef`. |
| `status.componentOutputs` | `map[string]OutputValue` | Declared outputs for plugin-backed Instances (`sensitive` values are stored in `<instance>-outputs` Secret). |
| `status.runtime` | `object` | Live workload summary (`revision`, `image`, replica counts, and running pods). |
| `status.revisions` | `[]InstanceRevisionSummary` | Up to the last 10 deployed revision snapshots. |
| `status.lastDeployedAt` | `date-time` | Timestamp of the last image or workload rollout. |
| `status.conditions` | `[]Condition` | `SourceReady`, `Available`, and `Ready`. |

## Plugin

Cluster-scoped (`plugins`). Installs a portable OCI 1.1 plugin artifact that contributes component types, typed outputs, backend actions, and React UI panels.

### `Plugin.spec`

| Field | Type | Description |
| --- | --- | --- |
| `spec.ref` | `string` | **Required.** Pinned OCI 1.1 artifact reference (mutable `:latest` tags are rejected). |
| `spec.pullSecretRef` | `object` | Optional `{ name }` referencing a registry pull Secret in the operator namespace. |
| `spec.scope.type` | `string` | `Cluster` (default, available to all Projects) or `Projects` (restricted to `spec.scope.projects`). |
| `spec.scope.projects` | `[]string` | Project names allowed to use this Plugin when `scope.type` is `Projects`. |
| `spec.enabled` | `boolean` | Whether the plugin is active (default `true`). |
| `spec.approvedCapabilities` | `[]string` | Admin-approved platform capabilities (`component:read`, `component:write`, `jobs:run`). |

### `Plugin.status`

| Field | Type | Description |
| --- | --- | --- |
| `status.phase` | `string` | `Pending`, `PendingApproval`, `Incompatible`, `Installing`, `Ready`, `Degraded`, `Removing`, or `Failed`. |
| `status.version` | `string` | Semantic version reported by the plugin manifest. |
| `status.resolvedDigest` | `string` | Immutable OCI digest resolved from `spec.ref`. |
| `status.pluginApiVersion` | `string` | Target `@moonrake/plugin` API version. |
| `status.componentTypes` | `[]object` | Component types contributed by this plugin, including schema versions and outputs. |
| `status.panels` | `[]object` | React UI panels contributed by this plugin. |
| `status.actions` | `[]object` | Backend actions exposed by this plugin and their minimum required roles. |
| `status.declaredCapabilities` | `[]string` | Platform capabilities requested by the plugin manifest. |
| `status.conditions` | `[]Condition` | Includes `Ready`, `ApiCompatible`, `PermissionsApproved`, and `DependentsClear`. |
