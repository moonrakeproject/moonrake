# Decisions log

Choices not spelled out in the Milestone 1 plan, and deliberate changes to the
CRD schema. Newest last.

Where Milestone 1 differs from the plan:

- **Schema additions**: `Instance.status.image` (12) and
  `status.lastResolvedRequest` (2); short names `comp` and `inst` (15).
- **Schema restrictions**: Project and Environment variables accept plain
  values only (3); names are DNS-1035 labels and Project names at most 61
  characters (4); `image` has no tag (5).
- **Domains** use Gateway API HTTPRoutes instead of Ingress, and the
  `--ingress-class` and `--cluster-issuer` flags became `--gateway` (17).
- **Secrets** referenced by Components live in the Project's namespace; shared
  registry Secrets live in the operator's namespace (1).
- **Namespaced model**: Environments and Components live in their Project's
  namespace with short names, instead of being cluster-scoped with
  `<project>-` prefixes and `spec.project` (4, 21).
- **Access** is Kubernetes RBAC with four Moonrake ClusterRoles (23).

## 1. Where the Secrets a Component uses live

A Component lives in its Project's namespace, and so do the Secrets it names:

- **Webhook secret**: `trigger.config.secretRef`, in the Project's namespace.
- **Pull secret**: `source.config.pullSecret` names a
  `kubernetes.io/dockerconfigjson` Secret. With `scope: Project` (the default)
  it is in the Project's namespace; with `scope: Cluster` it is a shared
  Secret in the operator's namespace, usable only by the Projects listed in
  its `moonrake.io/projects` annotation (unset or `*` means every Project). The
  operator uses it to resolve tags and copies it into each Environment's
  namespace so pods can pull. A Secret of the wrong type reports
  `PullSecretInvalid`; a shared Secret that does not allow the Project reports
  `PullSecretNotAllowed`.
- **`secretRef` in `env`**: resolved in the Environment's namespace, so each
  Environment can hold its own value under the same name.

Shared registries are for credentials an admin hands to many Projects. Editors
of a Project can read Secrets in its Environment namespaces, including the
copied pull secret, so prefer read-only pull tokens.

## 2. Webhook requests are stored as an annotation, not in memory

The receiver patches `moonrake.io/resolve-requested: <X-GitHub-Delivery>` onto
every tracking Instance of the matching Components. The controller
resolves the tag again only when the annotation differs from
`status.lastResolvedRequest`, then records it there.

This keeps Kubernetes the only datastore, survives operator restarts, dedupes
repeated deliveries across replicas, and lets ordinary resyncs tell "resolve
again" apart from "nothing changed".

## 3. Project and Environment variables are plain values only

The plan merges Project and Environment variables into one Secret per
Environment. A Secret can hold values but not references, so `valueFrom` is
rejected on `Project.spec.variables` and `Environment.spec.variables` at apply
time. They reuse the `EnvVar` type so the restriction can be lifted later
without a schema break. `valueFrom` is available on Component and Instance
`env`.

## 4. Names and namespaces

Project, Environment and Component names must match
`^[a-z]([-a-z0-9]*[a-z0-9])?$`, because they become namespace and core Service
names, which must start with a letter.

- A Project owns the namespace with its name. `default`, `kube`, `moonrake` and
  `kube-*` are rejected, since they are system namespaces. Project names are
  at most 61 characters.
- An Environment lives in its Project's namespace and owns the namespace
  `<project>-<environment>`. The project and environment names together must
  fit in 63 characters; a ValidatingAdmissionPolicy enforces it, since CRD
  validation cannot see the namespace.
- A Component lives in its Project's namespace and its instances are named
  after it, so names are short: `web`, not `shop-web`.

Two Projects can still want the same namespace: project `acme-prod` and
environment `prod` of project `acme` both map to `acme-prod`. Whichever comes
second is refused with `NamespaceConflict` and never adopts the namespace (21),
and the UI backend checks before creating either and answers 409.

## 5. Image is a repository without tag, including the registry host

`spec.source.config.image` must have at least one `/` and no tag or digest, for
example `ghcr.io/acme/api` or `docker.io/library/redis`. The tag lives in
`spec.source.config.tag`, which defaults to `latest`.

## 6. Defaults

`Component.spec.replicas` defaults to 1 and `trigger.config.events` to
`[registry_package]`. Instance overrides have no defaults, so an unset
field always means "use the Component's value".

## 7. `source.config` is one typed struct

`source.type` and `trigger.type` each have one value today. `config` is a
typed struct rather than a free-form object, so it is fully validated. New
types add optional fields to `config`, with CEL rules tying them to `type`.

## 8. Scaffold trimmed from Kubebuilder v4

