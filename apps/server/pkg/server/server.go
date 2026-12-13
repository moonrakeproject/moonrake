// Package server exposes the public composition entrypoint for running the
// Moonrake control-plane server with custom drivers, hooks, routes, or UI.
package server

import (
	"context"
	"net/http"

	internalserver "github.com/moonrakeproject/moonrake/apps/server/internal/server"
	"github.com/moonrakeproject/moonrake/packages/core/driver"
)

// Config holds server configuration loaded from environment variables.
type Config = internalserver.Config

// Option customizes a Moonrake server started with Run.
type Option = internalserver.Option

// RouteRegistrar mounts additional HTTP routes onto the server mux.
type RouteRegistrar = internalserver.RouteRegistrar

// LoadConfig reads server configuration from environment variables.
func LoadConfig() (Config, error) {
	return internalserver.LoadConfig()
}

// Run starts the Moonrake server with optional driver, hook, route, and UI
// overrides and blocks until ctx is canceled.
func Run(ctx context.Context, opts ...Option) error {
	return internalserver.Run(ctx, opts...)
}

// WithState overrides the default Kubernetes CRD State store.
func WithState(state driver.State) Option {
	return internalserver.WithState(state)
}

// WithRuntime overrides the default Kubernetes Runtime adapter.
func WithRuntime(rt driver.Runtime) Option {
	return internalserver.WithRuntime(rt)
}

// WithBus overrides the default in-memory pub/sub Bus.
func WithBus(b driver.Bus) Option {
	return internalserver.WithBus(b)
}

// WithAuditSink registers an AuditSink to receive all API and plugin action audit events.
func WithAuditSink(sink driver.AuditSink) Option {
	return internalserver.WithAuditSink(sink)
}

// WithDeployGate registers a DeployGate evaluated before changeset deploys and image promotions.
func WithDeployGate(gate driver.DeployGate) Option {
	return internalserver.WithDeployGate(gate)
}

// WithWebHandler overrides the static web UI handler mounted at "/".
func WithWebHandler(h http.Handler) Option {
	return internalserver.WithWebHandler(h)
}

// WithExtraRoutes registers additional HTTP routes onto the server mux.
func WithExtraRoutes(reg RouteRegistrar) Option {
	return internalserver.WithExtraRoutes(reg)
}

// WithFeatures advertises static extension feature flags on GET /api/auth/me.
func WithFeatures(features map[string]bool) Option {
	return internalserver.WithFeatures(features)
}

// WithFeaturesFunc advertises dynamic extension feature flags on GET /api/auth/me.
func WithFeaturesFunc(fn func(context.Context) map[string]bool) Option {
	return internalserver.WithFeaturesFunc(fn)
}
