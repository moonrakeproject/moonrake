// Package api implements the runtime-agnostic Moonrake HTTP JSON and SSE
// handlers backed by driver.State and driver.Runtime.
//
// Every request is authorized for the logged-in spec.Identity via
// driver.Authorizer (see routes.go). This package must never import Kubernetes
// client libraries, state drivers, or runtime drivers directly.
package api

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/moonrakeproject/moonrake/apps/server/internal/platform/apierr"
	"github.com/moonrakeproject/moonrake/apps/server/internal/pluginrpc"
	"github.com/moonrakeproject/moonrake/packages/core/bus/memory"
	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/packages/core/oci"
	"github.com/moonrakeproject/moonrake/packages/core/rbac"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
)

const (
	annotationUIPosition       = "moonrake.io/ui-position"
	annotationLastActor        = "moonrake.io/last-actor"
	annotationResolveRequested = "moonrake.io/resolve-requested"
	annotationForceRemove      = "moonrake.io/force-remove"
	annotationSettings         = "moonrake.io/settings"

	labelPlugin        = "moonrake.io/plugin"
	labelComponent     = "moonrake.io/component"
	labelProject       = "moonrake.io/project"
	labelEnvironment   = "moonrake.io/environment"
	labelComponentType = "moonrake.io/component-type"

	envVariablesSecretName = "moonrake-variables"
)

// Position holds optional canvas coordinates for a Component.
type Position = spec.Position

// Handler serves the Moonrake REST and SSE endpoints.
type Handler struct {
	state           driver.State
	runtime         driver.Runtime
	az              driver.Authorizer
	bus             driver.Bus
	auditSink       driver.AuditSink
	deployGate      driver.DeployGate
	runtimeSettings driver.RuntimeSettings
	adminSettings   AdminSettingsConfig
	plugins         oci.PluginRegistry
	actionProxy     pluginrpc.ActionProxy
	devTunnels      *devTunnelRegistry
	internalURL     string
	platformKey     []byte
	platformClock   func() time.Time
}

// Option customizes a Handler constructed with New.
type Option func(*Handler)

// WithAuthorizer overrides the Authorizer used for permission checks and access
// binding endpoints (defaults to state.Access()).
func WithAuthorizer(az driver.Authorizer) Option {
	return func(h *Handler) {
		h.az = az
	}
}

// WithBus configures the pub/sub Bus used to route live changeset and component
// event fan-out (defaults to an in-memory bus).
func WithBus(b driver.Bus) Option {
	return func(h *Handler) {
		h.bus = b
	}
}

// WithAuditSink configures an AuditSink that receives every API mutation and
// plugin action audit event in addition to structured slog output.
func WithAuditSink(sink driver.AuditSink) Option {
	return func(h *Handler) {
		h.auditSink = sink
	}
}

// WithDeployGate configures a DeployGate checked before staged changeset
// deploys and instance image promotions.
func WithDeployGate(gate driver.DeployGate) Option {
	return func(h *Handler) {
		h.deployGate = gate
	}
}

// WithRuntimeSettings overrides the optional RuntimeSettings provider used by
// /api/admin/settings endpoints (defaults to runtime.(driver.RuntimeSettings)).
func WithRuntimeSettings(rs driver.RuntimeSettings) Option {
	return func(h *Handler) {
		h.runtimeSettings = rs
	}
}

// WithAdminSettings configures metadata for the admin settings endpoints on Handler.
func WithAdminSettings(cfg AdminSettingsConfig) Option {
	return func(h *Handler) {
		h.adminSettings = cfg
	}
}

// WithPluginRegistry configures the OCI plugin reader and digest cache used by
// the plugin inspect, schema, and UI asset endpoints.
func WithPluginRegistry(reg oci.PluginRegistry) Option {
	return func(h *Handler) {
		h.plugins = reg
	}
}

