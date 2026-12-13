// Package settings manages Kubernetes runtime-specific authentication settings
// stored in the moonrake-settings ConfigMap.
package settings

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"

	authenticationv1 "k8s.io/api/authentication/v1"
	authorizationv1 "k8s.io/api/authorization/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"

	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
)

const (
	// ConfigMapName is the ConfigMap storing cluster-wide Moonrake platform
	// settings in the operator namespace.
	ConfigMapName = "moonrake-settings"
	// KeyKubeAuthMode is the ConfigMap data key storing the Kubernetes user
	// authentication mode.
	KeyKubeAuthMode = "kubeAuthMode"
	// DefaultNamespace is used when no operator namespace is specified.
	DefaultNamespace = "moonrake"
	// DefaultCacheTTL is how long reads of moonrake-settings are cached when a
	// negative TTL is passed to NewStore.
	DefaultCacheTTL = 5 * time.Second
)

// AuthMode selects how user-scoped Kubernetes API requests are authenticated
// against the cluster.
type AuthMode string

const (
	// AuthModeImpersonation authenticates with the ServiceAccount and sends
	// Impersonate-User / Impersonate-Group headers (default).
	AuthModeImpersonation AuthMode = "impersonation"
	// AuthModeTokenForwarding forwards the signed-in user's OIDC ID token as a
	// Bearer token directly to the Kubernetes API server.
	AuthModeTokenForwarding AuthMode = "tokenForwarding"
)

// Valid reports whether m is a supported AuthMode value.
func (m AuthMode) Valid() bool {
	return m == AuthModeImpersonation || m == AuthModeTokenForwarding
}

// ParseAuthMode parses a mode string into a canonical AuthMode. It accepts
// "impersonation", "tokenForwarding", and the alias "oidc-token-forwarding".
func ParseAuthMode(raw string) (AuthMode, bool) {
	switch strings.TrimSpace(raw) {
	case string(AuthModeImpersonation):
		return AuthModeImpersonation, true
	case string(AuthModeTokenForwarding), "oidc-token-forwarding":
		return AuthModeTokenForwarding, true
	default:
		return "", false
	}
}

// AvailableModes returns the supported Kubernetes auth mode identifiers.
func AvailableModes() []string {
	return []string{string(AuthModeImpersonation), string(AuthModeTokenForwarding)}
}

// Config configures a Store backed by ConfigMap/moonrake-settings.
type Config struct {
	// SAClientset reads ConfigMap/moonrake-settings using the backend
	// ServiceAccount's read-only permission.
	SAClientset kubernetes.Interface
	// ClientsetFor optionally resolves the signed-in user's Kubernetes
	// clientset for UpdateAuthSettings writes (so RBAC and audit logs record
	// who changed the setting).
	ClientsetFor func(ctx context.Context) (kubernetes.Interface, error)
	// BearerClientset optionally constructs a Kubernetes clientset
	// authenticated solely with a raw OIDC Bearer token (no SA token and no
	// impersonation) for TestAuthSettings pre-switch verification.
	BearerClientset func(token string) (kubernetes.Interface, error)
	// Namespace is the operator namespace containing moonrake-settings.
	// Defaults to DefaultNamespace ("moonrake").
	Namespace string
	// CacheTTL controls read caching. Zero disables caching; negative uses
	// DefaultCacheTTL.
	CacheTTL time.Duration
	// OIDCEnabled reports whether OIDC is configured on the platform.
	OIDCEnabled bool
}

// Store implements driver.RuntimeSettings backed by ConfigMap/moonrake-settings.
type Store struct {
	saClientset     kubernetes.Interface
	clientsetFor    func(ctx context.Context) (kubernetes.Interface, error)
	bearerClientset func(token string) (kubernetes.Interface, error)
	namespace       string
	ttl             time.Duration
	oidcEnabled     bool
	now             func() time.Time

	mu        sync.RWMutex
	cached    AuthMode
	expiresAt time.Time
}

var _ driver.RuntimeSettings = (*Store)(nil)

