---
title: Deployments & Promotion
description: Understand tag tracking, digest pinning, GitHub webhooks, component links, and environment variables.
---

Moonrake separates **what a component is** (`Component`) from **what runs in each environment** (`Instance`).

## Track vs. pin releases

Every app `Instance` specifies a `spec.release.type`:

- **`track`** follows a container tag (defaulting to `Component.spec.source.config.tag`). When a GitHub webhook arrives, Moonrake resolves the tag to its current `sha256` digest and rolls out an update only if the digest changed.
- **`pin`** runs one exact `sha256` digest (`spec.release.config.digest`). Webhook deliveries do not change pinned instances.

Promoting staging to production pins production's `Instance` to `status.digest` from staging — no rebuild required.

```yaml
apiVersion: moonrake.io/v1alpha1
kind: Instance
metadata:
  name: api
  namespace: acme-production
spec:
  component: api
  replicas: 3
  release:
    type: pin
    config:
      digest: sha256:4f1c2b3a9d80e112000000000000000000000000000000000000000000000000
```

## Webhook triggers (no registry polling)

Moonrake never polls container registries on a timer. When GitHub delivers a signed `registry_package` (`published`) or `workflow_run` (`completed` + `success`) webhook to `/hooks/github`:

1. The receiver verifies the HMAC signature against matching Components' webhook secrets.
2. It marks each tracking `Instance` with the GitHub delivery ID (`moonrake.io/resolve-requested: <X-GitHub-Delivery>`).
3. The reconciler resolves the tag once per unique delivery ID and records it in `status.lastResolvedRequest`.

Repeated deliveries are automatically deduplicated without external state. If a tag fails to resolve while an older image is already running, the existing workload stays up and retries every 30 seconds.

## Environment variables & precedence

Variables merge in four layers, where later layers override earlier ones:

1. `Project.spec.variables` (plain values only)
2. `Environment.spec.variables` (plain values only)
3. `Component.spec.env` (plain values, `secretRef`, or `componentRef`)
4. `Instance.spec.env` (per-environment overrides)

Changing a variable triggers a clean rolling update of affected instances. On the Kubernetes runtime backend, Project and Environment variables are merged into a `moonrake-environment-variables` Secret in each Environment namespace and tracked via the `moonrake.io/variables-hash` pod annotation.

## Typed component links (`componentRef`)

Components in the same Environment can reference each other's outputs without hardcoding internal hostnames or connection strings:

```yaml
spec:
  env:
    - name: CACHE_URL
      valueFrom:
        componentRef:
          name: redis
          output: internalUrl
    - name: DATABASE_PASSWORD
      valueFrom:
        secretRef:
          name: database
          key: password
```

App components publish four standard `componentRef.output` values:

| Output | Value |
| --- | --- |
| `host` | Internal network hostname (`<name>.<namespace>.svc` on Kubernetes) |
| `port` | Container port from the target Component |
| `internalUrl` | `http://<host>:<port>` |
| `url` | Public URL of the target's first domain (`https://` if served over HTTPS) |

Plugin-backed components can also publish custom typed outputs (for example `DATABASE_URL` or `HOST`) declared by the plugin. Outputs marked `sensitive` are injected securely without exposing their values in status fields.

If a referenced dependency is not ready yet, the instance stays `Pending` with reason `DependencyNotReady` until the output resolves.

## Private registry pull secrets

On the Kubernetes runtime backend, configure `spec.source.config.pullSecret` with a `kubernetes.io/dockerconfigjson` Secret:

- **`scope: Project`** (default): reads the Secret from the Project's namespace (`<project>`).
- **`scope: Cluster`**: reads a shared Secret from the operator's release namespace (`moonrake`). Restrict which projects may use it via the `moonrake.io/projects` annotation (unset or `*` allows all projects).

The operator uses the Secret to resolve tags and copies it into each Environment namespace as `<instance>-pull` so pods can pull images cleanly.
