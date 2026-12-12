---
title: Installation
description: Install Moonrake's Kubernetes runtime backend on a Kubernetes 1.30+ cluster with kubectl or Helm.
---

:::caution[Alpha]
Moonrake is in alpha. Every release is an `-alpha` pre-release, and resources, settings, and behaviour can change in breaking ways between releases. Do not run it in production yet.
:::

The current release ships with the Kubernetes runtime backend (Kubernetes 1.30+). You need a Kubernetes 1.30+ cluster and `kubectl`. Moonrake installs into the `moonrake` namespace: the operator, the web UI, admission policies, and the `moonrake.io/v1alpha1` CRDs.

## With kubectl

The quickest way to install with default settings:

```bash
kubectl apply -f https://moonrake.io/install.yaml
```

That installs the newest release. To pin a specific version, apply the `install.yaml` attached to a [GitHub release](https://github.com/moonrakeproject/moonrake/releases):

```bash
kubectl apply -f https://github.com/moonrakeproject/moonrake/releases/download/v<version>/install.yaml
```

## With Helm

Use Helm to configure the install, such as pointing Moonrake at your Gateway API Gateway and exposing the GitHub webhook receiver. Helm skips pre-releases unless specified explicitly, so pass the release version without the `v` prefix (the newest is `<version>`):

```bash
helm install moonrake oci://ghcr.io/moonrakeproject/charts/moonrake --version <version> \
  -n moonrake --create-namespace \
  --set gateway.ref=<gateway-namespace>/<gateway-name> \
  --set webhook.route.enabled=true \
  --set webhook.route.hostnames='{hooks.example.com}'
```

See [Helm Configuration](/docs/reference/helm-values/) for every available setting.

:::note[Upgrading CRDs]
Helm installs CRDs from `chart/crds` on first install only and never deletes them on uninstall, so removing Moonrake preserves your projects. Before running `helm upgrade`, apply updated CRDs first with `kubectl apply --server-side -f chart/crds`.
:::

## Open the UI

Port-forward the UI service to reach it locally:

```bash
kubectl -n moonrake port-forward svc/moonrake-ui 8080:8080
```

Open `http://localhost:8080` and sign in as `admin`. Moonrake generates a random password on first start and stores it in the `moonrake-ui-auth` Secret:

```bash
kubectl -n moonrake get secret moonrake-ui-auth -o jsonpath='{.data.password}' | base64 -d
```

To rotate the password, write a new password (at least 16 characters) into `moonrake-ui-auth` and restart the UI deployment:

```bash
kubectl -n moonrake rollout restart deploy/moonrake-ui
```

To expose the UI on a public domain, configure `ui.route.enabled=true`, `ui.route.hostnames`, and `ui.publicURL` (using `https://` enables `Secure` session cookies).

## Single sign-on & RBAC

Moonrake supports any OpenID Connect provider (Keycloak, Authentik, Zitadel, Okta, Microsoft Entra ID, Google, or GitHub via Dex) and uses native Kubernetes RBAC for permissions. See [Access & SSO](/docs/guides/access-and-sso/) for full setup instructions.

## Next steps

Follow the [Quickstart](/docs/getting-started/quickstart/) to deploy an app from GitHub Actions and promote a verified digest from staging to production.