The layout follows Kubebuilder v4 (`api/`, `cmd/`, `config/`, `PROJECT`), but
the kustomize overlays are left out because Phase 5 ships a Helm chart. Tests
use the standard `testing` package with envtest instead of Ginkgo.

All resources are in the `moonrake` category, so `kubectl get moonrake -A` lists them.
Renaming Moonrake's domain kinds to `Component` and `Instance` also avoids clashing
with Kubernetes core `Service`.

## 9. How the operator writes

- **Objects it creates** (Namespace, Secret, Deployment, Service, HTTPRoute,
  RoleBinding) are written with typed server-side apply or create/update,
  field manager `moonrake-operator`, and a controller owner reference where the
  owner is in the same namespace or both are cluster-scoped (21).
- **Status** is written with server-side apply on the status subresource,
  using an unstructured apply built from the typed status. Fields the operator
  stops setting are removed. Generated apply configurations are not used
  because controller-gen's `applyconfiguration` generator fails on Windows
  paths; this can be revisited.
- **Project, Environment and Component metadata** (finalizers, owner references
  to the Project) is changed with a merge patch with optimistic locking. Server-side apply is
  avoided here because applying to an object that was just deleted would try
  to create it.

## 10. Project and Environment namespaces

- A Project's namespace gets the `moonrake.io/project` label and a controller
  owner reference to the Project (both are cluster-scoped).
- An Environment's namespace gets the `moonrake.io/project` and
  `moonrake.io/environment` labels and the `moonrake.io/owner-uid` annotation with
  the Environment's UID (21).
- The `moonrake.io/namespace` finalizer deletes the namespace and is removed only
  once it is fully gone, so a recreated Project or Environment never adopts a
  terminating namespace.
- A namespace that exists without matching ownership is never modified or
  deleted; the Project or Environment reports `NamespaceConflict`.
- Deleting a Project deletes its namespace, which deletes its Environments and
  Components, and then any Environment namespace still labelled with the
  Project, before the Project goes away.

## 11. Secret cache

The operator caches only Secrets labelled
`app.kubernetes.io/managed-by: moonrake-operator`. User Secrets, such as the pull
and webhook secrets, are read directly from the API server when needed, so
the operator does not hold every Secret in the cluster in memory.

## 12. `status.image` on Instance (schema addition)

`status.image` holds the full reference the instance runs:
`image:tag@digest` for track releases and `image@digest` for pin releases. The
Deployment uses it as is. It lets the controller see that a Component's image or
tag changed, which `status.digest` alone cannot show.

A tracking instance resolves its tag again when `status.image` no longer
matches the Component's image and tag, when the instance's generation changed,
when `moonrake.io/resolve-requested` differs from `status.lastResolvedRequest`,
or when the last attempt failed. There is no polling.

## 13. When resolving or deploying fails

- **Tag cannot be resolved, nothing running yet**: phase `Failed`, reason
  `ResolveFailed`; retried every 30 seconds.
- **Tag cannot be resolved, an image is already running**: the last good image
  keeps running; phase stays `Running`, `Ready` is false with the resolve
  error; retried every 30 seconds.
- **Pull secret missing, of the wrong type, or not allowed for the Project**:
  phase `Pending`, reason `PullSecretNotFound`, `PullSecretInvalid` or
  `PullSecretNotAllowed`; retried every 30 seconds, since user Secrets are not
  watched.
- **componentRef output missing**: phase `Pending`, reason `DependencyNotReady`;
  nothing is deployed until it resolves. The `url` output is empty without
  domains, so a componentRef to it waits until the other instance has one.
- **Rollout exceeds its progress deadline**: phase `Failed`, reason
  `RolloutFailed`.

## 14. Deployment details

- Project and Environment variables reach pods through `envFrom` on the
  `moonrake-environment-variables` Secret. Component and instance `env` are set as
  `env`, which Kubernetes gives precedence, so the merge order is Project,
  Environment, Component, instance.
- The pod template carries `moonrake.io/variables-hash`, a hash of that Secret, so
  changing a Project or Environment variable rolls the pods.
- Resources are applied as both requests and limits. Instance overrides merge
  over Component defaults field by field.
- A health check sets an HTTP readiness probe (every 5s) and liveness probe
  (every 10s, 6 failures).
- The pull secret is copied into the Environment namespace as
  `<instance>-pull`, owned by the instance, so instances never share a copy.
- Outputs: `host` is `<name>.<namespace>.svc`, `internalUrl` is
  `http://<host>:<port>`, and `url` is the first domain, `https` when the
  Gateway listener serving it is HTTPS (see 17).

## 15. Component instances

