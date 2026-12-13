ENVTEST_K8S_VERSION ?= 1.37.0
GOLANGCI_LINT_VERSION ?= v2.16.0

LOCALBIN ?= $(CURDIR)/bin
STATE_CRD_DIR ?= ../../state/crd

.PHONY: all
all: manifests generate fmt vet lint test

.PHONY: manifests
manifests: ## Generate CRDs and RBAC from markers, and copy them into the chart.
	go tool controller-gen crd paths="$(STATE_CRD_DIR)/api/v1alpha1/..." \
		output:crd:artifacts:config=$(STATE_CRD_DIR)/crds
	go tool controller-gen rbac:roleName=moonrake-operator paths="./operator/..." \
		output:rbac:artifacts:config=operator/config/rbac
	rm -f chart/crds/*.yaml
	cp $(STATE_CRD_DIR)/crds/*.yaml chart/crds/
	cp operator/config/rbac/role.yaml chart/files/clusterrole.yaml
	rm -rf chart/files/policy && mkdir -p chart/files/policy
	cp operator/config/policy/*.yaml chart/files/policy/
	$(MAKE) docs

.PHONY: docs
docs: ## Generate the API reference from the CRDs.
	go run ./operator/hack/apidocs $(STATE_CRD_DIR)/crds > operator/docs/api.md

.PHONY: generate
generate: ## Generate DeepCopy methods.
	go tool controller-gen object paths="$(STATE_CRD_DIR)/api/v1alpha1/..."

.PHONY: fmt
fmt:
	go fmt ./...

.PHONY: vet
vet:
	go vet ./...

.PHONY: lint
lint: $(LOCALBIN)/golangci-lint
	$(LOCALBIN)/golangci-lint run

.PHONY: test
test: manifests generate test-only ## Run tests against a local API server.

.PHONY: test-only
test-only: setup-envtest ## Run tests against a local API server without regenerating manifests.
	KUBEBUILDER_ASSETS="$(shell go tool setup-envtest use $(ENVTEST_K8S_VERSION) --bin-dir $(LOCALBIN) -p path)" go test ./...

.PHONY: setup-envtest
setup-envtest: ## Download the API server and etcd used by tests.
	go tool setup-envtest use $(ENVTEST_K8S_VERSION) --bin-dir $(LOCALBIN) -p path

.PHONY: build
build: manifests generate
	go build -o bin/operator ./operator/cmd

.PHONY: run
run: manifests generate ## Run against the cluster in ~/.kube/config.
	go run ./operator/cmd $(ARGS)

.PHONY: install
install: manifests ## Install CRDs into the current cluster.
	kubectl apply --server-side -f $(STATE_CRD_DIR)/crds

.PHONY: uninstall
uninstall:
	kubectl delete -f $(STATE_CRD_DIR)/crds

.PHONY: docker-build
docker-build: ## Build the operator image.
	docker build -t $(IMG) -f Dockerfile ../..

IMG ?= moonrake-operator:dev

.PHONY: chart-lint
chart-lint: manifests ## Lint and render the Helm chart.
	helm lint chart --set gateway.ref=gateway-system/public --set webhook.route.enabled=true
	helm template moonrake chart > /dev/null

.PHONY: e2e
e2e: manifests ## Install Moonrake on a kind cluster and deploy the samples.
	bash operator/hack/e2e-kind.sh

$(LOCALBIN)/golangci-lint:
	GOBIN=$(LOCALBIN) go install github.com/golangci/golangci-lint/v2/cmd/golangci-lint@$(GOLANGCI_LINT_VERSION)
