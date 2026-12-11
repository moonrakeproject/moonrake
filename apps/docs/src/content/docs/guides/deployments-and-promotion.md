---
title: Deployments & Promotion
description: Understand tag tracking, digest pinning, GitHub webhooks, service links, and environment variables.
---

Moonrake separates **what a service is** (`Service`) from **what runs in each environment** (`ServiceInstance`).

## Track vs. pin releases

Every `ServiceInstance` specifies a `spec.release.type`:

- **`track`** follows a container tag (defaulting to `Service.spec.source.config.tag`). When a GitHub webhook arrives, the operator resolves the tag to its current `sha256` digest and updates the Deployment only if the digest changed.
- **`pin`** runs one exact `sha256` digest (`spec.release.config.digest`). Webhook deliveries do not change pinned instances.

Promoting staging to production pins production's `ServiceInstance` to `status.digest` from staging — no rebuild required.

```yaml
apiVersion: moonrake.io/v1alpha1
kind: ServiceInstance
metadata:
  name: api
  namespace: acme-production
spec:
  service: api
  replicas: 3
  release:
    type: pin
    config:
      digest: sha256:4f1c2b3a9d80e112000000000000000000000000000000000000000000000000
```

## Webhook triggers (no registry polling)

Moonrake never polls container registries on a timer. When GitHub delivers a signed `registry_package` (`published`) or `workflow_run` (`completed` + `success`) webhook to `/hooks/github`:

1. The receiver verifies the HMAC signature against matching Services' webhook Secrets.
2. It patches `moonrake.io/resolve-requested: <X-GitHub-Delivery>` onto each tracking `ServiceInstance`.
3. The controller resolves the tag once per unique delivery ID and records it in `status.lastResolvedRequest`.

Repeated deliveries are automatically deduplicated without external state. If a tag fails to resolve while an older image is already running, the existing Deployment stays up and retries every 30 seconds.

## Environment variables & precedence

Variables merge in four layers, where later layers override earlier ones:

1. `Project.spec.variables` (plain values only)
2. `Environment.spec.variables` (plain values only)
3. `Service.spec.env` (plain values, `secretRef`, or `serviceRef`)
4. `ServiceInstance.spec.env` (per-environment overrides)

Project and Environment variables are merged into a `moonrake-environment-variables` Secret in each Environment namespace. Changing a variable updates the `moonrake.io/variables-hash` pod annotation and triggers a clean rolling update.

## Typed service links (`serviceRef`)

Services in the same Environment can reference each other's outputs without hardcoding cluster DNS names:

```yaml
spec:
  env:
    - name: CACHE_URL
      valueFrom:
        serviceRef:
          name: redis
          output: internalUrl
    - name: DATABASE_PASSWORD
      valueFrom:
        secretRef:
          name: database
          key: password
```

Available `serviceRef.output` values:

| Output | Value |
| --- | --- |
| `host` | In-cluster DNS name (`<name>.<namespace>.svc`) |
| `port` | Container port from the target Service |
| `internalUrl` | `http://<host>:<port>` |
| `url` | Public URL of the target's first domain (`https://` if served by an HTTPS listener) |

If a referenced dependency is not ready yet, the instance stays `Pending` with reason `DependencyNotReady` until the output resolves.

## Private registry pull secrets

Configure `spec.source.config.pullSecret` with a `kubernetes.io/dockerconfigjson` Secret:

- **`scope: Project`** (default): reads the Secret from the Project's namespace (`<project>`).
- **`scope: Cluster`**: reads a shared Secret from the operator's release namespace (`moonrake`). Restrict which projects may use it via the `moonrake.io/projects` annotation (unset or `*` allows all projects).

The operator uses the Secret to resolve tags and copies it into each Environment namespace as `<instance>-pull` so pods can pull images cleanly.
