---
title: API Reference
description: Complete moonrake.io/v1alpha1 CRD reference for Project, Environment, Service, and ServiceInstance.
---

All custom resources belong to API group `moonrake.io/v1alpha1` and category `moonrake`.

```bash
kubectl get moonrake -A              # list all Moonrake resources across namespaces
kubectl get services.moonrake.io -A # disambiguate from core v1 Service
kubectl get si -A                # short name for ServiceInstance
```

## Project

Cluster-scoped (`projects`). Groups Environments and Services and owns a namespace matching `metadata.name`.

- Name must match `^[a-z]([-a-z0-9]*[a-z0-9])?$` and be at most 61 characters.
- Reserved names rejected: `default`, `kube`, `moonrake`, and `kube-*`.

### `Project.spec`

| Field | Type | Description |
| --- | --- | --- |
| `spec.displayName` | `string` | Label shown in the UI (defaults to `metadata.name`, max 63 chars). |
| `spec.variables` | `[]EnvVar` | Plain key/value variables injected into every Service in every Environment (max 256 items; `value` only). |

### `Project.status`

| Field | Type | Description |
| --- | --- | --- |
| `status.phase` | `string` | `Pending`, `Active`, or `Terminating`. |
| `status.namespace` | `string` | Owned namespace holding Environments and Services. |
| `status.environments` | `[]string` | Names of Environments belonging to this Project. |
| `status.conditions` | `[]Condition` | Includes `Ready` (`NamespaceConflict`, `NamespaceTerminating`, `Terminating`). |

## Environment

Namespaced (`environments`), created inside its Project's namespace. Owns namespace `<project>-<environment>` (combined length must be at most 63 characters).

### `Environment.spec`

| Field | Type | Description |
| --- | --- | --- |
| `spec.displayName` | `string` | Label shown in the UI (defaults to `metadata.name`, max 63 chars). |
| `spec.variables` | `[]EnvVar` | Plain key/value variables injected into every Service in this Environment, overriding Project variables (max 256 items; `value` only). |

### `Environment.status`

| Field | Type | Description |
| --- | --- | --- |
| `status.phase` | `string` | `Pending`, `Active`, or `Terminating`. |
| `status.namespace` | `string` | Owned namespace `<project>-<environment>` holding ServiceInstances. |
| `status.conditions` | `[]Condition` | Includes `Ready` (`ProjectNotFound`, `NamespaceConflict`, `NamespaceTerminating`). |

## Service

Namespaced (`services.moonrake.io`), defined once inside its Project's namespace. Automatically creates one `ServiceInstance` with the same name in every active Environment.

### `Service.spec`

| Field | Type | Description |
| --- | --- | --- |
| `spec.displayName` | `string` | Label shown in the UI (defaults to `metadata.name`). |
| `spec.port` | `integer` | **Required.** Container port (`1`–`65535`). |
| `spec.replicas` | `integer` | Default replica count (default `1`, min `0`). |
| `spec.healthCheck.path` | `string` | HTTP probe path starting with `/` (sets readiness & liveness probes). |
| `spec.healthCheck.port` | `integer` | Probe port (defaults to `spec.port`). |
| `spec.resources.cpu` | `quantity` | Default CPU request & limit per replica (e.g. `250m`). |
| `spec.resources.memory` | `quantity` | Default memory request & limit per replica (e.g. `256Mi`). |
| `spec.env` | `[]EnvVar` | Default env vars (`value`, `valueFrom.secretRef`, or `valueFrom.serviceRef`). |
| `spec.source.type` | `string` | **Required.** `github`. |
| `spec.source.config.repo` | `string` | **Required.** GitHub repository as `owner/name`. |
| `spec.source.config.image` | `string` | **Required.** Registry & repository without tag/digest (e.g. `ghcr.io/acme/api`). |
| `spec.source.config.tag` | `string` | Default tag instances track (default `latest`). |
| `spec.source.config.pullSecret` | `object` | `{ name, scope }` where `scope` is `Project` (default) or `Cluster`. |
| `spec.source.trigger` | `object` | Optional `type: githubWebhook` with `events` (`registry_package`, `workflow_run`) and `secretRef: { name, key }`. |

## ServiceInstance

Namespaced (`serviceinstances`, short name `si`), living in `<project>-<environment>`. `metadata.name` must equal `spec.service`.

### `ServiceInstance.spec`

| Field | Type | Description |
| --- | --- | --- |
| `spec.service` | `string` | **Required, immutable.** Name of the parent `Service`. |
| `spec.release.type` | `string` | **Required.** `track` (follow a tag) or `pin` (run an exact digest). |
| `spec.release.config.tag` | `string` | Optional tag override when `type: track`. |
| `spec.release.config.digest` | `string` | Required `sha256:<64 hex>` digest when `type: pin`. |
| `spec.replicas` | `integer` | Optional replica override for this Environment. |
| `spec.resources` | `object` | Optional `{ cpu, memory }` override merged over Service defaults. |
| `spec.env` | `[]EnvVar` | Environment-specific env vars overriding Service defaults. |
| `spec.domains` | `[]string` | Up to 10 hostnames exposed via Gateway API `HTTPRoute`. |

### `ServiceInstance.status`

| Field | Type | Description |
| --- | --- | --- |
| `status.phase` | `string` | `Pending`, `Deploying`, `Running`, or `Failed`. |
| `status.digest` | `string` | Exact `sha256` digest currently running. |
| `status.image` | `string` | Full running image reference (`image:tag@digest` or `image@digest`). |
| `status.readyReplicas` | `integer` | Number of ready pods. |
| `status.url` | `string` | Public URL of the first domain, if configured. |
| `status.outputs` | `object` | `{ host, port, internalUrl, url }` readable via `serviceRef`. |
| `status.lastDeployedAt` | `date-time` | Timestamp of the last image rollout. |
| `status.conditions` | `[]Condition` | `SourceReady`, `Available`, and `Ready`. |
