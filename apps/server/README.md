# Server

Stateless Go server for Moonrake. Serves the embedded web UI, logs people in, reads and writes Moonrake resources and Secrets through the configured state driver, and streams workload logs, events, and live `Instance` status.

With the default Kubernetes backend (`state/crd` + `runtimes/kubernetes`), all persistent state lives in Kubernetes and the operator in `runtimes/kubernetes` handles reconciliation.

## Authentication and authorization

- **Login**: the built-in admin, whose password is generated on first start into the Secret `AUTH_ADMIN_SECRET`, or OpenID Connect single sign-on (Authorization Code with PKCE). Either way the result is an AES-GCM encrypted, HttpOnly, SameSite=Lax session cookie, sealed with keys from the Secret `AUTH_SESSION_SECRET`. To rotate them, move `current` to `previous`, write a new 32-byte `current` and restart.
- **Authorization**: every route declares the Kubernetes RBAC permissions it needs (`internal/api/routes.go`). The backend checks them for the logged-in identity with a SubjectAccessReview, cached for `AUTH_SAR_CACHE_TTL`, then acts with its own ServiceAccount. There is no permission model of its own; grant access with RoleBindings to the `moonrake-*` ClusterRoles.
- **Identities**: the admin is user `moonrake:admin` in groups `moonrake:admins` and `moonrake:authenticated`. SSO users are `<OIDC_USERNAME_PREFIX><username claim>` with groups `<OIDC_GROUPS_PREFIX><group>` plus `moonrake:authenticated`.
- Cross-origin requests that change state are rejected, and every change is audit logged.

Endpoints: `GET /api/auth/providers`, `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/me`, `GET /api/auth/oidc/login` and `/callback`, and `GET /api/projects/{project}/capabilities` for what the UI may show.

## Local

```bash
export KUBECONFIG=$(pwd)/.kube/config
pnpm nx run @moonrake/server:dev
```

It needs a cluster with Moonrake installed (`pnpm cluster:ensure`); log in as `admin` with the password from `pnpm cluster:password`.

## Configuration

| Env var | Default | Description |
|---|---|---|
| `ADDR` | `:8080` | HTTP listen address |
| `KUBECONFIG` | `""` | Path to kubeconfig (falls back to in-cluster config) |
| `OPERATOR_NAMESPACE` | `moonrake` | Namespace holding the login and session Secrets and shared registries |
| `PUBLIC_URL` | `""` | URL users reach the UI at; `https` makes cookies Secure |
| `AUTH_ADMIN_ENABLED` | `true` | Allow the built-in admin to log in |
| `AUTH_ADMIN_USER` | `admin` | The admin's username |
| `AUTH_ADMIN_SECRET` | `moonrake-ui-auth` | Secret holding the admin password (key `password`), created if missing |
| `AUTH_SESSION_SECRET` | `moonrake-ui-session` | Secret holding the session keys (`current`, optional `previous`), created if missing |
| `AUTH_SESSION_TTL` | `12h` | How long a login lasts |
| `AUTH_SAR_CACHE_TTL` | `5s` | How long authorization answers are cached |
| `OIDC_ISSUER_URL` | `""` | Enables SSO with this OpenID Connect provider |
| `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` | `""` | The client registered at the provider |
| `OIDC_REDIRECT_URL` | `PUBLIC_URL` + `/api/auth/oidc/callback` | Redirect URL registered at the provider |
| `OIDC_SCOPES` | `openid,email,profile` | Scopes to request |
| `OIDC_USERNAME_CLAIM`, `OIDC_GROUPS_CLAIM` | `email`, `groups` | Claims for the username and groups; dots walk nested claims |
| `OIDC_GROUPS_FILTER` | `""` | Regular expression; only matching groups are kept |
| `OIDC_USERNAME_PREFIX`, `OIDC_GROUPS_PREFIX` | `oidc:` | Prepended to SSO identities; must not be empty or start with `system:` |
| `OIDC_DISPLAY_NAME` | `SSO` | Label of the login button |

## Tests

```bash
go test ./...
```
