---
title: Quickstart
description: Deploy an app from GitHub Actions, expose a domain with Gateway API, and promote digests from staging to production.
---

This walkthrough uses Moonrake's Kubernetes runtime backend and takes about 15 minutes from a clean cluster to a live domain and digest-pinned promotion.

## Prerequisites

- A Kubernetes 1.30+ cluster reachable from GitHub, with `kubectl` and `helm`.
- Any [Gateway API](https://gateway-api.sigs.k8s.io/implementations/) implementation (Envoy Gateway, Cilium, Istio, NGINX Gateway Fabric, Traefik) with a public `Gateway`.
- Two DNS records pointing at your Gateway: one for your app (`api.example.com`) and one for webhooks (`hooks.example.com`).
- A GitHub repository with a `Dockerfile` that listens on a port and serves an HTTP health check path.

## 1. Prepare the Gateway

Moonrake attaches `HTTPRoute` manifests to one Gateway you own. Its listeners must accept routes from Moonrake's namespaces. Every namespace Moonrake creates carries the label `app.kubernetes.io/managed-by: moonrake-operator`; the webhook route lives in `moonrake`.

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: Gateway
metadata:
  name: public
  namespace: gateway-system
spec:
  gatewayClassName: <your-gateway-class>
  listeners:
    - name: http
      protocol: HTTP
      port: 80
      allowedRoutes:
        namespaces:
          from: All # or Selector matching app.kubernetes.io/managed-by=moonrake-operator plus moonrake
```

Configure TLS on the Gateway listener (for example with cert-manager). Moonrake automatically reports `https://` URLs when a domain matches an HTTPS listener.

## 2. Install Moonrake

```bash
helm install moonrake oci://ghcr.io/moonrakeproject/charts/moonrake --version <version> \
  --namespace moonrake --create-namespace \
  --set gateway.ref=gateway-system/public \
  --set webhook.route.enabled=true \
  --set webhook.route.hostnames='{hooks.example.com}'
```

## 3. Build and push with GitHub Actions

Add `.github/workflows/build.yml` to your application repository so pushes to `main` publish `ghcr.io/<owner>/<repo>:main`:

```yaml
name: Build
on:
  push:
    branches: [main]

permissions:
  contents: read
  packages: write

jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: docker/login-action@v3
        with:
          registry: ghcr.io
          username: ${{ github.actor }}
          password: ${{ secrets.GITHUB_TOKEN }}
      - uses: docker/build-push-action@v6
        with:
          push: true
          tags: ghcr.io/${{ github.repository }}:main
```

## 4. Create the Project and Secrets

```bash
kubectl apply -f - <<'EOF'
apiVersion: moonrake.io/v1alpha1
kind: Project
metadata:
  name: acme
EOF

kubectl wait --for=jsonpath='{.status.phase}'=Active project/acme
```

Moonrake creates the `acme` namespace for the project's Environments, Components, and Secrets. If your container image is private, create a pull Secret with `read:packages`:

```bash
kubectl -n acme create secret docker-registry ghcr-pull \
  --docker-server=ghcr.io \
  --docker-username=<github-user> \
  --docker-password=<token>
```

Create a webhook signing Secret (save the printed value for step 6):

```bash
WEBHOOK_SECRET=$(openssl rand -hex 32)
kubectl -n acme create secret generic github-webhook \
  --from-literal=secret="$WEBHOOK_SECRET"
echo "$WEBHOOK_SECRET"
```

## 5. Define Environments and Component

Save as `acme.yaml` and run `kubectl apply -f acme.yaml`:

```yaml
apiVersion: moonrake.io/v1alpha1
kind: Environment
metadata:
  name: staging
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
      repo: acme/api
      image: ghcr.io/acme/api
      tag: main
      pullSecret:
        name: ghcr-pull # omit for public images
    trigger:
      type: githubWebhook
      config:
        events: [registry_package]
        secretRef:
          name: github-webhook
          key: secret
  port: 8080
  healthCheck:
    path: /healthz
```

Moonrake creates the `acme-staging` and `acme-production` namespaces and an `api` `Instance` in each, tracking `main`. Watch them come up:

```bash
kubectl get inst -A -w
```

## 6. Connect the GitHub Webhook

In your app repository, open **Settings → Webhooks → Add webhook**:

- **Payload URL:** `https://hooks.example.com/hooks/github`
- **Content type:** `application/json`
- **Secret:** the `WEBHOOK_SECRET` from step 4
- **Events:** *Let me select individual events* → **Registry packages** (or **Workflow runs** with `events: [workflow_run]` if pushing outside GHCR)

## 7. Ship a change

Push a commit to `main`. Once GitHub Actions pushes the new image, GitHub calls `/hooks/github` and Moonrake resolves `main` to the new `sha256` digest and rolls out every tracking instance:

```bash
kubectl -n acme-staging get inst api -w -o wide
```

## 8. Attach a domain

Domains belong to a specific `Instance`:

```bash
kubectl -n acme-production patch inst api --type=merge \
  -p '{"spec":{"domains":["api.example.com"]}}'

kubectl -n acme-production get inst api
```

## 9. Promote from staging to production

Pin production to the exact verified `sha256` digest running in staging. Production stops following new webhook pushes until you promote again:

```bash
DIGEST=$(kubectl -n acme-staging get inst api -o jsonpath='{.status.digest}')
kubectl -n acme-production patch inst api --type=merge \
  -p "{\"spec\":{\"release\":{\"type\":\"pin\",\"config\":{\"digest\":\"$DIGEST\"}}}}"
```

To resume tracking `main` in production:

```bash
kubectl -n acme-production patch inst api --type=merge \
  -p '{"spec":{"release":{"type\":\"track\",\"config":null}}}'
```
