# Moonrake operator

Kubernetes operator for Moonrake. Describe a project with four resources in
`moonrake.io/v1alpha1` and get running, reachable apps. GitHub Actions builds the
image; a GitHub webhook tells Moonrake to deploy it.

| Kind | Lives in | What it is |
|------|----------|------------|
| `Project` | the cluster | Groups Environments and Components; variables for all of them. Gets the namespace `acme` |
| `Environment` | `acme` | A copy of the project, such as `staging`; gets the namespace `acme-staging` |
| `Component` | `acme` | A workload, defined once per project: its plugin/type or image source, port and defaults |
| `Instance` | `acme-staging` | A Component in one Environment: the image it runs, replicas, env and domains |

A Component gets one Instance in every Environment of its project. An
instance either **tracks** a tag, and redeploys when GitHub says a new image is
ready, or is **pinned** to one exact digest. Promoting staging to production
means pinning production to the digest staging runs.

Everything Moonrake creates is plain Kubernetes (namespaces, Deployments, Services,
Gateway API HTTPRoutes), so you can inspect it with `kubectl` and keep it if
Moonrake is removed.

- [Quickstart: deploy an app from GitHub](#quickstart-deploy-an-app-from-github)
- [Try it locally on kind](#try-it-locally-on-kind)
- [Access](#access)
- [Troubleshooting](#troubleshooting)
- [Configuration](#configuration)
- [API reference](operator/docs/api.md) and [design decisions](operator/docs/decisions.md)
- [Development](#development)

## Quickstart: deploy an app from GitHub

About 15 minutes. You need:

- A Kubernetes 1.30+ cluster that GitHub can reach, with `kubectl` and `helm`.
- A [Gateway API](https://gateway-api.sigs.k8s.io/implementations/)
  implementation (Envoy Gateway, Cilium, Istio, NGINX Gateway Fabric, Traefik,
  ...) and a Gateway with a public address. Moonrake works with any of them.
- DNS names pointing at the Gateway: one for your app (`api.example.com`
  below) and one for webhooks (`hooks.example.com`).
- A GitHub repo whose app has a `Dockerfile`, listens on a port and answers
  `GET` on a health path.

### 1. Prepare the Gateway

Moonrake attaches routes to one Gateway you own. Its listeners must accept routes
from Moonrake's namespaces. Every namespace Moonrake creates is labelled
`app.kubernetes.io/managed-by: moonrake-operator`; the webhook route lives in
`moonrake`.

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: Gateway
metadata:
  name: public
  namespace: gateway-system
spec:
  gatewayClassName: <your implementation's class>
  listeners:
    - name: http
      protocol: HTTP
      port: 80
      allowedRoutes:
        namespaces:
          from: All   # or a Selector on the label above plus moonrake
```

TLS is configured on the Gateway, for example an HTTPS listener with
cert-manager. Moonrake reports `https://` URLs for domains an HTTPS listener serves.

### 2. Install Moonrake

Each release publishes the chart and the operator image to GHCR. Pick a
version from the repo's releases:

```bash
helm install moonrake oci://ghcr.io/moonrakeproject/charts/moonrake --version <version> \
  --namespace moonrake --create-namespace \
  --set gateway.ref=gateway-system/public \
  --set webhook.route.enabled=true \
  --set webhook.route.hostnames='{hooks.example.com}'
```

To install from source instead, build and push your own image:

```bash
git clone https://github.com/moonrakeproject/moonrake && cd moonrake/runtimes/kubernetes
make docker-build IMG=ghcr.io/<you>/moonrake-operator:dev
docker push ghcr.io/<you>/moonrake-operator:dev
helm install moonrake ./chart --namespace moonrake --create-namespace \
  --set image.repository=ghcr.io/<you>/moonrake-operator --set image.tag=dev \
  --set gateway.ref=gateway-system/public \
  --set webhook.route.enabled=true \
  --set webhook.route.hostnames='{hooks.example.com}'
```

If that image is private, add a pull secret with `--set imagePullSecrets[0].name=...`.

### 3. Build with GitHub Actions

Copy [operator/docs/examples/github-actions-build.yml](operator/docs/examples/github-actions-build.yml)
to `.github/workflows/build.yml` in your app's repo and push. It pushes
`ghcr.io/<owner>/<repo>:main` on every push to `main`.

### 4. Create the project

```bash
kubectl apply -f - <<'EOF'
apiVersion: moonrake.io/v1alpha1
kind: Project
metadata:
  name: acme
EOF
kubectl wait --for=jsonpath='{.status.phase}'=Active project/acme
```

Moonrake creates the namespace `acme`, where the project's Environments, Components
and Secrets live.

If the package is private (the default for private repos), give the project a
token that can read it, a
[personal access token](https://github.com/settings/tokens) with
`read:packages`:

```bash
kubectl -n acme create secret docker-registry ghcr-pull \
  --docker-server=ghcr.io --docker-username=<github user> --docker-password=<token>
```

Then create the webhook secret:

```bash
WEBHOOK_SECRET=$(openssl rand -hex 32)
kubectl -n acme create secret generic github-webhook \
  --from-literal=secret="$WEBHOOK_SECRET"
echo "$WEBHOOK_SECRET"   # you need it in step 6
```

### 5. Describe the app

Save as `acme.yaml`, replacing the repo, image, port and health path, and
apply it with `kubectl apply -f acme.yaml`:

```yaml
apiVersion: moonrake.io/v1alpha1
kind: Environment
metadata:
  name: staging             # gets the namespace acme-staging
  namespace: acme
---
apiVersion: moonrake.io/v1alpha1
kind: Environment
metadata:
  name: production
  namespace: acme
---
apiVersion: moonrake.io/v1alpha1
kind: Component
metadata:
  name: api
  namespace: acme
spec:
  source:
    type: github
    config:
      repo: acme/api                    # owner/name on GitHub
      image: ghcr.io/acme/api           # what the workflow pushes, no tag
      tag: main                         # the tag instances track
      pullSecret: { name: ghcr-pull }   # omit for public images
    trigger:
      type: githubWebhook
      config:
        events: [registry_package]
        secretRef: { name: github-webhook, key: secret }
  port: 8080
  healthCheck:
    path: /healthz
```

Moonrake creates the namespaces `acme-staging` and `acme-production` and an `api`
Instance in each, both tracking `main`. Watch them come up:

```bash
kubectl get inst -A -w
```

They reach `Running` once the image from step 3 exists. If an instance shows
`Failed` or `Pending`, see [Troubleshooting](#troubleshooting).

### 6. Connect GitHub

In the app's repo, open **Settings → Webhooks → Add webhook**:

- **Payload URL**: `https://hooks.example.com/hooks/github`
- **Content type**: `application/json`
- **Secret**: the webhook secret from step 4
- **Events**: *Let me select individual events* → **Registry packages**

GitHub sends a ping first; it should get a green check. `registry_package`
fires when the workflow publishes the image. If you push to another registry,
pick **Workflow runs** instead and set `events: [workflow_run]` on the Component;
Moonrake then redeploys after every successful workflow run.

### 7. Ship a change

Push a commit to `main`. When the Actions build finishes, GitHub calls Moonrake,
which resolves `main` to its new digest and rolls it out to every tracking
instance:

```bash
kubectl -n acme-staging get inst api -w -o wide   # watch DIGEST change
```

### 8. Add a domain

Domains belong to one Environment. Add one to production:

```bash
kubectl -n acme-production patch inst api --type=merge \
  -p '{"spec":{"domains":["api.example.com"]}}'
kubectl -n acme-production get inst api   # URL column shows the address
```

### 9. Promote

Pin production to the exact image staging runs. Production then ignores new
images until the next promotion:

```bash
DIGEST=$(kubectl -n acme-staging get inst api -o jsonpath='{.status.digest}')
kubectl -n acme-production patch inst api --type=merge \
  -p "{\"spec\":{\"release\":{\"type\":\"pin\",\"config\":{\"digest\":\"$DIGEST\"}}}}"
```

To make production track `main` again:

```bash
kubectl -n acme-production patch inst api --type=merge \
  -p '{"spec":{"release":{"type":"track","config":null}}}'
```

## Access

Who can do what is plain Kubernetes RBAC, for `kubectl` and the web UI alike.
Moonrake ships four ClusterRoles, each including the one before:

| Role | Can |
|---|---|
| `moonrake-viewer` | See Projects, Environments, Components and instances, logs and events |
| `moonrake-deployer` | Also deploy, promote and scale |
| `moonrake-editor` | Also change Environments, Components, instances, variables and Secrets |
| `moonrake-admin` | Also create and delete Projects and grant access |

Bind one in a project's namespace for the whole project; the operator copies
the binding into every environment namespace:

```bash
kubectl -n acme create rolebinding alice --clusterrole=moonrake-editor --user=oidc:alice@example.com
```

Or in one environment's namespace for that environment only, for example edit
staging but only view production:

```bash
kubectl -n acme-staging create rolebinding devs --clusterrole=moonrake-editor --group=oidc:developers
kubectl -n acme-production create rolebinding devs --clusterrole=moonrake-viewer --group=oidc:developers
```

Web UI users log in with the built-in admin (user `moonrake:admin`, group
`moonrake:admins`, bound to `moonrake-admin` by the chart) or with single sign-on,
where usernames and groups get the `oidc:` prefix. The roles also aggregate
into Kubernetes' built-in `view`, `edit` and `admin`.

## Try it locally on kind

One command creates a kind cluster, builds the operator image, installs it with
Helm and deploys [operator/config/samples/podinfo](operator/config/samples/podinfo), two podinfo
Components in staging and production:

```bash
make e2e        # or operator/hack/e2e-kind.sh; CLEANUP=1 deletes the cluster after
```

It installs the Gateway API CRDs and a Gateway but no Gateway implementation,
so routes are created but not served.

## Troubleshooting

Start with the instance's conditions and events:

```bash
kubectl -n <environment> describe inst <component>
kubectl -n moonrake logs deploy/moonrake
```

The `Ready` condition's reason says what is wrong:

| Reason | Meaning | Fix |
|---|---|---|
| `ResolveFailed` | The tag could not be resolved; the message has the registry error | Check `image` and `tag`, that the image was pushed, and the pull secret. A running instance keeps its last image. Retried every 30s |
| `PullSecretNotFound` | The pull secret does not exist: in the project's namespace, or in `moonrake` for `scope: Cluster` | Create it there (step 4) |
| `PullSecretInvalid` | The pull secret is not a `kubernetes.io/dockerconfigjson` Secret | Recreate it with `kubectl create secret docker-registry` |
| `PullSecretNotAllowed` | A shared pull secret's `moonrake.io/projects` annotation does not list the project | Add the project to the annotation, or use a project secret |
| `DependencyNotReady` | A `componentRef` points at a Component with no instance or output yet in this Environment | Create that Component; `url` outputs also need domains |
| `RolloutFailed` | The Deployment missed its progress deadline | `kubectl -n <environment> describe deploy <component>`; often a failing health check or crash |
| `GatewayNotConfigured` | The instance has domains but the Gateway API CRDs or `gateway.ref` are missing | Install a Gateway API implementation, set `gateway.ref`, restart the operator |
| `GatewayNotFound` | `gateway.ref` names a Gateway that does not exist | Create it or fix `gateway.ref` |
| `RouteNotAccepted` | The Gateway rejected the HTTPRoute; the message says why | Usually the listener's `allowedRoutes` excludes the namespace |
| `ComponentNotFound`, `EnvironmentNotFound` | The instance points at a missing Component, or sits in a namespace that is not an Environment's | Fix the instance or create what is missing |
| `NamespaceConflict` | On Projects and Environments: the namespace Moonrake would create (`<project>` or `<project>-<environment>`) already exists and is not theirs | Rename the Project or Environment; Moonrake never takes over a namespace |
| `ProjectNotFound` | On Environments and Components: the Project is missing | Create the Project |

Webhook problems show up on the GitHub side (**Settings → Webhooks → Recent
deliveries**) and as `InvalidSignature` events on the Component when the secret
does not match. Failed deliveries can be redelivered from there; Moonrake does not
poll registries.

## Configuration

Chart values ([chart/values.yaml](chart/values.yaml) has all of them):

| Value | Default | What it does |
|---|---|---|
| `gateway.ref` | `""` | Gateway that domains attach to, `namespace/name` or `namespace/name/listener` |
| `webhook.enabled` | `true` | Serve the GitHub webhook receiver at `/hooks/github` |
| `webhook.route.enabled` | `false` | Expose the receiver through an HTTPRoute |
| `webhook.route.hostnames` | `[]` | Hostnames for that route |
| `webhook.route.parentRefs` | `[]` | Gateway for that route; defaults to `gateway.ref` |
| `image.repository`, `image.tag` | `ghcr.io/moonrakeproject/moonrake/operator`, chart version | Operator image |
| `ui.enabled` | `true` | Deploy the web UI (`svc/moonrake-ui`, port 8080) |
| `ui.image.repository`, `ui.image.tag` | `ghcr.io/moonrakeproject/moonrake/server`, chart version | UI image |
| `ui.publicURL` | `""` | Where users reach the UI; required with `ui.route.enabled`; `https` makes cookies Secure |
| `ui.auth.admin.enabled`, `ui.auth.admin.username` | `true`, `admin` | The built-in admin; its password is generated into the Secret `moonrake-ui-auth` |
| `ui.auth.sessionTTL` | `12h` | How long a login lasts |
| `ui.oidc.*` | disabled | Single sign-on: `issuerURL`, `clientID`, `clientSecretRef`, claims and prefixes |
| `ui.route.enabled`, `ui.route.hostnames`, `ui.route.parentRefs` | `false`, `[]`, `[]` (gateway.ref) | Expose the UI through an HTTPRoute |
| `access.bindAdminGroup` | `true` | Bind group `moonrake:admins` (the built-in admin) to `moonrake-admin` |
| `access.clusterBindings` | `[]` | More cluster-wide role bindings for users or groups |
| `replicaCount`, `leaderElection` | `1`, `true` | Replicas; only the leader reconciles, all serve webhooks |
| `logLevel` | `info` | `debug`, `info` or `error` |

Pull and webhook Secrets referenced by Components live in the project's namespace;
shared registry Secrets (`pullSecret.scope: Cluster`) live in the release
namespace. Admission policies keep Environments and Components in project
namespaces and stop anyone but the operator from labelling a namespace as a
Moonrake one, so the chart needs Kubernetes 1.30 or newer.

Helm installs the CRDs from `chart/crds` on first install only and never
deletes them, so uninstalling keeps your projects. Before `helm upgrade`, run
`kubectl apply --server-side -f chart/crds`.

The operator binary's flags, for running it outside the chart:
`--gateway`, `--operator-namespace`, `--ui-service-account`, `--webhook-bind-address` (`:9000`),
`--metrics-bind-address` (`:8080`), `--health-probe-bind-address` (`:8081`),
`--leader-elect`.

## Development

Requires Go and `make`; `make e2e` also needs Docker and Helm.

```bash
make            # manifests generate fmt vet lint test
make test       # all tests, against a local API server (envtest)
make docs       # regenerate docs/api.md from the CRDs
make e2e        # install on kind and deploy the samples
make install    # apply the CRDs to the current cluster
make run ARGS=--gateway=gateway-system/public   # run against the current cluster
```

- `../../state/crd/api/v1alpha1`: the types. Each file in `testdata/invalid` starts with
  `# error: <message>` and must be rejected with that message;
  `TestEveryRuleCovered` fails if a CEL rule has no test.
- `operator/internal/controller`: the controllers (project, environment, component,
  instance, plugin and access), tested against envtest with an
  in-memory registry. envtest has no garbage collector or namespace controller,
  so cascading deletes are checked through owner references and on kind.
- `operator/internal/webhook`: the GitHub webhook receiver.
- `chart/`: the Helm chart. `make manifests` copies the generated CRDs and
  ClusterRole into it and regenerates `operator/docs/api.md`.
- `operator/docs/decisions.md`: every choice the Milestone 1 plan left open, and every
  schema change.
