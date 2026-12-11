package kube

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
)

const (
	// SettingsConfigMapName is the ConfigMap storing cluster-wide Moonrake
	// platform settings in OPERATOR_NAMESPACE.
	SettingsConfigMapName = "moonrake-settings"
	// SettingsKeyKubeAuthMode is the ConfigMap data key storing the Kubernetes
	// user authentication mode.
	SettingsKeyKubeAuthMode = "kubeAuthMode"
	// DefaultSettingsCacheTTL is how long reads of moonrake-settings are cached.
	DefaultSettingsCacheTTL = 5 * time.Second
)

// AuthMode selects how the backend authenticates user-scoped Kubernetes API
// requests to the cluster.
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

// SettingsStore reads platform settings from ConfigMap/moonrake-settings using
// the backend ServiceAccount's read-only permission, and writes changes through
// the signed-in admin's user Kubernetes client so RBAC and Kubernetes audit logs
// record who changed the setting.
type SettingsStore struct {
	saClientset kubernetes.Interface
	namespace   string
	ttl         time.Duration
	now         func() time.Time

	mu        sync.RWMutex
	cached    AuthMode
	expiresAt time.Time
}

// NewSettingsStore returns a SettingsStore reading from namespace/moonrake-settings.
// A zero ttl disables caching; a negative ttl uses DefaultSettingsCacheTTL.
func NewSettingsStore(saClientset kubernetes.Interface, namespace string, ttl time.Duration) *SettingsStore {
	if namespace == "" {
		namespace = "moonrake"
	}
	if ttl < 0 {
		ttl = DefaultSettingsCacheTTL
	}
	return &SettingsStore{
		saClientset: saClientset,
		namespace:   namespace,
		ttl:         ttl,
		now:         time.Now,
	}
}

// GetAuthMode returns the active Kubernetes user auth mode. A missing ConfigMap
// or unset key defaults to AuthModeImpersonation.
func (s *SettingsStore) GetAuthMode(ctx context.Context) (AuthMode, error) {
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

	cm, err := s.saClientset.CoreV1().ConfigMaps(s.namespace).Get(ctx, SettingsConfigMapName, metav1.GetOptions{})
	mode := AuthModeImpersonation
	if err != nil {
		if !apierrors.IsNotFound(err) {
			return AuthModeImpersonation, fmt.Errorf("get %s/%s: %w", s.namespace, SettingsConfigMapName, err)
		}
	} else {
		raw := AuthMode(strings.TrimSpace(cm.Data[SettingsKeyKubeAuthMode]))
		if raw.Valid() {
			mode = raw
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
// signed-in admin's Kubernetes client) and refreshes the local cache immediately.
func (s *SettingsStore) SetAuthMode(ctx context.Context, userCS kubernetes.Interface, mode AuthMode) error {
	if s == nil {
		return errors.New("kube: settings store is nil")
	}
	if userCS == nil {
		return errors.New("kube: user clientset is nil")
	}
	if !mode.Valid() {
		return fmt.Errorf("kube: invalid auth mode %q", mode)
	}

	cms := userCS.CoreV1().ConfigMaps(s.namespace)
	existing, err := cms.Get(ctx, SettingsConfigMapName, metav1.GetOptions{})
	switch {
	case apierrors.IsNotFound(err):
		cm := &corev1.ConfigMap{
			ObjectMeta: metav1.ObjectMeta{
				Name:      SettingsConfigMapName,
				Namespace: s.namespace,
				Labels: map[string]string{
					"app.kubernetes.io/managed-by": "moonrake",
				},
			},
			Data: map[string]string{
				SettingsKeyKubeAuthMode: string(mode),
			},
		}
		if _, err := cms.Create(ctx, cm, metav1.CreateOptions{}); err != nil {
			return err
		}
	case err != nil:
		return err
	default:
		updated := existing.DeepCopy()
		if updated.Data == nil {
			updated.Data = make(map[string]string)
		}
		updated.Data[SettingsKeyKubeAuthMode] = string(mode)
		if _, err := cms.Update(ctx, updated, metav1.UpdateOptions{}); err != nil {
			return err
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