// NewStore creates a Store reading from cfg.Namespace/moonrake-settings.
func NewStore(cfg Config) *Store {
	ns := cfg.Namespace
	if ns == "" {
		ns = DefaultNamespace
	}
	ttl := cfg.CacheTTL
	if ttl < 0 {
		ttl = DefaultCacheTTL
	}
	return &Store{
		saClientset:     cfg.SAClientset,
		clientsetFor:    cfg.ClientsetFor,
		bearerClientset: cfg.BearerClientset,
		namespace:       ns,
		ttl:             ttl,
		oidcEnabled:     cfg.OIDCEnabled,
		now:             time.Now,
	}
}

// GetAuthMode returns the active Kubernetes user auth mode. A missing
// ConfigMap or unset key defaults to AuthModeImpersonation.
func (s *Store) GetAuthMode(ctx context.Context) (AuthMode, error) {
	if s == nil || s.saClientset == nil {
		return AuthModeImpersonation, nil
	}
	now := s.now()
	if s.ttl > 0 {
		s.mu.RLock()
		cached, exp := s.cached, s.expiresAt
		s.mu.RUnlock()
		if cached != "" && now.Before(exp) {
			return cached, nil
		}
	}

	cm, err := s.saClientset.CoreV1().ConfigMaps(s.namespace).Get(ctx, ConfigMapName, metav1.GetOptions{})
	mode := AuthModeImpersonation
	if err != nil {
		if !apierrors.IsNotFound(err) {
			return AuthModeImpersonation, mapKubeError(fmt.Errorf("get %s/%s: %w", s.namespace, ConfigMapName, err))
		}
	} else {
		if parsed, ok := ParseAuthMode(cm.Data[KeyKubeAuthMode]); ok {
			mode = parsed
		}
	}

	if s.ttl > 0 {
		s.mu.Lock()
		s.cached = mode
		s.expiresAt = s.now().Add(s.ttl)
		s.mu.Unlock()
	}
	return mode, nil
}

// SetAuthMode persists mode to ConfigMap/moonrake-settings using userCS (the
// signed-in admin's Kubernetes client) and refreshes the local cache.
func (s *Store) SetAuthMode(ctx context.Context, userCS kubernetes.Interface, mode AuthMode) error {
	if s == nil {
		return errors.New("settings: store is nil")
	}
	if userCS == nil {
		return errors.New("settings: user clientset is nil")
	}
	if !mode.Valid() {
		return fmt.Errorf("%w: invalid auth mode %q", driver.ErrInvalid, mode)
	}

	cms := userCS.CoreV1().ConfigMaps(s.namespace)
	existing, err := cms.Get(ctx, ConfigMapName, metav1.GetOptions{})
	switch {
	case apierrors.IsNotFound(err):
		cm := &corev1.ConfigMap{
			ObjectMeta: metav1.ObjectMeta{
				Name:      ConfigMapName,
				Namespace: s.namespace,
				Labels: map[string]string{
					"app.kubernetes.io/managed-by": "moonrake",
				},
			},
			Data: map[string]string{
				KeyKubeAuthMode: string(mode),
			},
		}
		if _, err := cms.Create(ctx, cm, metav1.CreateOptions{}); err != nil {
			return mapKubeError(err)
		}
	case err != nil:
		return mapKubeError(err)
	default:
		updated := existing.DeepCopy()
		if updated.Data == nil {
			updated.Data = make(map[string]string)
		}
		updated.Data[KeyKubeAuthMode] = string(mode)
		if _, err := cms.Update(ctx, updated, metav1.UpdateOptions{}); err != nil {
			return mapKubeError(err)
		}
	}

	s.mu.Lock()
	s.cached = mode
	if s.ttl > 0 {
		s.expiresAt = s.now().Add(s.ttl)
	} else {
		s.expiresAt = time.Time{}
	}
	s.mu.Unlock()
	return nil
}

