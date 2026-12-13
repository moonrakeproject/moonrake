#!/usr/bin/env bash
# Local kind cluster for Moonrake development, e2e tests and CI.
#
#   hack/cluster.sh up                  cluster + Gateway API CRDs, no install
#   hack/cluster.sh deploy [--ui] [--dex] [--plugins] [-- <helm args>]
#                                       build images, install the chart; --ui
#                                       adds the web UI, --dex an OIDC provider,
#                                       --plugins starts a local OCI registry
#                                       and pushes E2E fixture plugins
#   hack/cluster.sh ensure              up, then deploy only if Moonrake is missing
#   hack/cluster.sh password            print the UI admin password
#   hack/cluster.sh down                delete the cluster and its kubeconfig
#   hack/cluster.sh reset               down, then deploy
set -euo pipefail

HACK="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "${HACK}/.." && pwd)"
if command -v cygpath >/dev/null 2>&1; then
  HACK="$(cygpath -m "${HACK}")"
  ROOT="$(cygpath -m "${ROOT}")"
fi
source "${HACK}/kind.env"

CLUSTER="${CLUSTER:-moonrake}"
KUBECONFIG_PATH="${KUBECONFIG_PATH:-${ROOT}/.kube/config}"
OPERATOR_IMAGE="${OPERATOR_IMAGE:-moonrake-operator:dev}"
UI_IMAGE="${UI_IMAGE:-moonrake-ui:dev}"
# Only for the test OIDC provider in hack/dex, never a real one.
DEX_CLIENT_SECRET="moonrake-local-dex-secret"
export KUBECONFIG="${KUBECONFIG_PATH}"

kind() {
  if type -P kind >/dev/null; then
    command kind "$@"
  else
    (cd "${ROOT}/runtimes/kubernetes" && go run "sigs.k8s.io/kind@${KIND_VERSION}" "$@")
  fi
}

build_image() {
  local scope="$1" tag="$2"
  shift 2
  if [ "${DOCKER_BUILD_GHA_CACHE:-0}" = 1 ]; then
    local cache_args=(--cache-from "type=gha,scope=${scope}")
    if [ "${DOCKER_BUILD_GHA_CACHE_WRITE:-0}" = 1 ]; then
      cache_args+=(--cache-to "type=gha,mode=max,scope=${scope}")
    fi
    docker buildx build --load "${cache_args[@]}" -t "${tag}" "$@"
  else
    docker build -t "${tag}" "$@"
  fi
}

load_image() {
  local scope="$1" tag="$2"
  shift 2
  build_image "${scope}" "${tag}" "$@"
  kind load docker-image "${tag}" --name "${CLUSTER}"
}

up() {
  if ! kind get clusters 2>/dev/null | grep -qx "${CLUSTER}"; then
    kind create cluster --name "${CLUSTER}" --image "${KIND_NODE_IMAGE}" --wait 120s
  elif ! docker inspect -f '{{.State.Running}}' "${CLUSTER}-control-plane" 2>/dev/null | grep -q true; then
    docker start "${CLUSTER}-control-plane" >/dev/null
  fi

  mkdir -p "$(dirname "${KUBECONFIG_PATH}")"
  kind get kubeconfig --name "${CLUSTER}" > "${KUBECONFIG_PATH}"
  chmod 600 "${KUBECONFIG_PATH}"
  kubectl wait --for=condition=Ready node --all --timeout=120s >/dev/null

  local gateway_dir
  gateway_dir="$(cd "${ROOT}/runtimes/kubernetes" && go mod download sigs.k8s.io/gateway-api && go list -m -f '{{.Dir}}' sigs.k8s.io/gateway-api)"
  kubectl apply --server-side -f "${gateway_dir}/config/crd/standard" >/dev/null

  echo "kind cluster '${CLUSTER}' is up. KUBECONFIG=${KUBECONFIG_PATH}"
}

# The CRD scope of Environments and Services changed from Cluster to
# Namespaced; an existing CRD cannot change scope, so old clusters must be
# recreated.
check_crd_scope() {
  local scope
  scope="$(kubectl get crd environments.moonrake.io -o jsonpath='{.spec.scope}' 2>/dev/null || true)"
  if [ "${scope}" = Cluster ]; then
    echo "This cluster has the old cluster-scoped Moonrake CRDs. Recreate it with: pnpm cluster:reset" >&2
    exit 1
  fi
}

dex() {
  kubectl apply -f "${HACK}/dex/dex.yaml" >/dev/null
  kubectl -n dex create secret generic dex-client --from-literal=client-secret="${DEX_CLIENT_SECRET}" \
    --dry-run=client -o yaml | kubectl apply -f - >/dev/null
  kubectl -n moonrake create secret generic moonrake-oidc --from-literal=client-secret="${DEX_CLIENT_SECRET}" \
    --dry-run=client -o yaml | kubectl apply -f - >/dev/null
  kubectl -n dex rollout status deployment/dex --timeout=120s
}

