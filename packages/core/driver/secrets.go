package driver

import (
	"context"
	"fmt"
	"strings"

	"github.com/moonrakeproject/moonrake/packages/core/spec"
)

// DefaultSecretStoreName identifies the built-in default secret store in AAD
// bindings and store routing when no explicit store is specified.
const DefaultSecretStoreName = "default"

// SecretScope identifies the ownership and resolution boundary of a flat
// key-value secret bucket.
type SecretScope struct {
	Level       ScopeLevel `json:"level"`
	Store       string     `json:"store,omitempty"`
	Project     string     `json:"project,omitempty"`
	Environment string     `json:"environment,omitempty"`
	Instance    string     `json:"instance,omitempty"`
}

// ProjectSecretScope constructs a Project-scoped SecretScope.
func ProjectSecretScope(project string) SecretScope {
	return SecretScope{Level: ScopeProject, Project: project}
}

// EnvSecretScope constructs an Environment-scoped SecretScope.
func EnvSecretScope(project, env string) SecretScope {
	return SecretScope{Level: ScopeEnvironment, Project: project, Environment: env}
}

// InstanceSecretScope constructs an Instance-scoped SecretScope.
func InstanceSecretScope(project, env, instance string) SecretScope {
	return SecretScope{Level: ScopeInstance, Project: project, Environment: env, Instance: instance}
}

// StoreSecretScope constructs a cluster/shared SecretStore-scoped SecretScope.
func StoreSecretScope(store string) SecretScope {
	return SecretScope{Level: ScopeStore, Store: store}
}

// EffectiveStore returns s.Store or DefaultSecretStoreName when unset.
func (s SecretScope) EffectiveStore() string {
	if s.Store == "" {
		return DefaultSecretStoreName
	}
	return s.Store
}

func validScopeSegment(v string) bool {
	return v != "" && !strings.ContainsAny(v, "/:\\ \t\r\n") && v != "." && v != ".."
}

// Validate checks that s has a valid Level and required non-traversing segments.
func (s SecretScope) Validate() error {
	if s.Store != "" && !validScopeSegment(s.Store) {
		return fmt.Errorf("%w: invalid secret store %q", ErrInvalid, s.Store)
	}
	switch s.Level {
	case ScopeStore:
		if !validScopeSegment(s.Store) {
			return fmt.Errorf("%w: store scope requires valid store name", ErrInvalid)
		}
		if s.Project != "" || s.Environment != "" || s.Instance != "" {
			return fmt.Errorf("%w: store scope must not set project, environment, or instance", ErrInvalid)
		}
	case ScopeProject:
		if !validScopeSegment(s.Project) {
			return fmt.Errorf("%w: project scope requires valid project name", ErrInvalid)
		}
		if s.Environment != "" || s.Instance != "" {
			return fmt.Errorf("%w: project scope must not set environment or instance", ErrInvalid)
		}
	case ScopeEnvironment:
		if !validScopeSegment(s.Project) || !validScopeSegment(s.Environment) {
			return fmt.Errorf("%w: environment scope requires valid project and environment", ErrInvalid)
		}
		if s.Instance != "" {
			return fmt.Errorf("%w: environment scope must not set instance", ErrInvalid)
		}
	case ScopeInstance:
		if !validScopeSegment(s.Project) || !validScopeSegment(s.Environment) || !validScopeSegment(s.Instance) {
			return fmt.Errorf("%w: instance scope requires valid project, environment, and instance", ErrInvalid)
		}
	default:
		return fmt.Errorf("%w: unsupported secret scope level %q", ErrInvalid, s.Level)
	}
	return nil
}

// AuthScope converts a SecretScope into the RBAC Scope used by Authorizer.
func (s SecretScope) AuthScope() Scope {
	switch s.Level {
	case ScopeStore:
		return Scope{Level: ScopeCluster}
	case ScopeProject:
		return Scope{Level: ScopeProject, Project: s.Project}
	case ScopeEnvironment, ScopeInstance:
		return Scope{Level: ScopeEnvironment, Project: s.Project, Environment: s.Environment}
	default:
		return Scope{}
	}
}

