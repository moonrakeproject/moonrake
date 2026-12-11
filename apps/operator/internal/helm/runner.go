// Package helm provides a reusable Helm v3 SDK runner for deploying and
// uninstalling packaged charts into Kubernetes namespaces.
package helm

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"time"

	"helm.sh/helm/v3/pkg/action"
	"helm.sh/helm/v3/pkg/chart/loader"
	"helm.sh/helm/v3/pkg/release"
	"helm.sh/helm/v3/pkg/storage/driver"
	"k8s.io/apimachinery/pkg/api/meta"
	"k8s.io/cli-runtime/pkg/genericclioptions"
	"k8s.io/client-go/discovery"
	"k8s.io/client-go/discovery/cached/memory"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/restmapper"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
	ctrl "sigs.k8s.io/controller-runtime"
)

const (
	storageDriver  = "secret"
	defaultTimeout = 5 * time.Minute
	maxHistory     = 10
)

// ReleaseArgs configures a Helm install-or-upgrade operation.
type ReleaseArgs struct {
	// Namespace is the target Kubernetes namespace for the release.
	Namespace string
	// ReleaseName is the Helm release name within Namespace.
	ReleaseName string
	// ChartPath is the path to a packaged .tgz Helm chart on disk.
	ChartPath string
	// Values are the template values passed to the chart.
	Values map[string]any
	// Labels are Moonrake labels injected onto every rendered Kubernetes object
	// via a post-renderer and recorded on the Helm release Secret.
	Labels map[string]string
	// Timeout bounds wait/atomic operations. Defaults to 5 minutes when zero.
	Timeout time.Duration
	// Atomic rolls back or uninstalls failed releases and waits for readiness.
	Atomic bool
	// Wait waits for resources to become ready when Atomic is false.
	Wait bool
}

// ReleaseInfo summarises a deployed Helm release.
type ReleaseInfo struct {
	Name         string
	Namespace    string
	Version      int
	Status       string
	ChartName    string
	ChartVersion string
	AppVersion   string
}

// Runner installs, upgrades, and uninstalls Helm releases.
type Runner interface {
	InstallOrUpgrade(ctx context.Context, args ReleaseArgs) (*ReleaseInfo, error)
	Uninstall(ctx context.Context, namespace, releaseName string) error
}

// SDKRunner implements Runner using the embedded helm.sh/helm/v3 Go SDK with
// Kubernetes Secret release storage.
type SDKRunner struct {
	restConfig *rest.Config
}

// NewSDKRunner constructs an SDKRunner targeting the cluster in restConfig.
func NewSDKRunner(restConfig *rest.Config) *SDKRunner {
	return &SDKRunner{restConfig: rest.CopyConfig(restConfig)}
}

// InstallOrUpgrade loads the packaged chart from args.ChartPath and performs an
// idempotent install or upgrade into args.Namespace.
func (r *SDKRunner) InstallOrUpgrade(ctx context.Context, args ReleaseArgs) (*ReleaseInfo, error) {
	if r.restConfig == nil {
		return nil, fmt.Errorf("helm sdk runner requires a non-nil rest.Config")
	}
	if args.Namespace == "" {
		return nil, fmt.Errorf("helm release namespace is required")
	}
	if args.ReleaseName == "" {
		return nil, fmt.Errorf("helm release name is required")
	}
	if args.ChartPath == "" {
		return nil, fmt.Errorf("helm chart path is required")
	}

	chrt, err := loader.LoadFile(args.ChartPath)
	if err != nil {
		return nil, fmt.Errorf("load chart %q: %w", args.ChartPath, err)
	}

	cfg, err := r.actionConfig(ctx, args.Namespace)
	if err != nil {
		return nil, err
	}

	timeout := args.Timeout
	if timeout <= 0 {
		timeout = defaultTimeout
	}

	var pr *LabelPostRenderer
	if len(args.Labels) > 0 {
		pr = NewLabelPostRenderer(args.Labels)
	}

	values := args.Values
	if values == nil {
		values = map[string]any{}
	}

	hist := action.NewHistory(cfg)
	hist.Max = 1
	releases, err := hist.Run(args.ReleaseName)
	if err != nil && !errors.Is(err, driver.ErrReleaseNotFound) {
		return nil, fmt.Errorf("check release history %s/%s: %w", args.Namespace, args.ReleaseName, err)
	}

	var rel *release.Release
	if errors.Is(err, driver.ErrReleaseNotFound) || len(releases) == 0 {
		install := action.NewInstall(cfg)
		install.ReleaseName = args.ReleaseName
		install.Namespace = args.Namespace
		install.Atomic = args.Atomic
		install.Wait = args.Wait || args.Atomic
		install.Timeout = timeout
		if len(args.Labels) > 0 {
			install.Labels = maps.Clone(args.Labels)
		}
		if pr != nil {
			install.PostRenderer = pr
		}
		rel, err = install.RunWithContext(ctx, chrt, values)
		if err != nil {
			return nil, fmt.Errorf("helm install %s/%s: %w", args.Namespace, args.ReleaseName, err)
		}
	} else {
		upgrade := action.NewUpgrade(cfg)
		upgrade.Namespace = args.Namespace
		upgrade.Atomic = args.Atomic
		upgrade.Wait = args.Wait || args.Atomic
		upgrade.Timeout = timeout
		upgrade.MaxHistory = maxHistory
		upgrade.CleanupOnFail = true
		if len(args.Labels) > 0 {
			upgrade.Labels = maps.Clone(args.Labels)
		}
		if pr != nil {
			upgrade.PostRenderer = pr
		}
		rel, err = upgrade.RunWithContext(ctx, args.ReleaseName, chrt, values)
		if err != nil {
			return nil, fmt.Errorf("helm upgrade %s/%s: %w", args.Namespace, args.ReleaseName, err)
		}
	}

	return toReleaseInfo(rel), nil
}