// WithActionProxy configures the ConnectRPC proxy used by the plugin action
// endpoint.
func WithActionProxy(proxy pluginrpc.ActionProxy) Option {
	return func(h *Handler) {
		h.actionProxy = proxy
	}
}

// WithPlatformCallbackKey configures the HMAC-SHA256 signing key used to mint
// and verify short-lived plugin platform callback tokens.
func WithPlatformCallbackKey(key []byte) Option {
	return func(h *Handler) {
		if len(key) > 0 {
			h.platformKey = slices.Clone(key)
		}
	}
}

// WithInternalURL configures the internal base URL advertised to plugin
// backends for scoped platform callbacks.
func WithInternalURL(rawURL string) Option {
	return func(h *Handler) {
		h.internalURL = strings.TrimRight(strings.TrimSpace(rawURL), "/")
	}
}

// WithPlatformClock overrides the clock used for platform callback token
// issuance and expiry checks (intended for tests).
func WithPlatformClock(clock func() time.Time) Option {
	return func(h *Handler) {
		h.platformClock = clock
	}
}

// New creates a runtime-agnostic Handler backed by state and rt.
func New(state driver.State, rt driver.Runtime, opts ...Option) *Handler {
	h := &Handler{
		state:      state,
		runtime:    rt,
		devTunnels: newDevTunnelRegistry(),
	}
	if state != nil {
		h.az = state.Access()
	}
	if rt != nil {
		if rs, ok := rt.(driver.RuntimeSettings); ok {
			h.runtimeSettings = rs
		}
	}
	for _, opt := range opts {
		if opt != nil {
			opt(h)
		}
	}
	if h.bus == nil {
		h.bus = memory.New()
	}
	if len(h.platformKey) == 0 {
		h.platformKey = generateRandomPlatformKey()
	}
	return h
}

func envNamespaceName(project, env string) string {
	return project + "-" + env
}

func (h *Handler) requireState() (driver.State, error) {
	if h.state == nil {
		return nil, apierr.Internal(errors.New("state store is not configured"))
	}
	return h.state, nil
}

func (h *Handler) requireProject(ctx context.Context, name string) (spec.Project, error) {
	st, err := h.requireState()
	if err != nil {
		return spec.Project{}, err
	}
	p, err := st.Projects().Get(ctx, name)
	if err != nil {
		return spec.Project{}, apierr.FromDriver(err)
	}
	return p, nil
}

func (h *Handler) requireEnvironment(ctx context.Context, project, env string) (spec.Environment, error) {
	st, err := h.requireState()
	if err != nil {
		return spec.Environment{}, err
	}
	e, err := st.Environments().Get(ctx, project, env)
	if err != nil {
		if errors.Is(err, driver.ErrNotFound) {
			return spec.Environment{}, apierr.NotFound(fmt.Sprintf("environment %q not found in project %q", env, project))
		}
		return spec.Environment{}, apierr.FromDriver(err)
	}
	return e, nil
}

func (h *Handler) requireComponent(ctx context.Context, project, component string) (spec.Component, error) {
	st, err := h.requireState()
	if err != nil {
		return spec.Component{}, err
	}
	c, err := st.Components().Get(ctx, project, component)
	if err != nil {
		if errors.Is(err, driver.ErrNotFound) {
			return spec.Component{}, apierr.NotFound(fmt.Sprintf("component %q not found in project %q", component, project))
		}
		return spec.Component{}, apierr.FromDriver(err)
	}
	return c, nil
}

// canViewProject reports whether the identity in ctx may see project: list its
// Components, or list Instances in at least one of its Environments.
func (h *Handler) canViewProject(ctx context.Context, project string) (bool, error) {
	if h.az == nil {
		return false, apierr.Internal(errors.New("authorizer is not configured"))
	}
	ok, err := h.az.Can(ctx, driver.Permission{
		Action: rbac.ActionComponentsRead,
		Scope:  driver.Scope{Level: driver.ScopeProject, Project: project},
	})
	if err != nil || ok {
		return ok, wrapAuthz(err)
	}
	envs, err := h.visibleEnvironments(ctx, project)
	return len(envs) > 0, err
}

