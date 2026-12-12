---
title: Domains & Gateway API
description: Expose Moonrake components, webhooks, and the web UI on the Kubernetes runtime backend using standard Gateway API HTTPRoutes.
---

On the Kubernetes runtime backend, Moonrake serves domains through standard Kubernetes **Gateway API `HTTPRoute`** resources rather than vendor-specific Ingress annotations. Any conformant implementation works: Envoy Gateway, Cilium, Istio, NGINX Gateway Fabric, Traefik, and others.

## Pointing Moonrake at a Gateway

Pass your Gateway to the Helm chart using `gateway.ref` in `namespace/name` (or `namespace/name/listener` to target a single listener):

```bash
helm upgrade --install moonrake oci://ghcr.io/moonrakeproject/charts/moonrake --version <version> \
  -n moonrake --create-namespace \
  --set gateway.ref=gateway-system/public
```

Your Gateway listeners must allow routes from Environment namespaces. Every namespace Moonrake creates carries the label `app.kubernetes.io/managed-by: moonrake-operator`:

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: Gateway
metadata:
  name: public
  namespace: gateway-system
spec:
  gatewayClassName: envoy
  listeners:
    - name: https
      protocol: HTTPS
      port: 443
      tls:
        mode: Terminate
        certificateRefs:
          - name: wildcard-example-com
      allowedRoutes:
        namespaces:
          from: Selector
          selector:
            matchLabels:
              app.kubernetes.io/managed-by: moonrake-operator
```

:::note[Webhook & UI routes]
If you also expose the GitHub webhook receiver (`webhook.route.enabled=true`) or web UI (`ui.route.enabled=true`) on the same Gateway, make sure the listener also allows routes from the `moonrake` namespace (or set `from: All`).
:::

## Attaching domains to an Instance

Add up to 10 hostnames under `spec.domains`:

```yaml
apiVersion: moonrake.io/v1alpha1
kind: Instance
metadata:
  name: api
  namespace: acme-production
spec:
  component: api
  domains:
    - api.example.com
  release:
    type: track
```

Moonrake creates an `HTTPRoute` named `api` in `acme-production`, attaches it to your Gateway, and routes traffic to the internal ClusterIP Service. Removing `spec.domains` deletes the `HTTPRoute`.

## TLS and `status.url`

TLS termination and certificate management (for example with cert-manager's Gateway API integration) stay on your Gateway listeners. When an HTTPS listener matches an instance's first domain, Moonrake reports an `https://` URL in `status.url` and `status.outputs.url`; otherwise it reports `http://`.

## Running without Gateway API

Gateway API is optional. Without Gateway API CRDs or `gateway.ref`, internal deployments and ClusterIP Services continue running normally. Instances that set `spec.domains` remain in `Running` phase while reporting `Ready=False` with reason `GatewayNotConfigured`. If you install the Gateway API CRDs later, restart the Moonrake operator so it detects them at startup.
