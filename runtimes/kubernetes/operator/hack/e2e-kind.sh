#!/usr/bin/env bash
# Installs Moonrake on a kind cluster with Helm and deploys the podinfo sample.
#
#   hack/e2e-kind.sh            create or reuse the cluster, install, check
#   CLEANUP=1 hack/e2e-kind.sh  also delete the cluster at the end
#
# Needs docker, kubectl, helm and Go. The cluster and install come from
# hack/cluster.sh at the repo root, in a separate cluster from the dev one.
set -euo pipefail
cd "$(dirname "$0")/../.."

export CLUSTER=${CLUSTER:-moonrake-e2e}
export OPERATOR_IMAGE="${IMAGE_REPO:-moonrake-operator}:${IMAGE_TAG:-e2e}"
export KUBECONFIG_PATH="$PWD/bin/kind-$CLUSTER.kubeconfig"
export KUBECONFIG="$KUBECONFIG_PATH"

step() {
	printf '\n==> %s\n' "$*"
}

step "Cluster $CLUSTER and Moonrake"
bash ../../hack/cluster.sh deploy -- \
	--set gateway.ref=gateway-system/public \
	--set webhook.route.enabled=true \
	--set webhook.route.hostnames='{hooks.moonrake.test}' \
	--set plugins.builtin.enabled=false

step "Gateway"
kubectl create namespace gateway-system --dry-run=client -o yaml | kubectl apply -f - >/dev/null
# No Gateway implementation is installed, so routes are created but not
# served. Install one (Envoy Gateway, Cilium, ...) to reach apps by domain.
kubectl apply -f - >/dev/null <<'EOF'
apiVersion: gateway.networking.k8s.io/v1
kind: Gateway
metadata:
  name: public
  namespace: gateway-system
spec:
  gatewayClassName: example
  listeners:
    - name: http
      protocol: HTTP
      port: 80
      allowedRoutes:
        namespaces:
          from: All
EOF

step "Samples"
kubectl apply -f operator/config/samples/podinfo/project.yaml
kubectl wait --for=jsonpath='{.status.phase}'=Active project/demo --timeout=120s
kubectl apply -f operator/config/samples/podinfo/app.yaml
for i in $(seq 1 60); do
	[ "$(kubectl get inst -A --no-headers 2>/dev/null | wc -l)" -ge 4 ] && break
	sleep 2
done
for ns in demo-staging demo-production; do
	kubectl -n "$ns" wait --for=jsonpath='{.status.phase}'=Running inst --all --timeout=300s
done
kubectl get moonrake,inst -A

step "Check"
kubectl -n demo-staging port-forward svc/web 19898:9898 >/dev/null 2>&1 &
pf=$!
trap 'kill $pf 2>/dev/null || true' EXIT
for i in $(seq 1 20); do
	body=$(curl -fsS localhost:19898/ 2>/dev/null) && break
	sleep 1
done
echo "$body" | grep -q '"message": "hello from moonrake"' || { echo "unexpected response: $body"; exit 1; }
curl -fsS localhost:19898/env | grep -q 'PODINFO_BACKEND_URL=http://api.demo-staging.svc:9898' ||
	{ echo "componentRef not resolved"; exit 1; }
kubectl -n moonrake get httproute moonrake-webhook >/dev/null
echo "web responds with the project variable and the api componentRef"

if [ "${CLEANUP:-0}" = 1 ]; then
	step "Cleanup"
	bash ../../hack/cluster.sh down
else
	printf '\nDone. Use the cluster with:\n  export KUBECONFIG=%s\n' "$KUBECONFIG"
fi