The Component controller creates instances only in Environments whose phase is
`Active`, with `release: {type: track}` and no tag, so they follow the
Component's tag. Instances carry the `moonrake.io/project`, `moonrake.io/environment`
and `moonrake.io/component` labels; the Instance controller keeps them in
sync, including on instances created by hand. Deleting a Component deletes its
instances through the `moonrake.io/instances` finalizer (21). Existing instances
are never changed. A deleted instance is recreated, because every Environment
of the project gets one.

Component has the short name `comp` and Instance has the short name `inst` (`kubectl get inst -A`).

## 16. Webhook receiver

- Served by the operator binary on `--webhook-bind-address` (default `:9000`)
  at `/hooks/github`, on every replica, not only the leader. It only writes
  idempotent annotations, so replicas can share traffic.
- The repository in the unverified body only selects which Components' secrets
  to try; each Component's secret is read from its own Project's namespace, and
  only that Project's instances are requested (by labels, so two Projects
  with a Component of the same name never affect each other). A request is accepted if any matching Component's secret signed it,
  and only those Components deploy. Requests that no secret verifies, including
  ones for unknown repositories, get 401; matching Components get an
  `InvalidSignature` Warning Event (events.k8s.io).
- Deploy events: `registry_package` with action `published`, and
  `workflow_run` with action `completed` and conclusion `success`, each only
  if listed in the Component's `trigger.config.events`. Other verified events
  get 202 "ignored"; `ping` gets 200.
- The annotations are written before responding (well under a second). A
  write failure returns 500 so the delivery shows as failed on GitHub and can
  be redelivered. Instances already annotated with the delivery ID are
  skipped, which dedupes repeated deliveries without any stored state.
- GHCR can send several `registry_package` deliveries for one build (one per
  pushed tag or platform). Each resolves the tag again; the Deployment only
  changes when the digest does.

## 17. Domains use the Gateway API, not Ingress

Domains are served through a Gateway API `HTTPRoute` per Instance
instead of an Ingress, so Moonrake works with any conformant implementation
(Envoy Gateway, Cilium, Istio, NGINX Gateway Fabric, Traefik and others)
without implementation-specific annotations. This replaces the plan's
"Ingress when domains are set" and the `--ingress-class` and
`--cluster-issuer` flags.

- The cluster admin provides one Gateway; the operator is pointed at it with
  `--gateway namespace/name`, or `namespace/name/listener` to attach to a
  single listener. Its listeners must allow routes from Environment
  namespaces, for example `allowedRoutes.namespaces.from: Selector` with
  `app.kubernetes.io/managed-by: moonrake-operator`, a label every Environment
  namespace has.
- The HTTPRoute is named after the instance, owned by it, attaches to that
  Gateway, lists the instance's domains as hostnames, and sends all traffic to
  the internal Service. It is deleted when the domains are removed.
- TLS is the Gateway's job: certificates are configured on its listeners, for
  example with cert-manager's Gateway support. `status.url` uses `https` when
  an HTTPS listener matches the first domain, otherwise `http`.
- Without the Gateway API CRDs, or without `--gateway`, the app still runs and
  instances with domains report `Ready=False` with reason
  `GatewayNotConfigured`. A missing Gateway gives `GatewayNotFound`, and a
  route the Gateway's controller rejects (`Accepted=False`) gives
  `RouteNotAccepted` with its message. The phase stays `Running`, since the
  app works inside the cluster.
- The operator checks for the Gateway API CRDs at startup, so it must be
  restarted after they are installed.
- The webhook receiver will be exposed the same way, with an HTTPRoute in the
  Helm chart.

## 18. Packaging

- The Helm chart lives in `chart/`. `make manifests` copies the generated
  CRDs into `chart/crds` and the generated ClusterRole into
  `chart/files/clusterrole.yaml`, which the chart renders, so neither can drift
  from the code.
- CRDs are in `chart/crds`, so Helm installs them once and never deletes
  them; uninstalling the chart does not delete anyone's projects. Upgrades
  apply them with `kubectl apply --server-side` first.
- The operator runs as non-root on a distroless image with a read-only root
  filesystem. Shared registry Secrets live in the release namespace, which is
  passed as `--operator-namespace`.
- `make manifests` also copies the admission policies in `config/policy` into
  `chart/files/policy`, which the chart installs (22).
- `webhook.route.enabled` exposes `/hooks/github` through an HTTPRoute on
  `gateway.ref` (or explicit `parentRefs`); without it the receiver is only
  reachable inside the cluster.
- `LeaderElectionReleaseOnCancel` is on: the process exits right after the
  manager stops, so a replacement pod takes over at once instead of waiting
  for the lease to expire.
