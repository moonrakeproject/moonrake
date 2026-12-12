// Package api implements the HTTP JSON and SSE handlers backed by Kubernetes
// moonrake.io/v1alpha1 resources, Secrets, Pod logs and Events.
//
// Every request is authorized for the logged-in identity with Kubernetes RBAC
// (see routes.go). Discovery reads use the backend's read-only ServiceAccount
// filtered by SubjectAccessReview; all mutations and sensitive reads run
// through a per-user Kubernetes client scoped to the signed-in identity.
package api

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"sigs.k8s.io/controller-runtime/pkg/client"

	moonrakev1alpha1 "github.com/moonrakeproject/moonrake/apps/operator/api/v1alpha1"

	"github.com/moonrakeproject/moonrake/apps/backend/internal/authz"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/kube"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/oci"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/platform/apierr"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/pluginrpc"
)

const (
	annotationUIPosition = "moonrake.io/ui-position"
	labelSecretType      = "moonrake.io/secret-type"
	secretTypeRegistry   = "registry"
)

// Position holds optional canvas coordinates stored in a Component annotation.
type Position struct {
	X float64 `json:"x"`
	Y float64 `json:"y"`
}

// Handler serves the Moonrake REST and SSE endpoints.
type Handler struct {
	discovery      client.Reader
	platformClient client.Client
	users          kube.UserClients
	az             authz.Authorizer
	operatorNS     string
	adminSettings  AdminSettingsConfig
	plugins        oci.PluginRegistry
	actionProxy    pluginrpc.ActionProxy
	outputs        OutputsReader
	devTunnels     *devTunnelRegistry
	internalURL    string
	platformKey    []byte
	platformClock  func() time.Time
}

// Option customizes a Handler constructed with New.
type Option func(*Handler)

// WithAdminSettings configures the admin settings endpoints on Handler.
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

// WithOutputsReader overrides how operator-managed <instance>-outputs Secrets
// are read when building plugin ActionContext payloads.
func WithOutputsReader(r OutputsReader) Option {
	return func(h *Handler) {
		h.outputs = r
	}
}

// WithPlatformClient overrides the Kubernetes client used by internal plugin
// platform callback endpoints to read/patch Instances and create/list Tasks.
func WithPlatformClient(cl client.Client) Option {
	return func(h *Handler) {
		h.platformClient = cl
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

// WithInternalURL configures the in-cluster base URL (e.g.
// http://moonrake-ui.moonrake.svc.cluster.local:8080) advertised to plugin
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

// New creates a Handler backed by a read-only discovery client, a per-user
// Kubernetes client provider, and an authorizer.
func New(discovery client.Reader, users kube.UserClients, az authz.Authorizer, operatorNamespace string, opts ...Option) *Handler {
	if operatorNamespace == "" {
		operatorNamespace = "moonrake"
	}
	h := &Handler{
		discovery:  discovery,
		users:      users,
		az:         az,
		operatorNS: operatorNamespace,
		devTunnels: newDevTunnelRegistry(),
	}
	if cl, ok := discovery.(client.Client); ok {
		h.platformClient = cl
	}
	for _, opt := range opts {
		if opt != nil {
			opt(h)
		}
	}
	if len(h.platformKey) == 0 {
		h.platformKey = generateRandomPlatformKey()
	}
	if h.outputs == nil && discovery != nil {
		h.outputs = KubeOutputsReader{Reader: discovery}
	}
	return h
}

func (h *Handler) userClient(r *http.Request) (*kube.UserClient, error) {
	if h.users == nil {
		return nil, apierr.Internal(errors.New("user kubernetes client provider is not configured"))
	}
	uc, err := h.users.ForIdentity(r.Context(), identity(r.Context()))
	if err != nil {
		if errors.Is(err, kube.ErrTokenForwardingRequiresSSO) {
			return nil, apierr.Forbidden(err.Error())
		}
		if errors.Is(err, kube.ErrInvalidIdentity) {
			return nil, apierr.Forbidden(err.Error())
		}
		return nil, apierr.Internal(err)
	}
	return uc, nil
}

func (h *Handler) requireProject(ctx context.Context, name string) (*moonrakev1alpha1.Project, error) {
	var p moonrakev1alpha1.Project
	if err := h.discovery.Get(ctx, client.ObjectKey{Name: name}, &p); err != nil {
		return nil, apierr.FromKube(err)
	}
	return &p, nil
}

func (h *Handler) requireEnvironment(ctx context.Context, project, env string) (*moonrakev1alpha1.Environment, error) {
	var e moonrakev1alpha1.Environment
	if err := h.discovery.Get(ctx, client.ObjectKey{Namespace: project, Name: env}, &e); err != nil {
		if apierrors.IsNotFound(err) {
			return nil, apierr.NotFound(fmt.Sprintf("environment %q not found in project %q", env, project))
		}
		return nil, apierr.FromKube(err)
	}
	return &e, nil
}

func (h *Handler) requireComponent(ctx context.Context, project, component string) (*moonrakev1alpha1.Component, error) {
	var c moonrakev1alpha1.Component
	if err := h.discovery.Get(ctx, client.ObjectKey{Namespace: project, Name: component}, &c); err != nil {
		if apierrors.IsNotFound(err) {
			return nil, apierr.NotFound(fmt.Sprintf("component %q not found in project %q", component, project))
		}
		return nil, apierr.FromKube(err)
	}
	return &c, nil
}

// namespaceExists reports whether a namespace with the name exists.
func (h *Handler) namespaceExists(ctx context.Context, name string) (bool, error) {
	var ns corev1.Namespace
	err := h.discovery.Get(ctx, client.ObjectKey{Name: name}, &ns)
	if apierrors.IsNotFound(err) {
		return false, nil
	}
	if err != nil {
		return false, apierr.FromKube(err)
	}
	return true, nil
}

// canViewProject reports whether id may see the project: list its Components,
// or list the instances of at least one of its Environments.
func (h *Handler) canViewProject(ctx context.Context, id authz.Identity, project string) (bool, error) {
	ok, err := h.az.Allowed(ctx, id, authz.Check{Verb: "list", Group: groupMoonrake, Resource: "components", Namespace: project})
	if err != nil || ok {
		return ok, wrapAuthz(err)
	}
	envs, err := h.visibleEnvironments(ctx, id, project)
	return len(envs) > 0, err
}

// visibleEnvironments returns the project's Environments id may see: all of
// them with project-wide read access, else those whose instances it may
// list.
func (h *Handler) visibleEnvironments(ctx context.Context, id authz.Identity, project string) ([]moonrakev1alpha1.Environment, error) {
	var list moonrakev1alpha1.EnvironmentList
	if err := h.discovery.List(ctx, &list, client.InNamespace(project)); err != nil {
		return nil, apierr.FromKube(err)
	}
	all, err := h.az.Allowed(ctx, id, authz.Check{Verb: "list", Group: groupMoonrake, Resource: "components", Namespace: project})
	if err != nil {
		return nil, wrapAuthz(err)
	}
	if all {
		return list.Items, nil
	}
	out, err := parallelFilter(list.Items, func(env moonrakev1alpha1.Environment) (bool, error) {
		return h.az.Allowed(ctx, id, authz.Check{
			Verb: "list", Group: groupMoonrake, Resource: "instances",
			Namespace: moonrakev1alpha1.EnvironmentNamespace(project, env.Name),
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
	return apierr.Internal(err)
}

// identity returns the request's identity; routes always have one.
func identity(ctx context.Context) authz.Identity {
	id, _ := authz.FromContext(ctx)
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