// GetAuthSettings implements driver.RuntimeSettings.
func (s *Store) GetAuthSettings(ctx context.Context) (spec.RuntimeAuthSettings, error) {
	mode, err := s.GetAuthMode(ctx)
	if err != nil {
		return spec.RuntimeAuthSettings{}, err
	}
	var oidcEnabled bool
	if s != nil {
		oidcEnabled = s.oidcEnabled
	}
	return spec.RuntimeAuthSettings{
		Mode:                   string(mode),
		OIDCEnabled:            oidcEnabled,
		AvailableModes:         AvailableModes(),
		ImpersonationAvailable: s.checkImpersonationAvailable(ctx),
	}, nil
}

func (s *Store) checkImpersonationAvailable(ctx context.Context) bool {
	if s == nil || s.saClientset == nil {
		return false
	}
	res, err := s.saClientset.AuthorizationV1().SelfSubjectAccessReviews().Create(ctx, &authorizationv1.SelfSubjectAccessReview{
		Spec: authorizationv1.SelfSubjectAccessReviewSpec{
			ResourceAttributes: &authorizationv1.ResourceAttributes{
				Verb:     "impersonate",
				Group:    "",
				Resource: "users",
			},
		},
	}, metav1.CreateOptions{})
	if err != nil {
		slog.WarnContext(ctx, "check impersonation availability", "error", err)
		return false
	}
	return res.Status.Allowed
}

// TestAuthSettings implements driver.RuntimeSettings by running pre-switch
// verification for Kubernetes OIDC token forwarding using the raw bearer token
// in ctx (SelfSubjectReview + prefix check + SelfSubjectAccessReview).
func (s *Store) TestAuthSettings(ctx context.Context, opts spec.RuntimeAuthTestOptions) (spec.RuntimeAuthTestResult, error) {
	id, _ := spec.IdentityFromContext(ctx)
	rawToken, hasToken := spec.BearerTokenFromContext(ctx)
	if id.Method != "oidc" || !hasToken || rawToken == "" {
		return spec.RuntimeAuthTestResult{
			OK:    false,
			Error: "Sign in with SSO before testing token forwarding.",
		}, nil
	}
	if s == nil || s.bearerClientset == nil {
		return spec.RuntimeAuthTestResult{
			OK:    false,
			Error: "Failed to create token-authenticated Kubernetes client: token forwarding client factory is not configured",
		}, nil
	}

	bearerCS, err := s.bearerClientset(rawToken)
	if err != nil {
		return spec.RuntimeAuthTestResult{
			OK:    false,
			Error: fmt.Sprintf("Failed to create token-authenticated Kubernetes client: %v", err),
		}, nil
	}

	ssr, err := bearerCS.AuthenticationV1().SelfSubjectReviews().Create(ctx, &authenticationv1.SelfSubjectReview{}, metav1.CreateOptions{})
	if err != nil {
		msg := fmt.Sprintf("Cluster API server rejected the OIDC token: %v", err)
		if apierrors.IsUnauthorized(err) {
			msg = "Cluster API server rejected the OIDC token (Unauthorized). Verify the cluster OIDC/AuthenticationConfiguration settings."
		}
		return spec.RuntimeAuthTestResult{OK: false, Error: msg}, nil
	}

	clusterUser := ssr.Status.UserInfo.Username
	clusterGroups := ssr.Status.UserInfo.Groups
	if clusterUser == "" {
		return spec.RuntimeAuthTestResult{
			OK:            false,
			ClusterGroups: clusterGroups,
			Error:         "Cluster API server returned an empty username for the OIDC token.",
		}, nil
	}

	prefixMatch, prefixErr := checkOIDCPrefixMatch(id, clusterUser, clusterGroups, opts.OIDCUsernamePrefix, opts.OIDCGroupsPrefix)

	ssar, err := bearerCS.AuthorizationV1().SelfSubjectAccessReviews().Create(ctx, &authorizationv1.SelfSubjectAccessReview{
		Spec: authorizationv1.SelfSubjectAccessReviewSpec{
			ResourceAttributes: &authorizationv1.ResourceAttributes{
				Verb:      "update",
				Group:     "",
				Resource:  "configmaps",
				Name:      ConfigMapName,
				Namespace: s.namespace,
			},
		},
	}, metav1.CreateOptions{})
	if err != nil {
		return spec.RuntimeAuthTestResult{
			OK:              false,
			ClusterUsername: clusterUser,
			ClusterGroups:   clusterGroups,
			PrefixMatch:     prefixMatch,
			IsAdmin:         false,
			Error:           fmt.Sprintf("Failed to verify admin permissions via SelfSubjectAccessReview: %v", err),
		}, nil
	}

	isAdmin := ssar.Status.Allowed
	ok := prefixMatch && isAdmin

	var errMsg string
	switch {
	case !prefixMatch:
		errMsg = prefixErr
	case !isAdmin:
		errMsg = fmt.Sprintf("Cluster identity %q does not have permission to update configmaps/%s in namespace %s; switching would lock you out.",
			clusterUser, ConfigMapName, s.namespace)
	}

	return spec.RuntimeAuthTestResult{
		OK:              ok,
		ClusterUsername: clusterUser,
		ClusterGroups:   clusterGroups,
		PrefixMatch:     prefixMatch,
		IsAdmin:         isAdmin,
		Error:           errMsg,
	}, nil
}