- `hack/e2e-kind.sh` (`make e2e`) creates or reuses a kind cluster, builds and
  loads the image, installs the Gateway API CRDs and a Gateway, installs the
  chart, deploys the podinfo sample, waits for every instance to be Running
  and checks the app's response. It installs no Gateway implementation, so
  routes are created but not served.

## 19. Documentation

- `docs/api.md` is generated from the CRDs by `hack/apidocs` (`make docs`, also
  run by `make manifests`), so field descriptions are the Go doc comments and
  validation is exactly what the API server enforces. A test fails when it is
  stale.
- The README is the quickstart, written as numbered steps from an empty
  cluster to a domain and a promotion, plus troubleshooting by condition
  reason.

## 20. Releases and CI

- A `v*` tag publishes the operator image as `ghcr.io/<repo>/operator`
  (`linux/amd64` and `linux/arm64`, tagged with the version, `sha-<commit>`
  and, for non-prereleases, `latest`) and the chart as
  `oci://ghcr.io/<repo>/charts/moonrake`, both versioned from the tag, alongside
  the existing backend image. The chart's `appVersion` is the image tag it
  installs.
- The Dockerfile cross-compiles in a build stage on the build platform, so
  multi-platform builds need no emulation.
- CI sets up Go so the operator's Nx `lint`, `build` and `test` targets run
  under `nx affected`, and an `operator-e2e` job runs `make chart-lint` and
  `make e2e` on kind for every pull request.

## 21. Ownership across namespaces

Kubernetes does not allow an owner reference from a namespaced object to a
cluster-scoped one, or across namespaces, so:

- **Environment to its namespace and variables Secret**: labels plus the
  `moonrake.io/owner-uid` annotation; the Secret dies with the namespace.
- **Component to its Instances**: labels plus the `moonrake.io/instances`
  finalizer, which deletes the instances before the Component goes.
- **Project to its namespace, Environments and Components**: owner references,
  which are allowed (cluster-scoped owner).

Lookups go through namespace labels, not names: an instance finds its
Environment and Component from its namespace's labels.

## 22. Admission policies

Rules CRD validation cannot express ship as ValidatingAdmissionPolicies
(Kubernetes 1.30+):

- Environments and Components may only be created in a Moonrake project namespace.
- `<project>-<environment>` must fit in 63 characters.
- Instances may only be created in a Moonrake environment namespace.
- Only the operator's ServiceAccount may set or change the `moonrake.io/project`
  and `moonrake.io/environment` labels or the owner UID annotation on namespaces,
  so nobody can make an arbitrary namespace look like a Moonrake one. This one is
  a chart template, since it names the ServiceAccount.

## 23. Access model

Kubernetes RBAC is the only authorization. The chart ships four
ClusterRoles, each including the one before:

- `moonrake-viewer`: read Moonrake resources, pods, logs and events.
- `moonrake-deployer`: plus deploy, promote and scale, through the virtual
  subresources `instances/deploy` and `instances/scale` (verb
  `update`). Kubernetes does not serve them, but RBAC can grant them, which
  separates deploying from editing.
- `moonrake-editor`: plus edit Environments, Components, instances, the Project and
  Secrets.
- `moonrake-admin`: plus create and delete Projects and manage RoleBindings.

A RoleBinding to one of them in a Project's namespace grants it for the whole
Project: the operator copies such bindings into every Environment namespace
(labelled `moonrake.io/propagated`, named `moonrake-project-<source>`), recreating
them when the role changes and deleting them with the source. It never
overwrites a binding it does not manage; it emits a `PropagationConflict`
event instead. A RoleBinding in an Environment's namespace grants the role
there only. Project-level actions (rename, delete) are checked in the
Project's namespace, which RBAC allows for cluster-scoped resources.

The operator holds `bind` on exactly these roles (and `moonrake-ui-namespace`), not
their permissions, so it can only hand out what they contain, and people
still pass Kubernetes' own escalation checks when they create the source
binding.

## 24. The UI backend's permissions

The UI backend authorizes every request for the logged-in identity with a
SubjectAccessReview, then acts with its own ServiceAccount. That account can:

- read and write Moonrake resources and read namespaces cluster-wide, and create
  SubjectAccessReviews;
- manage Secrets in the release namespace (its login and session Secrets and
  shared registries);
- in each Project and Environment namespace only, manage Secrets and read
  pods, logs and events, through the `moonrake-ui` RoleBinding to the
  `moonrake-ui-namespace` ClusterRole that the operator creates there
  (`--ui-service-account`).

It cannot read Secrets anywhere else or write RBAC.

## 25. Login