// canViewEnvironment reports whether the identity in ctx may see env in
// project: list Components in the project, or list Instances in env.
func (h *Handler) canViewEnvironment(ctx context.Context, project, env string) (bool, error) {
	if h.az == nil {
		return false, apierr.Internal(errors.New("authorizer is not configured"))
	}
	all, err := h.az.Can(ctx, driver.Permission{
		Action: rbac.ActionComponentsRead,
		Scope:  driver.Scope{Level: driver.ScopeProject, Project: project},
	})
	if err != nil || all {
		return all, wrapAuthz(err)
	}
	ok, err := h.az.Can(ctx, driver.Permission{
		Action: rbac.ActionInstancesRead,
		Scope:  driver.Scope{Level: driver.ScopeEnvironment, Project: project, Environment: env},
	})
	return ok, wrapAuthz(err)
}

// visibleEnvironments returns the project's Environments the identity in ctx
// may see: all of them with project-wide read access, else those whose
// instances it may list.
func (h *Handler) visibleEnvironments(ctx context.Context, project string) ([]spec.Environment, error) {
	st, err := h.requireState()
	if err != nil {
		return nil, err
	}
	if h.az == nil {
		return nil, apierr.Internal(errors.New("authorizer is not configured"))
	}
	envs, err := st.Environments().List(ctx, project)
	if err != nil {
		return nil, apierr.FromDriver(err)
	}
	all, err := h.az.Can(ctx, driver.Permission{
		Action: rbac.ActionComponentsRead,
		Scope:  driver.Scope{Level: driver.ScopeProject, Project: project},
	})
	if err != nil {
		return nil, wrapAuthz(err)
	}
	if all {
		return envs, nil
	}
	out, err := parallelFilter(envs, func(env spec.Environment) (bool, error) {
		return h.az.Can(ctx, driver.Permission{
			Action: rbac.ActionInstancesRead,
			Scope:  driver.Scope{Level: driver.ScopeEnvironment, Project: project, Environment: env.Name},
		})
	})
	return out, wrapAuthz(err)
}

// parallelFilter keeps the items keep accepts, asking about up to 16 at a
// time, in their original order.
func parallelFilter[T any](items []T, keep func(T) (bool, error)) ([]T, error) {
	results := make([]bool, len(items))
	errs := make([]error, len(items))
	sem := make(chan struct{}, 16)
	var wg sync.WaitGroup
	for i := range items {
		sem <- struct{}{}
		wg.Go(func() {
			defer func() { <-sem }()
			results[i], errs[i] = keep(items[i])
		})
	}
	wg.Wait()
	var out []T
	for i := range items {
		if errs[i] != nil {
			return nil, errs[i]
		}
		if results[i] {
			out = append(out, items[i])
		}
	}
	return out, nil
}

func wrapAuthz(err error) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, driver.ErrUnauthorized) {
		return apierr.Unauthorized(err.Error())
	}
	return apierr.Internal(err)
}

// identity returns the request's identity; routes always have one.
func identity(ctx context.Context) spec.Identity {
	id, _ := spec.IdentityFromContext(ctx)
	return id
}

func parsePosition(annotations map[string]string) *Position {
	raw, ok := annotations[annotationUIPosition]
	if !ok || raw == "" {
		return nil
	}
	parts := strings.Split(raw, ",")
	if len(parts) != 2 {
		return nil
	}
	x, err1 := strconv.ParseFloat(strings.TrimSpace(parts[0]), 64)
	y, err2 := strconv.ParseFloat(strings.TrimSpace(parts[1]), 64)
	if err1 != nil || err2 != nil {
		return nil
	}
	return &Position{X: x, Y: y}
}

func formatPosition(p Position) string {
	return fmt.Sprintf("%.2f,%.2f", p.X, p.Y)
}
