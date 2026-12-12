---
title: Access & SSO
description: Manage permissions with native Kubernetes RBAC and enable OpenID Connect single sign-on for the Moonrake web UI.
---

Moonrake has no separate user database or proprietary permission layer. On the Kubernetes runtime backend, access for both the web UI and `kubectl` is enforced by native Kubernetes RBAC.

## Built-in ClusterRoles

The Helm chart installs four cumulative ClusterRoles (which also aggregate into Kubernetes' built-in `view`, `edit`, and `admin` roles):

| ClusterRole | Permissions |
| --- | --- |
| `moonrake-viewer` | Read Projects, Environments, Components, Instances, pods, logs, and events |
| `moonrake-deployer` | Everything in `moonrake-viewer`, plus deploy, promote, and scale (`instances/deploy` and `instances/scale`) |
| `moonrake-editor` | Everything in `moonrake-deployer`, plus edit Environments, Components, Instances, variables, and Secrets |
| `moonrake-admin` | Everything in `moonrake-editor`, plus create/delete Projects, manage Plugins, and manage RoleBindings |

## Project vs. Environment bindings

Create a `RoleBinding` in a **Project namespace** (`acme`) to grant access across the entire project. The operator automatically propagates that binding into every Environment namespace (`acme-staging`, `acme-production`) and cleans it up when removed:

```bash
kubectl -n acme create rolebinding alice \
  --clusterrole=moonrake-editor \
  --user=oidc:alice@example.com
```

Create a `RoleBinding` directly in an **Environment namespace** to scope access to a single environment — for example allowing developers to edit staging while keeping production read-only:

```bash
kubectl -n acme-staging create rolebinding devs \
  --clusterrole=moonrake-editor \
  --group=oidc:developers

kubectl -n acme-production create rolebinding devs \
  --clusterrole=moonrake-viewer \
  --group=oidc:developers
```

To grant a role cluster-wide across all projects, configure `access.clusterBindings` in your Helm values.

## OpenID Connect (SSO)

The web UI supports any OpenID Connect provider using Authorization Code + PKCE — including Keycloak, Authentik, Zitadel, Okta, Microsoft Entra ID, Google, or GitHub via [Dex](https://dexidp.io).

1. Register an OIDC client at your provider with redirect URL `<ui.publicURL>/api/auth/oidc/callback`.
2. Store the client secret in a Secret in the `moonrake` namespace:

```bash
kubectl -n moonrake create secret generic moonrake-oidc \
  --from-literal=client-secret=<client-secret>
```

3. Enable OIDC via Helm:

```bash
helm upgrade moonrake oci://ghcr.io/moonrakeproject/charts/moonrake --version <version> \
  -n moonrake --reuse-values \
  --set ui.publicURL=https://moonrake.example.com \
  --set ui.oidc.enabled=true \
  --set ui.oidc.issuerURL=https://keycloak.example.com/realms/acme \
  --set ui.oidc.clientID=moonrake \
  --set ui.oidc.clientSecretRef.name=moonrake-oidc
```

Users sign in as `oidc:<email>` with groups `oidc:<group>` from the `groups` claim (configurable via `ui.oidc.usernameClaim`, `ui.oidc.groupsClaim`, and `ui.oidc.groupsFilter`). A new SSO user sees no projects until granted a Moonrake role via RBAC.

## Security model

- **Built-in admin:** Logs in as user `moonrake:admin` in group `moonrake:admins` (bound to `moonrake-admin` when `access.bindAdminGroup=true`). Disable after enabling SSO with `--set ui.auth.admin.enabled=false`.
- **Sessions:** Stored in AES-GCM encrypted `HttpOnly`, `SameSite=Lax` cookies (`Secure` when `ui.publicURL` uses `https://`), sealed with keys in `<release>-ui-session`. Rotating the admin password invalidates active admin sessions.
- **Authorization:** The UI backend checks every request against Kubernetes with a `SubjectAccessReview` for the signed-in user before performing any action.