The UI backend logs people in with a built-in admin, whose password is
generated on first start into the Secret `<release>-ui-auth`, or with any
OpenID Connect provider (Authorization Code with PKCE). Sessions are AES-GCM
encrypted cookies (HttpOnly, SameSite=Lax, Secure over HTTPS), sealed with
keys in `<release>-ui-session`; changing the admin password ends admin
sessions. Cross-origin requests that change state are rejected. OIDC
usernames and groups are prefixed (`oidc:` by default; never `system:`), so
they cannot match Kubernetes' built-in identities. The admin is user
`moonrake:admin` in group `moonrake:admins`, bound to `moonrake-admin` by the chart.

## 26. User-attributed Kubernetes auth

This supersedes the write path in Decision 24. Backend writes and sensitive
reads (`secrets`, `pods`, `pods/log`, `events`, `rolebindings`) run as the
signed-in user instead of the UI backend ServiceAccount.

- **Impersonation (default):** Works on any cluster. The UI backend ServiceAccount
  drops all CRD and project/environment Secret write rights. It keeps read-only
  discovery (`projects`, `environments`, `plugins`, `namespaces`) filtered by
  SubjectAccessReview so users with project- or environment-scoped bindings can
  list what they can see, plus `impersonate` on `users` and `groups` only (never
  `serviceaccounts`, `uids`, or `userextras`). Code blocks any `system:` prefix.
  Helm exposes `ui.kubeAuth.impersonationEnabled` so clusters on token forwarding
  can omit `impersonate` completely.
- **Token forwarding (optional):** For clusters whose API server trusts the same
  OIDC provider (such as EKS or DigitalOcean). The backend forwards the user's
  OIDC ID token directly to Kubernetes and refreshes it from an encrypted
  `HttpOnly` cookie behind a per-session `singleflight` lock.
- **Safe mode switch:** Before switching to token forwarding, the backend verifies
  the admin's own OIDC token with Kubernetes `SelfSubjectReview` (confirming trust
  and matching username/group prefixes) and `SelfSubjectAccessReview` (confirming
  admin rights). Built-in admin writes stop while token forwarding is active.
- **Background work:** Chart deploys, namespace creation, and plugin RBAC setup
  have no user present and continue running as the operator's ServiceAccount.

## 27. Admin access UI and platform settings

Kubernetes `RoleBinding` and `ClusterRoleBinding` objects stay the single source
of truth. Changes made through the UI, `kubectl`, or GitOps appear identically.

- Every read and write on role bindings and `ConfigMap/moonrake-settings` runs as
  the signed-in admin user. Kubernetes checks the admin's own rights and records
  their name in its audit log, while the UI backend keeps zero RBAC write rights.
- Single-action grants use namespaced `Role` objects labelled for action grants.
  `AccessReconciler` propagates project-scoped single-action bindings into
  environment namespaces alongside the four built-in roles.

## 28. Plugin isolation and namespaces

Kubernetes namespaces cannot be nested, so plugins get one dedicated top-level
namespace tier:

- `Plugin` is a cluster-scoped CRD with `spec.scope` (`Cluster` or `Projects`).
  One canonical install per plugin name avoids version collisions and maps to one
  runtime namespace.
- Each installed plugin runs in `moonrake-plugin-<name>`, owned by the `Plugin`
  CR and protected by `ValidatingAdmissionPolicy`. `Project` CEL validation
  reserves `moonrake-plugin-*`.
- Each plugin namespace gets its own `ServiceAccount` (`plugin-<name>`) and a
  default `NetworkPolicy`: ingress only from the UI backend on the ConnectRPC
  port; egress only to DNS, the Kubernetes API, and in-scope environment
  namespaces.

## 29. Zero-`escalate` operator RBAC bounds

The operator provisions plugin RBAC without holding the `escalate` verb:

- **Plugin action roles:** The four built-in ClusterRoles (`viewer`, `deployer`,
  `editor`, `admin`) become Kubernetes Aggregated ClusterRoles. Each plugin action
  maps to virtual subresource `instances/plugin.<plugin>.<action>` with
  verb `execute` (disjoint from `update` used by `deploy` and `scale`). The
  operator holds `instances/*` (`execute`) and creates per-plugin
  aggregated ClusterRoles automatically removed on uninstall.
- **Plugin backend K8s access:** Most plugins need zero K8s RBAC because the
  platform attaches resolved node variables to every ConnectRPC call. When a
  plugin declares K8s access, the installer approves exact rules in
  `Plugin.spec.approvedPermissions` (upgrades requesting more permissions halt in
  `PendingApproval` while the prior version keeps running). The operator creates
  namespaced `Role` and `RoleBinding` objects inside in-scope environment
  namespaces only, bounded by an explicit allowlist of workload resources (no
  Secrets by default, no `escalate`, extensible via an admin-installed aggregated
  ClusterRole for third-party CRDs).
