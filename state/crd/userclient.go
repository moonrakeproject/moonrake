package crd

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	"k8s.io/apimachinery/pkg/api/meta"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/util/cache"
	utilruntime "k8s.io/apimachinery/pkg/util/runtime"
	"k8s.io/client-go/kubernetes"
	clientgoscheme "k8s.io/client-go/kubernetes/scheme"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/transport"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/client/apiutil"

	"github.com/moonrakeproject/moonrake/packages/core/spec"
	v1alpha1 "github.com/moonrakeproject/moonrake/state/crd/api/v1alpha1"
)

const (
	defaultUserClientCacheSize = 256
	defaultUserClientCacheTTL  = 5 * time.Minute
)

// AuthMode selects how per-user Kubernetes API requests authenticate to the cluster.
type AuthMode string

const (
	// AuthModeImpersonation authenticates with the backend ServiceAccount and
	// sends Impersonate-User / Impersonate-Group headers (default).
	AuthModeImpersonation AuthMode = "impersonation"
	// AuthModeTokenForwarding forwards the signed-in user's OIDC ID token as a
	// Bearer token directly to the Kubernetes API server.
	AuthModeTokenForwarding AuthMode = "tokenForwarding"
)

// Valid reports whether m is a supported AuthMode value.
func (m AuthMode) Valid() bool {
	return m == AuthModeImpersonation || m == AuthModeTokenForwarding
}

// AuthModeProvider supplies the active Kubernetes user authentication mode.
type AuthModeProvider interface {
	GetAuthMode(ctx context.Context) (AuthMode, error)
}

// AuthModeFunc adapts a function to AuthModeProvider.
type AuthModeFunc func(ctx context.Context) (AuthMode, error)

// GetAuthMode calls f(ctx).
func (f AuthModeFunc) GetAuthMode(ctx context.Context) (AuthMode, error) {
	return f(ctx)
}

// ErrInvalidIdentity is returned when an identity cannot be safely impersonated
// (for example, an empty username or a reserved system: user or group).
var ErrInvalidIdentity = errors.New("crd: invalid user identity")

// ErrTokenForwardingRequiresSSO is returned when token forwarding mode is
// active and a request has no OIDC bearer token (for example, the built-in
// admin account).
var ErrTokenForwardingRequiresSSO = errors.New("token forwarding mode requires signing in with SSO")

// NewScheme returns a runtime.Scheme containing core Kubernetes types and
// moonrake.io/v1alpha1 CRDs.
func NewScheme() *runtime.Scheme {
	s := runtime.NewScheme()
	utilruntime.Must(clientgoscheme.AddToScheme(s))
	utilruntime.Must(v1alpha1.AddToScheme(s))
	return s
}

// UserClient bundles Kubernetes clients acting as a specific signed-in user.
type UserClient struct {
	Client    client.WithWatch
	Clientset kubernetes.Interface
}

// UserClients returns per-identity Kubernetes clients for signed-in users.
type UserClients interface {
	ForIdentity(ctx context.Context, id spec.Identity) (*UserClient, error)
}

// BearerClients builds Kubernetes clients authenticated directly with a raw
// OIDC bearer token (no ServiceAccount credentials and no impersonation).
type BearerClients interface {
	ForBearerToken(rawToken string) (*UserClient, error)
}

// UserClientFunc adapts a function to UserClients.
type UserClientFunc func(ctx context.Context, id spec.Identity) (*UserClient, error)

// ForIdentity calls f(ctx, id).
func (f UserClientFunc) ForIdentity(ctx context.Context, id spec.Identity) (*UserClient, error) {
	return f(ctx, id)
}

// ValidateIdentity ensures id has a non-empty username and neither the user nor
// any group uses the reserved Kubernetes system: prefix.
func ValidateIdentity(id spec.Identity) error {
	user := strings.TrimSpace(id.User)
	if user == "" {
		return fmt.Errorf("%w: username must not be empty", ErrInvalidIdentity)
	}
	if hasSystemPrefix(user) {
		return fmt.Errorf("%w: refusing to impersonate system user %q", ErrInvalidIdentity, id.User)
	}
	for _, g := range id.Groups {
		trimmed := strings.TrimSpace(g)
		if trimmed == "" {
			return fmt.Errorf("%w: group must not be empty", ErrInvalidIdentity)
		}
		if hasSystemPrefix(trimmed) {
			return fmt.Errorf("%w: refusing to impersonate system group %q", ErrInvalidIdentity, g)
		}
	}
	return nil
}

func hasSystemPrefix(s string) bool {
	return strings.HasPrefix(strings.ToLower(s), "system:")
}