// AAD returns the canonical Additional Authenticated Data binding a sealed
// ciphertext cryptographically to this exact store, scope, and key name.
func (s SecretScope) AAD(key string) string {
	store := s.EffectiveStore()
	switch s.Level {
	case ScopeStore:
		return fmt.Sprintf("v1/store/%s/%s", store, key)
	case ScopeProject:
		return fmt.Sprintf("v1/%s/project/%s/%s", store, s.Project, key)
	case ScopeEnvironment:
		return fmt.Sprintf("v1/%s/env/%s/%s/%s", store, s.Project, s.Environment, key)
	case ScopeInstance:
		return fmt.Sprintf("v1/%s/instance/%s/%s/%s/%s", store, s.Project, s.Environment, s.Instance, key)
	default:
		return ""
	}
}

// Path returns a canonical slash-separated path for path-based external stores
// (for example HashiCorp Vault KV or AWS SSM Parameter Store).
func (s SecretScope) Path() string {
	switch s.Level {
	case ScopeStore:
		return fmt.Sprintf("stores/%s", s.Store)
	case ScopeProject:
		return fmt.Sprintf("projects/%s", s.Project)
	case ScopeEnvironment:
		return fmt.Sprintf("projects/%s/environments/%s", s.Project, s.Environment)
	case ScopeInstance:
		return fmt.Sprintf("projects/%s/environments/%s/instances/%s", s.Project, s.Environment, s.Instance)
	default:
		return ""
	}
}

// SecretStoreCapabilities describes what operations a secret backend supports.
type SecretStoreCapabilities struct {
	Writable      bool `json:"writable"`
	ClientSealing bool `json:"clientSealing"`
	ExternalPaths bool `json:"externalPaths"`
}

// SecretStore is the write-only control-plane contract for user secrets.
// Implementations are structurally incapable of returning plaintext values.
type SecretStore interface {
	Capabilities(ctx context.Context, scope SecretScope) (SecretStoreCapabilities, error)
	ListKeys(ctx context.Context, scope SecretScope) ([]spec.SecretKeyMeta, error)
	SetKeys(ctx context.Context, scope SecretScope, values map[string]string) error
	DeleteKeys(ctx context.Context, scope SecretScope, keys []string) error
}

// SealedSecretStore is an optional capability for stores that expose a public
// key so clients can encrypt secret values end-to-end before sending them to
// the control plane.
type SealedSecretStore interface {
	GetPublicKey(ctx context.Context, scope SecretScope) (spec.SealingKey, error)
	SetSealedKeys(ctx context.Context, scope SecretScope, sealed map[string]string) error
}

// SecretStoreConfigStore manages cluster-scoped SecretStore resources.
type SecretStoreConfigStore interface {
	Get(ctx context.Context, name string) (spec.SecretStore, error)
	List(ctx context.Context) ([]spec.SecretStore, error)
	Create(ctx context.Context, store spec.SecretStore) (spec.SecretStore, error)
	Update(ctx context.Context, store spec.SecretStore) (spec.SecretStore, error)
	UpdateStatus(ctx context.Context, store spec.SecretStore) (spec.SecretStore, error)
	Delete(ctx context.Context, name string) error
	Watch(ctx context.Context) (<-chan WatchEvent[spec.SecretStore], error)
}

// SystemSecretStore manages platform-internal secrets (component outputs,
// plugin tokens, webhook HMAC keys, and system session keys), isolated from
// user-managed secret stores.
type SystemSecretStore interface {
	GetComponentOutputs(ctx context.Context, project, env, component string) (map[string][]byte, error)
	GetPluginToken(ctx context.Context, plugin string) (string, error)
	GetWebhookSecret(ctx context.Context, project string, ref spec.SecretKeyRef) ([]byte, error)
	LoadOrCreateSystemSecret(ctx context.Context, name string, generate func() (map[string][]byte, error)) (map[string][]byte, error)
}
