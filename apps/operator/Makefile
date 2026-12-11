ENVTEST_K8S_VERSION ?= 1.37.0
GOLANGCI_LINT_VERSION ?= v2.16.0

LOCALBIN ?= $(CURDIR)/bin
MODULE := $(shell go list -m)

.PHONY: all
all: manifests generate fmt vet lint test

.PHONY: manifests
manifests: ## Generate CRDs and RBAC from markers, and copy them into the chart.
	go tool controller-gen crd rbac:roleName=moonrake-operator paths="$(MODULE)/..." \
		output:crd:artifacts:config=config/crd/bases output:rbac:artifacts:config=config/rbac
	rm -f chart/crds/*.yaml
	cp config/crd/bases/*.yaml chart/crds/
	cp config/rbac/role.yaml chart/files/clusterrole.yaml
	rm -rf chart/files/policy && mkdir -p chart/files/policy
	cp config/policy/*.yaml chart/files/policy/
	$(MAKE) docs

.PHONY: docs
docs: ## Generate the API reference from the CRDs.
	go run ./hack/apidocs > docs/api.md

.PHONY: generate
generate: ## Generate DeepCopy methods.
	go tool controller-gen object paths="$(MODULE)/api/..."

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
test: manifests generate setup-envtest ## Run tests against a local API server.
	KUBEBUILDER_ASSETS="$(shell go tool setup-envtest use $(ENVTEST_K8S_VERSION) --bin-dir $(LOCALBIN) -p path)" go test ./...

.PHONY: setup-envtest
setup-envtest: ## Download the API server and etcd used by tests.
	go tool setup-envtest use $(ENVTEST_K8S_VERSION) --bin-dir $(LOCALBIN) -p path

.PHONY: build
build: manifests generate
	go build -o bin/operator ./cmd

.PHONY: run
run: manifests generate ## Run against the cluster in ~/.kube/config.
	go run ./cmd $(ARGS)

.PHONY: install
install: manifests ## Install CRDs into the current cluster.
	kubectl apply --server-side -f config/crd/bases

.PHONY: uninstall
uninstall:
	kubectl delete -f config/crd/bases

.PHONY: docker-build
docker-build: ## Build the operator image.
	docker build -t $(IMG) .

IMG ?= moonrake-operator:dev

.PHONY: chart-lint
chart-lint: manifests ## Lint and render the Helm chart.
	helm lint chart --set gateway.ref=gateway-system/public --set webhook.route.enabled=true
	helm template moonrake chart > /dev/null

.PHONY: e2e
e2e: manifests ## Install Moonrake on a kind cluster and deploy the samples.
	hack/e2e-kind.sh

$(LOCALBIN)/golangci-lint:
	GOBIN=$(LOCALBIN) go install github.com/golangci/golangci-lint/v2/cmd/golangci-lint@$(GOLANGCI_LINT_VERSION)
