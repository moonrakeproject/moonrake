#!/usr/bin/env bash
# Deploy an in-cluster OCI registry (registry:2) in the kind cluster and push
# Moonrake's self-contained E2E fixture plugins (echo v1.0.0 / v2.0.0 / v2.1.0
# and broken v1.0.0).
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
REGISTRY_NAMESPACE="${E2E_REGISTRY_NAMESPACE:-moonrake-e2e}"
REGISTRY_LOCAL_PORT="${E2E_REGISTRY_LOCAL_PORT:-5000}"
ECHO_BACKEND_IMAGE="${ECHO_BACKEND_IMAGE:-moonrake-e2e-echo-backend:1.0.0}"
WORKLOAD_IMAGE="${E2E_WORKLOAD_IMAGE:-busybox:1.36}"
export KUBECONFIG="${KUBECONFIG_PATH}"

kind() {
  if type -P kind >/dev/null; then
    command kind "$@"
  else
    (cd "${ROOT}/runtimes/kubernetes" && go run "sigs.k8s.io/kind@${KIND_VERSION}" "$@")
  fi
}

deploy_registry() {
  kubectl apply -f - >/dev/null <<EOF
apiVersion: v1
kind: Namespace
metadata:
  name: ${REGISTRY_NAMESPACE}
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: registry
  namespace: ${REGISTRY_NAMESPACE}
  labels:
    app.kubernetes.io/name: registry
spec:
  replicas: 1
  selector:
    matchLabels:
      app.kubernetes.io/name: registry
  template:
    metadata:
      labels:
        app.kubernetes.io/name: registry
    spec:
      containers:
        - name: registry
          image: registry:2
          imagePullPolicy: IfNotPresent
          ports:
            - name: http
              containerPort: 5000
              protocol: TCP
          readinessProbe:
            httpGet:
              path: /v2/
              port: http
            initialDelaySeconds: 1
            periodSeconds: 2
          livenessProbe:
            httpGet:
              path: /v2/
              port: http
            initialDelaySeconds: 3
            periodSeconds: 5
          resources:
            requests:
              cpu: 25m
              memory: 32Mi
            limits:
              memory: 256Mi
---
apiVersion: v1
kind: Service
metadata:
  name: registry
  namespace: ${REGISTRY_NAMESPACE}
  labels:
    app.kubernetes.io/name: registry
spec:
  type: ClusterIP
  selector:
    app.kubernetes.io/name: registry
  ports:
    - name: http
      port: 5000
      targetPort: http
      protocol: TCP
EOF
  kubectl -n "${REGISTRY_NAMESPACE}" rollout status deployment/registry --timeout=120s
}

build_and_load_images() {
  if [ "${DOCKER_BUILD_GHA_CACHE:-0}" = 1 ]; then
    local cache_args=(--cache-from "type=gha,scope=echo-plugin")
    if [ "${DOCKER_BUILD_GHA_CACHE_WRITE:-0}" = 1 ]; then
      cache_args+=(--cache-to "type=gha,mode=max,scope=echo-plugin")
    fi
    docker buildx build --load "${cache_args[@]}" -t "${ECHO_BACKEND_IMAGE}" -f "${ROOT}/e2e/fixtures/echo-plugin/Dockerfile" "${ROOT}"
  else
    docker build -t "${ECHO_BACKEND_IMAGE}" -f "${ROOT}/e2e/fixtures/echo-plugin/Dockerfile" "${ROOT}"
  fi
  kind load docker-image "${ECHO_BACKEND_IMAGE}" --name "${CLUSTER}"

  if ! docker image inspect "${WORKLOAD_IMAGE}" >/dev/null 2>&1; then
    docker pull "${WORKLOAD_IMAGE}"
  fi
  if ! kind load docker-image "${WORKLOAD_IMAGE}" --name "${CLUSTER}" 2>/dev/null; then
    local full_ref="${WORKLOAD_IMAGE}"
    if [[ "${full_ref}" != */* ]]; then
      full_ref="docker.io/library/${full_ref}"
    fi
    docker exec "${CLUSTER}-control-plane" ctr --namespace=k8s.io images pull "${full_ref}" >/dev/null
  fi
}

ensure_cli_built() {
  if [ ! -f "${ROOT}/packages/plugin/dist/index.js" ] || [ ! -f "${ROOT}/packages/cli/dist/bin.js" ]; then
    pnpm --dir "${ROOT}" --filter @moonrake/plugin --filter @moonrake/cli build
  fi
  node "${ROOT}/e2e/fixtures/link-deps.mjs"
}

push_fixtures() {
  pf_pid=""
  cleanup() {
    if [ -n "${pf_pid:-}" ]; then
      kill "${pf_pid}" >/dev/null 2>&1 || true
      wait "${pf_pid}" >/dev/null 2>&1 || true
    fi
  }
  trap cleanup EXIT

  kubectl -n "${REGISTRY_NAMESPACE}" port-forward svc/registry "${REGISTRY_LOCAL_PORT}:5000" >/dev/null 2>&1 &
  pf_pid=$!

  local ready=false
  for _ in $(seq 1 60); do
    if curl -fsS "http://127.0.0.1:${REGISTRY_LOCAL_PORT}/v2/" >/dev/null 2>&1; then
      ready=true
      break
    fi
    sleep 0.5
  done
  if [ "${ready}" != true ]; then
    echo "Timed out waiting for local OCI registry port-forward on 127.0.0.1:${REGISTRY_LOCAL_PORT}" >&2
    exit 1
  fi

  node "${ROOT}/e2e/fixtures/build-variants.mjs" \
    --image "${ECHO_BACKEND_IMAGE}" \
    --push-registry "127.0.0.1:${REGISTRY_LOCAL_PORT}" \
    --insecure

  local cluster_registry="registry.${REGISTRY_NAMESPACE}.svc.cluster.local:5000"
  echo "E2E fixture plugins pushed to ${cluster_registry}:"
  echo "  - ${cluster_registry}/plugin-echo:1.0.0"
  echo "  - ${cluster_registry}/plugin-echo:2.0.0"
  echo "  - ${cluster_registry}/plugin-echo:2.1.0"
  echo "  - ${cluster_registry}/plugin-broken:1.0.0"
}

deploy_registry &
reg_pid=$!
build_and_load_images &
img_pid=$!
ensure_cli_built

fail=0
wait "${reg_pid}" || fail=1
wait "${img_pid}" || fail=1
if [ "${fail}" -ne 0 ]; then
  exit 1
fi
push_fixtures