- **Admission guards:** `ValidatingAdmissionPolicy` rules enforce that operator-
  created plugin ClusterRoles contain only virtual `execute` action rules and
  plugin Roles/RoleBindings target only environment namespaces with no wildcards
  or control-plane API groups.

## 30. OCI 1.1 plugin packaging and API versioning

Plugins ship as pinned OCI 1.1 artifacts (manifest config, optional ESM UI
bundle with single `uiEntry` module, optional `gojq` migrations archive, and one
Helm chart per component type). Plugin backends are NOT packaged as Helm charts
(there is no `MediaTypeBackendChart` layer); instead, `manifest.backend`
declares `{ image, port, healthPath }` and the operator reconciles a fixed
hardened `Deployment` and `Service` directly.

- The operator rejects `:latest`, resolves tags to immutable digests, and caches
  unpacked layers on local disk by digest (including `migrations/` from
  `application/vnd.moonrake.plugin.migrations.v1+tar+gzip`). `Plugin` CRs hold
  only references, `approvedPermissions`, and compact status metadata (`uiEntry`,
  component types, panels, actions) so etcd objects stay small.
- `moonrake build` reads `@moonrake/plugin`'s version and stamps `pluginApiVersion`
  into the manifest automatically. The operator checks compatibility before
  install and marks incompatible plugins `Incompatible`.

## 31. ConnectRPC plugin protocol, direct hardened backend deployment, and fault isolation

Plugin backends are optional; when `manifest.backend` is set, the operator
reconciles a fixed hardened `Deployment` and `ClusterIP` `Service` directly in
`moonrake-plugin-<name>` (no plugin-supplied backend Helm charts; Helm is
strictly for component workload charts). Each backend runs as non-root with a
`RuntimeDefault` seccomp profile, `readOnlyRootFilesystem: true`,
`allowPrivilegeEscalation: false`, all Linux capabilities dropped, an `emptyDir`
`/tmp` mount, its dedicated `plugin-<name>` ServiceAccount, optional synced pull
secret, `PORT`/`HOST`/`MOONRAKE_PLUGIN_TOKEN` env vars, HTTP readiness/liveness
probes, and bounded default resource requests/limits. It serves a single
versioned ConnectRPC service (`moonrake.plugin.v1.PluginService`: `Health`,
unary `InvokeAction`, and server-streaming `StreamAction`).

- Plugin authors write TypeScript with Standard Schema (`StandardJSONSchemaV1`,
  such as Zod v4, Valibot, or ArkType) in `@moonrake/plugin` and need zero
  `.proto` files; Go authors can implement the generated Go interface.
- The platform backend checks action RBAC first, attaches `ActionContext` (merged
  settings and resolved variables, including sensitive outputs), sends an
  operator-generated `X-Moonrake-Plugin-Token`, and writes an `slog` audit entry
  for every call and denial.
- Short connect/call timeouts and a per-plugin circuit breaker return `503`
  without impacting the core. Running workloads and core `Settings`, `Logs`, and
  `Events` tabs keep working when a plugin backend is down.

## 32. Core vs. plugin boundary, Helm runner, and variable references

The core runs arbitrary workloads only. Everything else—including the built-in
`app` node and its `Overview` and `Deployments` tabs—ships as a standalone plugin
(`moonrake` / `ghcr.io/moonrakeproject/plugins`, pre-installed by default). Core owns `Settings`, `Logs`,
and `Events` tabs on every node so they work even if a plugin fails.

- `Component` and `Instance` evolve in-place in `v1alpha1` to generic
  `plugin`, `componentType`, `schemaVersion`, and `settings` fields. A plugin can
  define zero, one, or multiple component types.
- The operator embeds `helm.sh/helm/v3` to deploy each component type's Helm chart
  into `<project>-<environment>`, stamping discovery labels via a post-renderer
  and passing core image digest resolution, pull secrets, GitHub webhook triggers,
  and Gateway `HTTPRoute` config as standard values.
- Non-sensitive outputs live in `Instance.status.componentOutputs`. Sensitive
  outputs live in `<instance>-outputs` Secret (`status.componentOutputs` records
  `sensitive: true` only). Canvas edges derive from both `env[].valueFrom.componentRef`
  and `${{ component.OUTPUT }}` settings fields, resolving sensitive refs via
  `secretKeyRef`.

## 33. Schema-driven settings and deterministic `gojq` migrations

