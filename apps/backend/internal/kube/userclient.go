package kube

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
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/transport"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/client/apiutil"

	"github.com/moonrakeproject/moonrake/apps/backend/internal/authz"
)

const (
	defaultUserClientCacheSize = 256
	defaultUserClientCacheTTL  = 5 * time.Minute
)

// ErrInvalidIdentity is returned when an identity cannot be safely impersonated
// (for example, an empty username or a reserved system: user or group).
var ErrInvalidIdentity = errors.New("kube: invalid user identity")

// ErrTokenForwardingRequiresSSO is returned when token forwarding mode is
// active and a request has no OIDC bearer token (for example, the built-in
// admin account).
var ErrTokenForwardingRequiresSSO = errors.New("Token forwarding mode requires signing in with SSO")

// UserClient bundles Kubernetes clients acting as a specific signed-in user.
type UserClient struct {
	Client    client.WithWatch
	Clientset kubernetes.Interface
}

// UserClients returns per-identity Kubernetes clients for signed-in users.
type UserClients interface {
	ForIdentity(ctx context.Context, id authz.Identity) (*UserClient, error)
}

// BearerClients builds Kubernetes clients authenticated directly with a raw
// OIDC bearer token (no ServiceAccount credentials and no impersonation).
type BearerClients interface {
	ForBearerToken(rawToken string) (*UserClient, error)
}

// UserClientFunc adapts a function to UserClients.
type UserClientFunc func(ctx context.Context, id authz.Identity) (*UserClient, error)

// ForIdentity calls f(ctx, id).
func (f UserClientFunc) ForIdentity(ctx context.Context, id authz.Identity) (*UserClient, error) {
	return f(ctx, id)
}

// ValidateIdentity ensures id has a non-empty username and neither the user nor
// any group uses the reserved Kubernetes system: prefix.
func ValidateIdentity(id authz.Identity) error {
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
func ImpersonatedConfig(base *rest.Config, id authz.Identity) (*rest.Config, error) {
	if err := ValidateIdentity(id); err != nil {
		return nil, err
	}
	if base == nil {
		return nil, errors.New("kube: base rest config is nil")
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
		return nil, errors.New("kube: base rest config is nil")
	}
	cfg := rest.AnonymousClientConfig(base)
	cfg.BearerToken = rawToken
	cfg.BearerTokenFile = ""
	cfg.Impersonate = rest.ImpersonationConfig{}
	return cfg, nil
}

// ClientFactory builds and caches per-user Kubernetes clients (impersonating or
// token-forwarding depending on SettingsStore), sharing the underlying HTTP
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
	settings *SettingsStore
	cache    *cache.LRUExpireCache
	ttl      time.Duration

	// build constructs an impersonated UserClient from an already-validated
	// rest.Config. Overridden in tests.
	build func(cfg *rest.Config) (*UserClient, error)
	// buildBearer constructs a bearer-token UserClient from a stripped
	// rest.Config. Overridden in tests.
	buildBearer func(cfg *rest.Config) (*UserClient, error)
}

// NewClientFactory creates a UserClients factory backed by baseCfg.
func NewClientFactory(baseCfg *rest.Config, scheme *runtime.Scheme) (*ClientFactory, error) {
	if baseCfg == nil {
		return nil, errors.New("kube: base rest config is nil")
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

// SetSettings attaches a SettingsStore so ForIdentity switches dynamically
// between impersonation and OIDC token forwarding.
func (f *ClientFactory) SetSettings(store *SettingsStore) {
	f.mu.Lock()
	f.settings = store
	f.mu.Unlock()
}

func (f *ClientFactory) authMode(ctx context.Context) (AuthMode, error) {
	f.mu.Lock()
	store := f.settings
	f.mu.Unlock()
	if store == nil {
		return AuthModeImpersonation, nil
	}
	return store.GetAuthMode(ctx)
}

// ForIdentity returns cached or newly constructed Kubernetes clients for id.
// In impersonation mode it impersonates id with the backend ServiceAccount; in
// tokenForwarding mode it forwards the OIDC ID token from ctx and rejects
// non-OIDC sessions (such as the built-in admin) with
// ErrTokenForwardingRequiresSSO.
func (f *ClientFactory) ForIdentity(ctx context.Context, id authz.Identity) (*UserClient, error) {
	mode, err := f.authMode(ctx)
	if err != nil {
		return nil, fmt.Errorf("read kube auth mode: %w", err)
	}
	if mode == AuthModeTokenForwarding {
		if id.Method != "oidc" {
			return nil, ErrTokenForwardingRequiresSSO
		}
		rawToken, ok := authz.BearerTokenFromContext(ctx)
		if !ok || strings.TrimSpace(rawToken) == "" {
			return nil, ErrTokenForwardingRequiresSSO
		}
		return f.ForBearerToken(rawToken)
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

func identityCacheKey(id authz.Identity) string {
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