deploy() {
  local ui=false use_dex=false use_plugins=false
  while [ $# -gt 0 ]; do
    case "$1" in
      --ui) ui=true; shift ;;
      --dex) use_dex=true; shift ;;
      --plugins) use_plugins=true; shift ;;
      --) shift; break ;;
      *) echo "unknown deploy flag: $1" >&2; exit 2 ;;
    esac
  done

  # Start cluster creation and image builds in parallel; wait on each PID
  # explicitly so any failure stops the deploy.
  local up_pid op_pid ui_pid=""
  up &
  up_pid=$!
  build_image operator "${OPERATOR_IMAGE}" -f "${ROOT}/runtimes/kubernetes/Dockerfile" "${ROOT}" &
  op_pid=$!
  if [ "${ui}" = true ]; then
    build_image server "${UI_IMAGE}" -f "${ROOT}/apps/server/Dockerfile" "${ROOT}" &
    ui_pid=$!
  fi

  local fail=0
  wait "${up_pid}" || fail=1
  wait "${op_pid}" || fail=1
  if [ -n "${ui_pid}" ]; then
    wait "${ui_pid}" || fail=1
  fi
  if [ "${fail}" -ne 0 ]; then
    return 1
  fi

  check_crd_scope
  kind load docker-image "${OPERATOR_IMAGE}" --name "${CLUSTER}"
  local ui_args=(--set ui.enabled=false)
  if [ "${ui}" = true ]; then
    kind load docker-image "${UI_IMAGE}" --name "${CLUSTER}"
    ui_args=(
      --set ui.enabled=true
      --set ui.image.repository="${UI_IMAGE%:*}"
      --set ui.image.tag="${UI_IMAGE##*:}"
      --set ui.image.pullPolicy=Never
    )
  fi

  local oidc_args=()
  if [ "${use_dex}" = true ]; then
    kubectl create namespace moonrake --dry-run=client -o yaml | kubectl apply -f - >/dev/null
    dex
    oidc_args=(
      --set ui.oidc.enabled=true
      --set ui.oidc.issuerURL=http://dex.dex.svc.cluster.local:5556/dex
      --set ui.oidc.clientID=moonrake
      --set ui.oidc.clientSecretRef.name=moonrake-oidc
      --set "ui.oidc.redirectURL=http://localhost:${MOONRAKE_FORWARD_PORT:-18080}/api/auth/oidc/callback"
      --set "ui.oidc.scopes={openid,email,profile,groups}"
      --set ui.oidc.displayName=Dex
    )
  fi

  local plugin_args=()
  if [ "${use_plugins}" = true ]; then
    plugin_args=(
      --set plugins.ociInsecure=true
      --set plugins.builtin.enabled=false
    )
  fi

  local existed=false
  if helm status moonrake --namespace moonrake >/dev/null 2>&1; then
    existed=true
  fi

  # Helm installs CRDs only on first install; apply them so reruns upgrade them.
  kubectl apply --server-side -f "${ROOT}/runtimes/kubernetes/chart/crds" >/dev/null
  helm upgrade --install moonrake "${ROOT}/runtimes/kubernetes/chart" \
    --namespace moonrake --create-namespace \
    --set image.repository="${OPERATOR_IMAGE%:*}" \
    --set image.tag="${OPERATOR_IMAGE##*:}" \
    --set image.pullPolicy=Never \
    "${ui_args[@]}" "${oidc_args[@]}" "${plugin_args[@]}" "$@" \
    --wait --timeout 3m
  if [ "${existed}" = true ]; then
    kubectl -n moonrake rollout restart deployment -l app.kubernetes.io/instance=moonrake >/dev/null
    kubectl -n moonrake rollout status deployment/moonrake --timeout=120s
    if [ "${ui}" = true ]; then
      kubectl -n moonrake rollout status deployment/moonrake-ui --timeout=120s
    fi
  fi
  if [ "${ui}" = true ]; then
    echo "UI: kubectl -n moonrake port-forward svc/moonrake-ui 8080:8080, then http://localhost:8080"
    echo "Log in as admin with the password from: pnpm cluster:password"
  fi
  if [ "${use_plugins}" = true ]; then
    bash "${HACK}/push-e2e-plugins.sh"
    echo "Plugins: export E2E_PLUGIN_REGISTRY=registry.${E2E_REGISTRY_NAMESPACE:-moonrake-e2e}.svc.cluster.local:5000"
  fi
}

ensure() {
  up
  if helm status moonrake --namespace moonrake >/dev/null 2>&1; then
    echo "Moonrake is already installed; run 'pnpm cluster:deploy' to rebuild it."
  else
    deploy
  fi
}

password() {
  kubectl -n moonrake get secret moonrake-ui-auth -o jsonpath='{.data.password}' | base64 -d
  echo
}

down() {
  kind delete cluster --name "${CLUSTER}"
  rm -f "${KUBECONFIG_PATH}"
}

cmd="${1:-}"
[ $# -gt 0 ] && shift
case "${cmd}" in
  up | deploy | ensure | password | down) "${cmd}" "$@" ;;
  reset) down && deploy "$@" ;;
  *) sed -n '2,11p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//' >&2; exit 2 ;;
esac