Each component type declares its settings once with any `StandardJSONSchemaV1`
validator (Zod v4, Valibot, ArkType, etc.), compiled to JSON Schema 2020-12
with UI and scope metadata used uniformly by the UI form, backend API, CLI,
and operator.

- `moonrake migrate` maintains a Drizzle-style `migrations/meta/_journal.json`
  and per-version schema snapshots (`meta/<componentType>_v<N>.snapshot.json`),
  diffs current schemas against the latest snapshot, prompts interactively on
  ambiguous changes (such as rename vs. replace), and generates pure `.jq`
  migration scripts under `migrations/<componentType>/`.
- `moonrake build` stays non-interactive for CI, fails if any schema changed
  without a matching migration, and packs `migrations/` into the OCI artifact's
  `application/vnd.moonrake.plugin.migrations.v1+tar+gzip` layer.
- On plugin upgrade, the operator reads `meta/_journal.json` from the cached
  artifact and executes the contiguous chain of `.jq` scripts locally in pure Go
  using `gojq` under a bounded execution timeout (pure JSON-to-JSON transforms
  with zero network, filesystem, or shell access — working even for plugins with
  no backend). It validates the migrated output against the target JSON Schema
  2020-12 (or the merged Component + Instance settings for partial Instance
  overrides), records versioned backup snapshot annotations
  (`moonrake.io/settings-backup-v<N>`), and patches optimistically.

## 34. Shared UI kit, single-entry ESM panel host, and hide preferences

Web primitives move from `apps/web/src/components/ui/` into publishable
`@moonrake/ui`, expanded with tables, schema forms, code editors, charts, log
viewers, file browsers, and tree views.

- Each plugin with a UI exports a single ESM bundle entry (`uiEntry`, typically
  `entry.js`) containing its panel definitions, where each panel may declare a
  client-side `visible()` predicate rather than a manifest-level
  `requiredAction` field (backend action RBAC remains enforced on every
  ConnectRPC call).
- The web app exposes `react`, `@moonrake/ui`, and `@moonrake/plugin` via an ESM
  Import Map and loads the plugin's `uiEntry` module from the backend's
  immutable digest cache inside an `ErrorBoundary` and `Suspense`.
- Users can hide panels and component types they do not need. These display
  preferences live per-user in browser `localStorage`, separate from RBAC.

## 35. Unified CLI and local dev loop

One TypeScript / Node 24+ CLI (`@moonrake/cli`, binary `moonrake`) serves users
and plugin authors so `npm run dev`, `build`, and `migrate` integrate directly
with Vite HMR and Zod schemas.

- `moonrake login` uses OAuth 2.0 PKCE localhost loopback (with a `--no-browser`
  fallback) issuing stateless AES-GCM Bearer tokens accepted alongside cookies by
  the backend with identical RBAC and audit logs.
- `moonrake dev` runs local Vite HMR and backend watch over a session-scoped
  WebSocket reverse tunnel (`/api/dev/plugins/tunnel`) and auto-port-forwards
  target cluster services so local backends reach cluster workloads without
  affecting other users.

## 36. Safe plugin removal

Removing a plugin first builds a `Project -> Environment -> Component` dependency
tree across all component types contributed by that plugin.

- Both the backend API and the operator's `Plugin` removal finalizer block
  deletion while dependents exist unless explicitly forced (`?force=true` or
  `force-remove: "true"` annotation).
- Force removal deletes the `Plugin` CR, `moonrake-plugin-<name>` namespace, and
  plugin RBAC only. Existing user workloads, PVCs, and Secrets stay running so
  data is never deleted silently.

## 37. Single-writer native workloads, `Task` CRD, and Kubernetes-free plugin capabilities

This supersedes the Helm runner and raw Kubernetes plugin RBAC in Decisions 28–32.
The Moonrake operator is the single writer of Kubernetes resources for all user
workloads, and plugins never hold Kubernetes credentials or talk to the Kubernetes
API server directly.

- **Declarative native `workload` reconciliation:** Component types declare a
  `workload` specification (`stateless` `Deployment` or `stateful` `StatefulSet`,
  templated `image`/`replicas`/`command`/`args`/`env`/`ports`/`files`/`volumes`/
  `resources`/`probes`/`route`, `gojq` `when` guards, immutable operator-generated
  `<instance>-secrets`, and operator-owned template `outputs` with automatic
  sensitivity tainting) directly inside `manifest.json`. The operator renders and
  reconciles native Kubernetes objects directly via `internal/workload/`, removing
  `helm.sh/helm/v3` and `MediaTypeComponentChart` layers completely.