// ImpersonatedConfig returns a copy of base configured to impersonate id.
// It rejects empty users and any system: user or group before touching base.
func ImpersonatedConfig(base *rest.Config, id spec.Identity) (*rest.Config, error) {
	if err := ValidateIdentity(id); err != nil {
		return nil, err
	}
	if base == nil {
		return nil, errors.New("crd: base rest config is nil")
	}
	cfg := rest.CopyConfig(base)
	cfg.Impersonate = rest.ImpersonationConfig{
		UserName: id.User,
		Groups:   slices.Clone(id.Groups),
	}
	return cfg, nil
}

// BearerTokenConfig returns a copy of base stripped of all ServiceAccount /
// kubeconfig credentials and impersonation headers, authenticated solely with
// rawToken as a Bearer token.
func BearerTokenConfig(base *rest.Config, rawToken string) (*rest.Config, error) {
	if strings.TrimSpace(rawToken) == "" {
		return nil, ErrTokenForwardingRequiresSSO
	}
	if base == nil {
		return nil, errors.New("crd: base rest config is nil")
	}
	cfg := rest.AnonymousClientConfig(base)
	cfg.BearerToken = rawToken
	cfg.BearerTokenFile = ""
	cfg.Impersonate = rest.ImpersonationConfig{}
	return cfg, nil
}

// ClientFactory builds and caches per-user Kubernetes clients (impersonating or
// token-forwarding depending on AuthModeProvider), sharing the underlying HTTP
// transports and RESTMapper so requests do not leak connections or repeat API
// discovery per user.
type ClientFactory struct {
	baseCfg       *rest.Config
	baseTransport http.RoundTripper
	anonCfg       *rest.Config
	anonTransport http.RoundTripper
	mapper        meta.RESTMapper
	scheme        *runtime.Scheme

	mu       sync.Mutex
	authMode AuthModeProvider
	cache    *cache.LRUExpireCache
	ttl      time.Duration

	build       func(cfg *rest.Config) (*UserClient, error)
	buildBearer func(cfg *rest.Config) (*UserClient, error)
}

var (
	_ UserClients   = (*ClientFactory)(nil)
	_ BearerClients = (*ClientFactory)(nil)
)

// NewClientFactory creates a UserClients factory backed by baseCfg.
func NewClientFactory(baseCfg *rest.Config, scheme *runtime.Scheme) (*ClientFactory, error) {
	if baseCfg == nil {
		return nil, errors.New("crd: base rest config is nil")
	}
	if scheme == nil {
		scheme = NewScheme()
	}
	base := rest.CopyConfig(baseCfg)
	base.Impersonate = rest.ImpersonationConfig{}

	baseRT, err := rest.TransportFor(base)
	if err != nil {
		return nil, fmt.Errorf("create base transport: %w", err)
	}
	anon := rest.AnonymousClientConfig(base)
	anonRT, err := rest.TransportFor(anon)
	if err != nil {
		return nil, fmt.Errorf("create anonymous transport: %w", err)
	}
	baseHTTP := &http.Client{Transport: baseRT, Timeout: base.Timeout}
	mapper, err := apiutil.NewDynamicRESTMapper(base, baseHTTP)
	if err != nil {
		return nil, fmt.Errorf("create rest mapper: %w", err)
	}

	f := &ClientFactory{
		baseCfg:       base,
		baseTransport: baseRT,
		anonCfg:       anon,
		anonTransport: anonRT,
		mapper:        mapper,
		scheme:        scheme,
		cache:         cache.NewLRUExpireCache(defaultUserClientCacheSize),
		ttl:           defaultUserClientCacheTTL,
	}
	f.build = f.buildImpersonated
	f.buildBearer = f.buildBearerClient
	return f, nil
}

// SetAuthModeProvider attaches a dynamic AuthModeProvider so ForIdentity
// switches between impersonation and OIDC token forwarding.
func (f *ClientFactory) SetAuthModeProvider(p AuthModeProvider) {
	f.mu.Lock()
	f.authMode = p
	f.mu.Unlock()
}

func (f *ClientFactory) currentAuthMode(ctx context.Context) (AuthMode, error) {
	f.mu.Lock()
	p := f.authMode
	f.mu.Unlock()
	if p == nil {
		return AuthModeImpersonation, nil
	}
	return p.GetAuthMode(ctx)
}

// ForContext resolves the authenticated spec.Identity from ctx and returns its UserClient.
func (f *ClientFactory) ForContext(ctx context.Context) (*UserClient, error) {
	id, ok := spec.IdentityFromContext(ctx)
	if !ok {
		return nil, fmt.Errorf("%w: no identity in context", ErrInvalidIdentity)
	}
	return f.ForIdentity(ctx, id)
}

