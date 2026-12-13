// Package kubernetes implements Moonrake's driver.Runtime and optional
// driver.RuntimeSettings interfaces for Kubernetes clusters.
package kubernetes

import (
	"context"
	"errors"
	"fmt"

	k8serrors "k8s.io/apimachinery/pkg/api/errors"
	k8s "k8s.io/client-go/kubernetes"

	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
	"github.com/moonrakeproject/moonrake/runtimes/kubernetes/events"
	"github.com/moonrakeproject/moonrake/runtimes/kubernetes/logs"
	"github.com/moonrakeproject/moonrake/runtimes/kubernetes/settings"
)

// Config configures a Kubernetes Runtime instance.
type Config struct {
	// ClientsetFor returns a user-scoped Kubernetes clientset for ctx.
	ClientsetFor func(ctx context.Context) (k8s.Interface, error)
	// Settings optionally backs driver.RuntimeSettings via the
	// moonrake-settings ConfigMap. When nil, auth settings methods return
	// driver.ErrUnsupported.
	Settings *settings.Store
	// NamespaceFor optionally overrides how a driver.Target maps to a
	// Kubernetes namespace. Defaults to "<project>-<environment>".
	NamespaceFor func(target driver.Target) string
}

// Runtime implements driver.Runtime and driver.RuntimeSettings for Kubernetes.
type Runtime struct {
	clientsetFor func(ctx context.Context) (k8s.Interface, error)
	settings     *settings.Store
	namespaceFor func(target driver.Target) string
}

var (
	_ driver.Runtime                     = (*Runtime)(nil)
	_ driver.RuntimeSettings             = (*Runtime)(nil)
	_ driver.RuntimeSecretStoreProviders = (*Runtime)(nil)
)

// New creates a Kubernetes Runtime with the given configuration.
func New(cfg Config) *Runtime {
	nsFor := cfg.NamespaceFor
	if nsFor == nil {
		nsFor = defaultNamespace
	}
	return &Runtime{
		clientsetFor: cfg.ClientsetFor,
		settings:     cfg.Settings,
		namespaceFor: nsFor,
	}
}

// Name returns the runtime identifier ("kubernetes").
func (r *Runtime) Name() string {
	return "kubernetes"
}

// SecretStoreProviders returns the secret store providers known to the
// Kubernetes runtime and whether each is currently available.
func (r *Runtime) SecretStoreProviders(_ context.Context) []spec.SecretStoreProviderSummary {
	return []spec.SecretStoreProviderSummary{
		{
			ID:            "kubernetes",
			DisplayName:   "Kubernetes Vault",
			Description:   "Built-in zero-knowledge sealed secrets decrypted by the Moonrake operator into native Kubernetes Secrets.",
			Delivery:      "k8s-secret",
			Writable:      true,
			ClientSealing: true,
			Available:     true,
		},
		{
			ID:                "vault",
			DisplayName:       "HashiCorp Vault",
			Description:       "External HashiCorp Vault KV secret backend.",
			Delivery:          "csi",
			Writable:          false,
			ClientSealing:     false,
			Available:         false,
			UnavailableReason: "Not installed on this runtime",
		},
		{
			ID:                "aws-sm",
			DisplayName:       "AWS Secrets Manager",
			Description:       "External AWS Secrets Manager backend.",
			Delivery:          "csi",
			Writable:          false,
			ClientSealing:     false,
			Available:         false,
			UnavailableReason: "Not installed on this runtime",
		},
	}
}

// ServiceHost returns the in-cluster Kubernetes Service DNS name for target.
func (r *Runtime) ServiceHost(target driver.Target) string {
	return fmt.Sprintf("%s.%s-%s.svc.cluster.local", target.Component, target.Project, target.Environment)
}

// TailLogs fetches recent container log lines for target.
func (r *Runtime) TailLogs(ctx context.Context, target driver.Target, opts spec.LogOptions) ([]spec.LogLine, error) {
	cs, err := r.resolveClientset(ctx)
	if err != nil {
		return nil, err
	}
	lines, err := logs.TailWithSelector(ctx, cs, r.namespaceFor(target), target.Component, target.Selector, opts)
	if err != nil {
		return nil, mapError(err)
	}
	return lines, nil
}

