package driver

import (
	"context"

	"github.com/moonrakeproject/moonrake/packages/core/spec"
)

// Target identifies a running Component instance within a Project and Environment.
type Target struct {
	Project     string
	Environment string
	Component   string
	// Selector optionally overrides the default component label selector when
	// querying logs or events for operator-managed workloads (e.g. CRDs).
	Selector map[string]string
}

// Runtime is the read-only live bridge used by apps/server to query/stream
// logs, query/stream canonical events, and resolve internal service hostnames.
type Runtime interface {
	Name() string
	TailLogs(ctx context.Context, target Target, opts spec.LogOptions) ([]spec.LogLine, error)
	StreamLogs(ctx context.Context, target Target, opts spec.LogOptions) (<-chan spec.LogLine, error)
	ListEvents(ctx context.Context, target Target) ([]spec.Event, error)
	StreamEvents(ctx context.Context, target Target) (<-chan spec.Event, error)
	ServiceHost(target Target) string
}

// Reconciler watches desired State and reconciles real infrastructure to match.
type Reconciler interface {
	Run(ctx context.Context, state State) error
}

// RuntimeSettings is an optional interface a Runtime may implement to expose
// runtime-specific authentication settings (for example Kubernetes API
// impersonation vs OIDC token forwarding).
type RuntimeSettings interface {
	GetAuthSettings(ctx context.Context) (spec.RuntimeAuthSettings, error)
	UpdateAuthSettings(ctx context.Context, cfg spec.RuntimeAuthSettings) error
	TestAuthSettings(ctx context.Context, opts spec.RuntimeAuthTestOptions) (spec.RuntimeAuthTestResult, error)
}

// RuntimeSecretStoreProviders is an optional interface a Runtime may implement
// to advertise which SecretStore providers are supported on the active runtime.
type RuntimeSecretStoreProviders interface {
	SecretStoreProviders(ctx context.Context) []spec.SecretStoreProviderSummary
}
