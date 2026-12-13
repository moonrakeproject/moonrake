package controller

import (
	"context"
	"fmt"
	"strings"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/meta"
	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	ctrl "sigs.k8s.io/controller-runtime"
	"sigs.k8s.io/controller-runtime/pkg/cache"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/manager"
	gatewayv1 "sigs.k8s.io/gateway-api/apis/v1"

	"github.com/moonrakeproject/moonrake/packages/core/oci"
	settingsschema "github.com/moonrakeproject/moonrake/packages/core/schema"
	"github.com/moonrakeproject/moonrake/runtimes/kubernetes/operator/internal/k8sbackend"
	"github.com/moonrakeproject/moonrake/runtimes/kubernetes/operator/internal/secrets"
	v1alpha1 "github.com/moonrakeproject/moonrake/state/crd/api/v1alpha1"
)

// DefaultPluginCacheDir is the default local directory for unpacked OCI plugin
// artifacts keyed by digest.
const DefaultPluginCacheDir = "/tmp/moonrake-plugins"

// CacheOptions limits the Secret cache to Secrets the operator owns. User
// Secrets are read directly when needed.
func CacheOptions() cache.Options {
	return cache.Options{ByObject: map[client.Object]cache.ByObject{
		&corev1.Secret{}: {Label: labels.SelectorFromSet(labels.Set{
			v1alpha1.LabelManagedBy: v1alpha1.ManagedByValue,
		})},
	}}
}

// Options configure the reconcilers.
type Options struct {
	// OperatorNamespace holds shared registry Secrets, which Components use
	// with pullSecret scope Cluster.
	OperatorNamespace string
	// UIServiceAccount is the UI backend's ServiceAccount. When set, the
	// operator grants it least-privilege read access to plugin token Secrets and
	// component outputs Secrets. Defaults to <OperatorNamespace>/moonrake-ui.
	UIServiceAccount types.NamespacedName
	// Gateway is the Gateway API Gateway that instance domains attach to.
	Gateway Gateway
	// PluginCacheDir is the local directory where unpacked OCI plugin artifacts
	// are cached by digest. Defaults to DefaultPluginCacheDir.
	PluginCacheDir string
	// PluginOCIInsecure allows plain-HTTP OCI plugin registries (opt-in for
	// local development and E2E testing only; default false enforces HTTPS).
	PluginOCIInsecure bool
	// PluginPuller optionally overrides the default OCI puller (used in tests).
	PluginPuller PluginPuller
	// DependentsChecker optionally overrides the default plugin dependents checker.
	DependentsChecker DependentsChecker
	// CoreProviders selects which Kubernetes provider template backs each
	// portable core semantic resource (database, kv, object-storage).
	CoreProviders k8sbackend.CoreProviderOptions
}

// Gateway identifies a Gateway, and optionally one of its listeners.
type Gateway struct {
	Namespace string
	Name      string
	// Listener is the listener (sectionName) routes attach to; empty
	// attaches to every listener that accepts them.
	Listener string
}

// ParseGateway parses "namespace/name" or "namespace/name/listener".
func ParseGateway(s string) (Gateway, error) {
	if s == "" {
		return Gateway{}, nil
	}
	parts := strings.Split(s, "/")
	if len(parts) < 2 || len(parts) > 3 || parts[0] == "" || parts[1] == "" {
		return Gateway{}, fmt.Errorf("gateway %q must be namespace/name or namespace/name/listener", s)
	}
	g := Gateway{Namespace: parts[0], Name: parts[1]}
	if len(parts) == 3 {
		g.Listener = parts[2]
	}
	return g, nil
}

func (g Gateway) String() string {
	return g.Namespace + "/" + g.Name
}