// ForIdentity returns cached or newly constructed Kubernetes clients for id.
// In impersonation mode it impersonates id with the backend ServiceAccount; in
// tokenForwarding mode it forwards the OIDC ID token from ctx and rejects
// non-OIDC sessions with ErrTokenForwardingRequiresSSO. Unrecognized auth modes
// fail closed with an error.
func (f *ClientFactory) ForIdentity(ctx context.Context, id spec.Identity) (*UserClient, error) {
	mode, err := f.currentAuthMode(ctx)
	if err != nil {
		return nil, fmt.Errorf("read kube auth mode: %w", err)
	}
	switch mode {
	case AuthModeTokenForwarding:
		if id.Method != "oidc" {
			return nil, ErrTokenForwardingRequiresSSO
		}
		rawToken, ok := spec.BearerTokenFromContext(ctx)
		if !ok || strings.TrimSpace(rawToken) == "" {
			return nil, ErrTokenForwardingRequiresSSO
		}
		return f.ForBearerToken(rawToken)
	case AuthModeImpersonation:
		// proceed with ServiceAccount impersonation below
	default:
		return nil, fmt.Errorf("crd: unsupported kube auth mode %q", mode)
	}

	if err := ValidateIdentity(id); err != nil {
		return nil, err
	}
	key := "imp:" + identityCacheKey(id)

	f.mu.Lock()
	defer f.mu.Unlock()

	if cached, ok := f.cache.Get(key); ok {
		if uc, ok := cached.(*UserClient); ok {
			return uc, nil
		}
	}

	cfg, err := ImpersonatedConfig(f.baseCfg, id)
	if err != nil {
		return nil, err
	}
	uc, err := f.build(cfg)
	if err != nil {
		return nil, err
	}
	f.cache.Add(key, uc, f.ttl)
	return uc, nil
}

// ForBearerToken returns cached or newly constructed Kubernetes clients
// authenticated directly with rawToken (no ServiceAccount token and no
// Impersonate-* headers), sharing the underlying TLS transport.
func (f *ClientFactory) ForBearerToken(rawToken string) (*UserClient, error) {
	if strings.TrimSpace(rawToken) == "" {
		return nil, ErrTokenForwardingRequiresSSO
	}
	key := "tok:" + tokenCacheKey(rawToken)

	f.mu.Lock()
	defer f.mu.Unlock()

	if cached, ok := f.cache.Get(key); ok {
		if uc, ok := cached.(*UserClient); ok {
			return uc, nil
		}
	}

	cfg, err := BearerTokenConfig(f.anonCfg, rawToken)
	if err != nil {
		return nil, err
	}
	uc, err := f.buildBearer(cfg)
	if err != nil {
		return nil, err
	}
	f.cache.Add(key, uc, f.ttl)
	return uc, nil
}

func (f *ClientFactory) buildImpersonated(cfg *rest.Config) (*UserClient, error) {
	impRT := transport.NewImpersonatingRoundTripper(transport.ImpersonationConfig{
		UserName: cfg.Impersonate.UserName,
		Groups:   slices.Clone(cfg.Impersonate.Groups),
	}, f.baseTransport)
	return f.newUserClient(cfg, impRT)
}

func (f *ClientFactory) buildBearerClient(cfg *rest.Config) (*UserClient, error) {
	bearerRT := transport.NewBearerAuthRoundTripper(cfg.BearerToken, f.anonTransport)
	return f.newUserClient(cfg, bearerRT)
}

func (f *ClientFactory) newUserClient(cfg *rest.Config, rt http.RoundTripper) (*UserClient, error) {
	httpClient := &http.Client{
		Transport: rt,
		Timeout:   cfg.Timeout,
	}
	k8sClient, err := client.NewWithWatch(cfg, client.Options{
		Scheme:     f.scheme,
		Mapper:     f.mapper,
		HTTPClient: httpClient,
	})
	if err != nil {
		return nil, fmt.Errorf("create user controller-runtime client: %w", err)
	}
	cs, err := kubernetes.NewForConfigAndClient(cfg, httpClient)
	if err != nil {
		return nil, fmt.Errorf("create user kubernetes clientset: %w", err)
	}
	return &UserClient{Client: k8sClient, Clientset: cs}, nil
}

func tokenCacheKey(rawToken string) string {
	sum := sha256.Sum256([]byte(rawToken))
	return hex.EncodeToString(sum[:])
}

func identityCacheKey(id spec.Identity) string {
	groups := slices.Clone(id.Groups)
	slices.Sort(groups)
	groups = slices.Compact(groups)
	h := sha256.New()
	h.Write([]byte(id.User))
	h.Write([]byte{0})
	for _, g := range groups {
		h.Write([]byte(g))
		h.Write([]byte{0})
	}
	return hex.EncodeToString(h.Sum(nil))
}
