package controller

import (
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
	gatewayv1 "sigs.k8s.io/gateway-api/apis/v1"

	v1alpha1 "github.com/moonrakeproject/moonrake/apps/operator/api/v1alpha1"
	"github.com/moonrakeproject/moonrake/apps/operator/internal/helm"
	"github.com/moonrakeproject/moonrake/apps/operator/internal/oci"
	settingsschema "github.com/moonrakeproject/moonrake/apps/operator/internal/schema"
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
	// AllowSecretPermissions permits approving core/secrets rules in Plugin RBAC.
	AllowSecretPermissions bool
	// PluginPuller optionally overrides the default OCI puller (used in tests).
	PluginPuller PluginPuller
	// HelmRunner optionally overrides the default Helm SDK runner (used in tests).
	HelmRunner helm.Runner
	// DependentsChecker optionally overrides the default plugin dependents checker.
	DependentsChecker DependentsChecker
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
	helmRunner := opts.HelmRunner
	if helmRunner == nil {
		helmRunner = helm.NewSDKRunner(mgr.GetConfig())
	}
	validator := settingsschema.NewValidator()

	if err := (&ProjectReconciler{Client: mgr.GetClient()}).SetupWithManager(mgr); err != nil {
		return fmt.Errorf("project controller: %w", err)
	}
	if err := (&EnvironmentReconciler{Client: mgr.GetClient()}).SetupWithManager(mgr); err != nil {
		return fmt.Errorf("environment controller: %w", err)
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
		Client:     mgr.GetClient(),
		APIReader:  mgr.GetAPIReader(),
		Resolver:   resolver,
		Puller:     puller,
		Helm:       helmRunner,
		Validator:  validator,
		Options:    opts,
		gatewayAPI: err == nil,
	}
	if err := instances.SetupWithManager(mgr); err != nil {
		return fmt.Errorf("instance controller: %w", err)
	}

	plugins := &PluginReconciler{
		Client:                 mgr.GetClient(),
		APIReader:              mgr.GetAPIReader(),
		Puller:                 puller,
		Dependents:             opts.DependentsChecker,
		OperatorNamespace:      opts.OperatorNamespace,
		UIServiceAccount:       opts.UIServiceAccount,
		AllowSecretPermissions: opts.AllowSecretPermissions,
	}
	if err := plugins.SetupWithManager(mgr); err != nil {
		return fmt.Errorf("plugin controller: %w", err)
	}
	return nil
}