- **Runtime status & revision history:** `Instance.status.runtime` mirrors live
  replicas, image, revision, and Pod summaries from the reconciled `Deployment`
  or `StatefulSet` and its Pods. `Instance.status.revisions` retains up to the
  last 10 `(revision, image, settings, createdAt)` snapshots (using un-interpolated
  CRD settings so secrets never enter status).
- **`Task` CRD for one-shot jobs:** Plugins needing batch operations (such as
  database backups/restores) declare the `jobs:run` capability and request tasks
  through the platform API, which creates namespaced `Task` CRs in the target
  Environment namespace. `TaskReconciler` reconciles each `Task` into a hardened
  `batch/v1` `Job` (`backoffLimit: 1`, `ttlSecondsAfterFinished: 86400`,
  `restartPolicy: Never`, `automountServiceAccountToken: false`) whose `secretEnv`
  may mount keys strictly from `<component>-secrets` — never arbitrary Secrets.
- **Capabilities replacing raw K8s RBAC:** `Plugin.spec.approvedCapabilities` and
  `Plugin.status.declaredCapabilities` replace `approvedPermissions` /
  `declaredPermissions` with three platform capabilities (`component:read`,
  `component:write`, `jobs:run`). The operator creates zero Environment Kubernetes
  `Role`/`RoleBinding` objects for plugins, sets
  `automountServiceAccountToken: false` unconditionally on every plugin backend
  `Deployment`, blocks all Kubernetes API egress (`443`/`6443`) in plugin
  `NetworkPolicy`, and opens egress only to DNS, in-scope Environment namespaces
  (for database/broker traffic), and the Moonrake UI backend (`8080`) when at
  least one capability is approved.

## 38. Hybrid provisioning: portable core resources and runtime-specific bundles

Moonrake keeps `packages/core` and `apps/server` strictly backend-agnostic while
supporting both portable core resources and Kubernetes-native ecosystems (CRDs,
operators, and Helm charts) through an ordered `provisions: [...]` list on each
component type:

- **Core semantic resources (`resource`):** Three portable resource kinds live
  in `packages/core/oci` and `packages/core/workload`: `database` (`engine:
  postgres`), `kv` (RESP-compatible key-value/cache/queue store), and
  `object-storage` (S3-compatible object storage). Each runtime implements them
  using its own provider templates (on Kubernetes: StatefulSet or CloudNativePG
  `Cluster` for `database`, Valkey StatefulSet for `kv`, SeaweedFS StatefulSet
  for `object-storage`) and projects canonical `.resource.*` facts into
  component outputs. Built-in `database`, `kv`, and `object-storage` (renamed
  from `postgres`, `valkey`, and `seaweedfs`) use these core resources.
- **Opaque runtime-specific provisions (`runtime` + `config` + OCI bundle):**
  Component types may declare runtime-specific options (e.g., `runtime:
  "kubernetes"`) whose `config` is stored as opaque JSON in `packages/core` and
  whose templates or vendored Helm charts are packed into a
  `application/vnd.moonrake.plugin.runtime.v1+tar+gzip` OCI layer annotated with
  `org.moonrake.runtime: <runtime>`. Remote OCI and classic-repo Helm charts
  are vendored offline at `moonrake build` time with pinned semver versions and
  zero runtime network fetches.
- **Single guarded Kubernetes applier (`internal/k8sbackend`):** Raw YAML
  manifests, operator CRDs, offline Helm charts (`lookup` disabled, `crds/`
  rejected), and Kubernetes core-resource templates all execute through one
  fail-closed applier: namespace jail, cluster-scope rejection, hard-denied
  RBAC/ServiceAccount/Namespace/Moonrake CRDs, default allowlist plus
  declared-and-approved CRD gating (`Plugin.spec.approvedRuntimePermissions`),
  reserved `<instance>-*` Secret protection, PodSpec security hardening,
  Server-Side Apply with `<instance>-inventory` pruning, and two-phase output
  extraction (`fromSecret` / `fromObject`) with sensitivity taint propagation.
- **Multi-provider selection & immutability:** A component type may declare
  multiple ordered providers (including multiple options on the same runtime).
  `PluginReconciler` evaluates each option against cluster `RESTMapper` CRDs and
  approved runtime permissions and publishes availability plus hints on
  `Plugin.status.componentTypes[].providers`. Users select an available provider
  via `Component.spec.provider` / `Instance.spec.provider`; once provisioned,
  `Instance.status.provider` is pinned and immutable.
- **`Task` secretEnv from component outputs:** `TaskReconciler` accepts
  `"outputs:<KEY>"` in `secretEnv`, mounting strictly from the task's own
  `<component>-outputs` Secret so one-shot jobs (such as `pg_dump`) work
  identically across StatefulSet and operator-backed providers.