// Setup registers every reconciler with mgr.
func Setup(mgr ctrl.Manager, opts Options, resolver DigestResolver) error {
	puller := opts.PluginPuller
	if puller == nil {
		cacheDir := opts.PluginCacheDir
		if cacheDir == "" {
			cacheDir = DefaultPluginCacheDir
		}
		p := oci.NewPuller(cacheDir)
		p.Insecure = opts.PluginOCIInsecure
		puller = p
	}
	validator := settingsschema.NewValidator()

	if err := (&ProjectReconciler{Client: mgr.GetClient()}).SetupWithManager(mgr); err != nil {
		return fmt.Errorf("project controller: %w", err)
	}
	if err := (&EnvironmentReconciler{
		Client:            mgr.GetClient(),
		OperatorNamespace: opts.OperatorNamespace,
	}).SetupWithManager(mgr); err != nil {
		return fmt.Errorf("environment controller: %w", err)
	}

	keyMgr := &secrets.KeyManager{
		Client:            mgr.GetClient(),
		APIReader:         mgr.GetAPIReader(),
		OperatorNamespace: opts.OperatorNamespace,
	}
	if opts.OperatorNamespace != "" {
		if err := mgr.Add(manager.RunnableFunc(func(ctx context.Context) error {
			if _, err := keyMgr.Ensure(ctx); err != nil {
				// In envtest, the operator namespace may be created after Start;
				// SecretVaultReconciler will lazily bootstrap on first reconcile.
				ctrl.LoggerFrom(ctx).Info("deferred sealing keypair bootstrap", "error", err.Error())
			}
			return nil
		})); err != nil {
			return fmt.Errorf("sealing key bootstrap runnable: %w", err)
		}
	}
	if err := (&SecretVaultReconciler{
		Client:     mgr.GetClient(),
		KeyManager: keyMgr,
		Recorder:   mgr.GetEventRecorder("moonrake-operator"),
	}).SetupWithManager(mgr); err != nil {
		return fmt.Errorf("secret vault controller: %w", err)
	}
	if err := (&SecretStoreReconciler{
		Client:            mgr.GetClient(),
		APIReader:         mgr.GetAPIReader(),
		OperatorNamespace: opts.OperatorNamespace,
	}).SetupWithManager(mgr); err != nil {
		return fmt.Errorf("secret store controller: %w", err)
	}
	if err := (&ComponentReconciler{
		Client:            mgr.GetClient(),
		APIReader:         mgr.GetAPIReader(),
		Puller:            puller,
		Validator:         validator,
		OperatorNamespace: opts.OperatorNamespace,
	}).SetupWithManager(mgr); err != nil {
		return fmt.Errorf("component controller: %w", err)
	}
	access := &AccessReconciler{
		Client:           mgr.GetClient(),
		Recorder:         mgr.GetEventRecorder("moonrake-operator"),
		UIServiceAccount: opts.UIServiceAccount,
	}
	if err := access.SetupWithManager(mgr); err != nil {
		return fmt.Errorf("access controller: %w", err)
	}
	// HTTPRoutes are only used when the Gateway API CRDs are installed.
	_, err := mgr.GetRESTMapper().RESTMapping(
		schema.GroupKind{Group: gatewayv1.GroupName, Kind: "HTTPRoute"}, gatewayv1.GroupVersion.Version)
	if err != nil && !meta.IsNoMatchError(err) {
		return fmt.Errorf("discover gateway api: %w", err)
	}
	instances := &InstanceReconciler{
		Client:        mgr.GetClient(),
		APIReader:     mgr.GetAPIReader(),
		Resolver:      resolver,
		Puller:        puller,
		Validator:     validator,
		SecretsBinder: &secrets.KubernetesBinder{Client: mgr.GetClient()},
		Options:       opts,
		gatewayAPI:    err == nil,
	}
	if err := instances.SetupWithManager(mgr); err != nil {
		return fmt.Errorf("instance controller: %w", err)
	}

	if err := (&TaskReconciler{Client: mgr.GetClient()}).SetupWithManager(mgr); err != nil {
		return fmt.Errorf("task controller: %w", err)
	}

	plugins := &PluginReconciler{
		Client:            mgr.GetClient(),
		APIReader:         mgr.GetAPIReader(),
		Puller:            puller,
		Dependents:        opts.DependentsChecker,
		OperatorNamespace: opts.OperatorNamespace,
		UIServiceAccount:  opts.UIServiceAccount,
	}
	if err := plugins.SetupWithManager(mgr); err != nil {
		return fmt.Errorf("plugin controller: %w", err)
	}
	return nil
}