func checkOIDCPrefixMatch(id spec.Identity, clusterUser string, clusterGroups []string, usernamePrefix, groupsPrefix string) (bool, string) {
	if usernamePrefix != "" && !strings.HasPrefix(clusterUser, usernamePrefix) {
		return false, fmt.Sprintf("Cluster username %q does not start with configured OIDC_USERNAME_PREFIX %q.", clusterUser, usernamePrefix)
	}
	if clusterUser != id.User {
		return false, fmt.Sprintf("Cluster username %q does not match Moonrake identity %q.", clusterUser, id.User)
	}
	clusterGroupSet := make(map[string]struct{}, len(clusterGroups))
	for _, g := range clusterGroups {
		clusterGroupSet[g] = struct{}{}
		if strings.HasPrefix(g, "system:") {
			continue
		}
		if groupsPrefix != "" && !strings.HasPrefix(g, groupsPrefix) {
			return false, fmt.Sprintf("Cluster group %q does not start with configured OIDC_GROUPS_PREFIX %q.", g, groupsPrefix)
		}
	}
	for _, g := range id.Groups {
		if g == spec.GroupAuthenticated {
			continue
		}
		if _, ok := clusterGroupSet[g]; !ok {
			return false, fmt.Sprintf("Moonrake group %q was not returned by the cluster API server; check cluster OIDC groups claim and prefix configuration.", g)
		}
	}
	return true, ""
}

// UpdateAuthSettings implements driver.RuntimeSettings using the store's
// configured ClientsetFor resolver.
func (s *Store) UpdateAuthSettings(ctx context.Context, cfg spec.RuntimeAuthSettings) error {
	if s == nil {
		return errors.New("settings: store is nil")
	}
	mode, ok := ParseAuthMode(cfg.Mode)
	if !ok {
		return fmt.Errorf("%w: invalid auth mode %q", driver.ErrInvalid, cfg.Mode)
	}
	if s.clientsetFor == nil {
		return errors.New("settings: user clientset resolver is not configured")
	}
	cs, err := s.clientsetFor(ctx)
	if err != nil {
		return mapKubeError(err)
	}
	return s.SetAuthMode(ctx, cs, mode)
}

// HasClientsetFor reports whether the store has its own user clientset resolver.
func (s *Store) HasClientsetFor() bool {
	return s != nil && s.clientsetFor != nil
}

func mapKubeError(err error) error {
	if err == nil {
		return nil
	}
	switch {
	case apierrors.IsForbidden(err):
		return fmt.Errorf("%w: %w", driver.ErrForbidden, err)
	case apierrors.IsUnauthorized(err):
		return fmt.Errorf("%w: %w", driver.ErrUnauthorized, err)
	case apierrors.IsNotFound(err):
		return fmt.Errorf("%w: %w", driver.ErrNotFound, err)
	default:
		return err
	}
}