// Uninstall removes releaseName from namespace. Missing releases are ignored so
// uninstall is idempotent.
func (r *SDKRunner) Uninstall(ctx context.Context, namespace, releaseName string) error {
	if r.restConfig == nil {
		return fmt.Errorf("helm sdk runner requires a non-nil rest.Config")
	}
	if namespace == "" || releaseName == "" {
		return nil
	}

	cfg, err := r.actionConfig(ctx, namespace)
	if err != nil {
		return err
	}

	uninstall := action.NewUninstall(cfg)
	uninstall.Timeout = defaultTimeout
	_, err = uninstall.Run(releaseName)
	if errors.Is(err, driver.ErrReleaseNotFound) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("helm uninstall %s/%s: %w", namespace, releaseName, err)
	}
	return nil
}

func (r *SDKRunner) actionConfig(ctx context.Context, namespace string) (*action.Configuration, error) {
	log := ctrl.LoggerFrom(ctx).WithName("helm")
	cfg := new(action.Configuration)
	getter := &restClientGetter{
		restConfig: rest.CopyConfig(r.restConfig),
		namespace:  namespace,
	}
	debugLog := func(format string, v ...any) {
		log.V(1).Info(fmt.Sprintf(format, v...))
	}
	if err := cfg.Init(getter, namespace, storageDriver, debugLog); err != nil {
		return nil, fmt.Errorf("init helm configuration for namespace %q: %w", namespace, err)
	}
	return cfg, nil
}

func toReleaseInfo(rel *release.Release) *ReleaseInfo {
	if rel == nil {
		return &ReleaseInfo{}
	}
	info := &ReleaseInfo{
		Name:      rel.Name,
		Namespace: rel.Namespace,
		Version:   rel.Version,
	}
	if rel.Info != nil {
		info.Status = rel.Info.Status.String()
	}
	if rel.Chart != nil && rel.Chart.Metadata != nil {
		info.ChartName = rel.Chart.Metadata.Name
		info.ChartVersion = rel.Chart.Metadata.Version
		info.AppVersion = rel.Chart.Metadata.AppVersion
	}
	return info
}

// restClientGetter adapts a *rest.Config and namespace to Helm's
// genericclioptions.RESTClientGetter without reading local kubeconfig files.
type restClientGetter struct {
	restConfig *rest.Config
	namespace  string
}

var _ genericclioptions.RESTClientGetter = (*restClientGetter)(nil)

func (g *restClientGetter) ToRESTConfig() (*rest.Config, error) {
	return rest.CopyConfig(g.restConfig), nil
}

func (g *restClientGetter) ToDiscoveryClient() (discovery.CachedDiscoveryInterface, error) {
	dc, err := discovery.NewDiscoveryClientForConfig(g.restConfig)
	if err != nil {
		return nil, err
	}
	return memory.NewMemCacheClient(dc), nil
}

func (g *restClientGetter) ToRESTMapper() (meta.RESTMapper, error) {
	dc, err := g.ToDiscoveryClient()
	if err != nil {
		return nil, err
	}
	mapper := restmapper.NewDeferredDiscoveryRESTMapper(dc)
	return restmapper.NewShortcutExpander(mapper, dc, nil), nil
}

func (g *restClientGetter) ToRawKubeConfigLoader() clientcmd.ClientConfig {
	return staticNamespaceClientConfig{
		restConfig: g.restConfig,
		namespace:  g.namespace,
	}
}

type staticNamespaceClientConfig struct {
	restConfig *rest.Config
	namespace  string
}

func (c staticNamespaceClientConfig) RawConfig() (clientcmdapi.Config, error) {
	return clientcmdapi.Config{}, nil
}

func (c staticNamespaceClientConfig) ClientConfig() (*rest.Config, error) {
	return rest.CopyConfig(c.restConfig), nil
}

func (c staticNamespaceClientConfig) Namespace() (string, bool, error) {
	return c.namespace, true, nil
}

func (c staticNamespaceClientConfig) ConfigAccess() clientcmd.ConfigAccess {
	return clientcmd.NewDefaultClientConfigLoadingRules()
}
