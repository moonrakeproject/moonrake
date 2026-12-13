---
title: Helm Configuration
description: Reference for Moonrake's Kubernetes runtime backend Helm chart values and operator binary flags.
---

Install or upgrade the Kubernetes runtime backend chart from GitHub Container Registry:

```bash
helm install moonrake oci://ghcr.io/moonrakeproject/charts/moonrake --version <version> \
  -n moonrake --create-namespace
```

## Chart values

| Value | Default | Description |
| --- | --- | --- |
| `gateway.ref` | `""` | Gateway API Gateway that domains attach to (`namespace/name` or `namespace/name/listener`). |
| `webhook.enabled` | `true` | Serve the GitHub webhook receiver at `/hooks/github` (port `9000`). |
| `webhook.port` | `9000` | Port for the webhook receiver. |
| `webhook.route.enabled` | `false` | Expose `/hooks/github` through a Gateway API `HTTPRoute`. |
| `webhook.route.hostnames` | `[]` | Hostnames for the webhook route (e.g. `[hooks.example.com]`). |
| `webhook.route.parentRefs` | `[]` | Custom Gateway `parentRefs` (defaults to `gateway.ref`). |
| `image.repository` | `ghcr.io/moonrakeproject/moonrake/operator` | Operator image repository. |
| `image.tag` | Chart `appVersion` | Operator image tag. |
| `replicaCount` | `1` | Operator replicas. Only the leader reconciles; every replica serves webhooks. |
| `leaderElection` | `true` | Enable leader election across operator replicas. |
| `logLevel` | `info` | Operator log verbosity (`debug`, `info`, or `error`). |
| `ui.enabled` | `true` | Deploy the web UI and API (`svc/moonrake-ui`, port `8080`). |
| `ui.image.repository` | `ghcr.io/moonrakeproject/moonrake/server` | Web UI & server image repository. |
| `ui.publicURL` | `""` | Public URL where users reach the UI (required with `ui.route.enabled`; `https://` sets `Secure` cookies). |
| `ui.auth.admin.enabled` | `true` | Enable the built-in admin account (`moonrake:admin`, password in `moonrake-ui-auth`). |
| `ui.auth.admin.username` | `admin` | Username for the built-in admin. |
| `ui.auth.sessionTTL` | `12h` | Duration of an authenticated browser session. |
| `ui.oidc.enabled` | `false` | Enable OpenID Connect single sign-on. |
| `ui.oidc.issuerURL` | `""` | OIDC issuer discovery URL. |
| `ui.oidc.clientID` | `""` | OIDC client ID. |
| `ui.oidc.clientSecretRef` | `{ name: "", key: "client-secret" }` | Secret in the release namespace holding the OIDC client secret. |
| `ui.oidc.usernameClaim` | `email` | Claim mapped to the Kubernetes username (`oidc:<value>`). |
| `ui.oidc.groupsClaim` | `groups` | Claim mapped to groups (supports dot paths such as `realm_access.roles`). |
| `ui.oidc.groupsFilter` | `""` | Optional regex keeping only matching groups. |
| `ui.route.enabled` | `false` | Expose the web UI through a Gateway API `HTTPRoute`. |
| `ui.route.hostnames` | `[]` | Hostnames for the UI route (e.g. `[moonrake.example.com]`). |
| `access.bindAdminGroup` | `true` | Bind `moonrake:admins` to `moonrake-admin` cluster-wide. |
| `access.clusterBindings` | `[]` | Additional cluster-wide role bindings (`{ role, users, groups }`). |

The complete annotated file is in [runtimes/kubernetes/chart/values.yaml](https://github.com/moonrakeproject/moonrake/blob/main/runtimes/kubernetes/chart/values.yaml).

## Operator flags

When running the operator binary directly outside the Helm chart:

| Flag | Default | Description |
| --- | --- | --- |
| `--gateway` | `""` | Gateway reference (`namespace/name` or `namespace/name/listener`). |
| `--operator-namespace` | `""` | Release namespace where shared cluster pull Secrets live. |
| `--ui-service-account` | `""` | ServiceAccount granted namespace-scoped UI access in each Project/Environment. |
| `--webhook-bind-address` | `:9000` | Address for the GitHub webhook HTTP receiver. |
| `--metrics-bind-address` | `:8080` | Address for Prometheus metrics. |
| `--health-probe-bind-address` | `:8081` | Address for operator liveness/readiness probes. |
| `--leader-elect` | `false` | Enable leader election for multi-replica installs. |