// StreamLogs follows live container log lines for target.
func (r *Runtime) StreamLogs(ctx context.Context, target driver.Target, opts spec.LogOptions) (<-chan spec.LogLine, error) {
	cs, err := r.resolveClientset(ctx)
	if err != nil {
		return nil, err
	}
	ch, err := logs.StreamWithSelector(ctx, cs, r.namespaceFor(target), target.Component, target.Selector, opts)
	if err != nil {
		return nil, mapError(err)
	}
	return ch, nil
}

// ListEvents returns recent canonical events for target, oldest first.
func (r *Runtime) ListEvents(ctx context.Context, target driver.Target) ([]spec.Event, error) {
	cs, err := r.resolveClientset(ctx)
	if err != nil {
		return nil, err
	}
	evs, err := events.List(ctx, cs, r.namespaceFor(target), target.Component)
	if err != nil {
		return nil, mapError(err)
	}
	return evs, nil
}

// StreamEvents watches and emits canonical events for target.
func (r *Runtime) StreamEvents(ctx context.Context, target driver.Target) (<-chan spec.Event, error) {
	cs, err := r.resolveClientset(ctx)
	if err != nil {
		return nil, err
	}
	ch, err := events.Stream(ctx, cs, r.namespaceFor(target), target.Component)
	if err != nil {
		return nil, mapError(err)
	}
	return ch, nil
}

// GetAuthSettings implements driver.RuntimeSettings.
func (r *Runtime) GetAuthSettings(ctx context.Context) (spec.RuntimeAuthSettings, error) {
	if r.settings == nil {
		return spec.RuntimeAuthSettings{}, driver.ErrUnsupported
	}
	res, err := r.settings.GetAuthSettings(ctx)
	if err != nil {
		return spec.RuntimeAuthSettings{}, mapError(err)
	}
	return res, nil
}

// UpdateAuthSettings implements driver.RuntimeSettings.
func (r *Runtime) UpdateAuthSettings(ctx context.Context, cfg spec.RuntimeAuthSettings) error {
	if r.settings == nil {
		return driver.ErrUnsupported
	}
	if r.settings.HasClientsetFor() {
		return mapError(r.settings.UpdateAuthSettings(ctx, cfg))
	}
	mode, ok := settings.ParseAuthMode(cfg.Mode)
	if !ok {
		return fmt.Errorf("%w: invalid auth mode %q", driver.ErrInvalid, cfg.Mode)
	}
	cs, err := r.resolveClientset(ctx)
	if err != nil {
		return err
	}
	return mapError(r.settings.SetAuthMode(ctx, cs, mode))
}

// TestAuthSettings implements driver.RuntimeSettings.
func (r *Runtime) TestAuthSettings(ctx context.Context, opts spec.RuntimeAuthTestOptions) (spec.RuntimeAuthTestResult, error) {
	if r.settings == nil {
		return spec.RuntimeAuthTestResult{}, driver.ErrUnsupported
	}
	res, err := r.settings.TestAuthSettings(ctx, opts)
	if err != nil {
		return spec.RuntimeAuthTestResult{}, mapError(err)
	}
	return res, nil
}

func (r *Runtime) resolveClientset(ctx context.Context) (k8s.Interface, error) {
	if r.clientsetFor == nil {
		return nil, errors.New("kubernetes runtime: ClientsetFor is not configured")
	}
	cs, err := r.clientsetFor(ctx)
	if err != nil {
		return nil, mapError(err)
	}
	return cs, nil
}

func defaultNamespace(target driver.Target) string {
	return fmt.Sprintf("%s-%s", target.Project, target.Environment)
}

func mapError(err error) error {
	if err == nil {
		return nil
	}
	switch {
	case k8serrors.IsForbidden(err):
		if errors.Is(err, driver.ErrForbidden) {
			return err
		}
		return fmt.Errorf("%w: %w", driver.ErrForbidden, err)
	case k8serrors.IsNotFound(err):
		if errors.Is(err, driver.ErrNotFound) {
			return err
		}
		return fmt.Errorf("%w: %w", driver.ErrNotFound, err)
	case k8serrors.IsUnauthorized(err):
		if errors.Is(err, driver.ErrUnauthorized) {
			return err
		}
		return fmt.Errorf("%w: %w", driver.ErrUnauthorized, err)
	default:
		return err
	}
}
