// Package spec defines Moonrake's canonical, runtime-agnostic domain models.
package spec

import (
	"context"
	"time"
)

// Well-known identity subjects and groups used by Moonrake authentication.
const (
	// GroupAuthenticated is attached to every logged-in identity.
	GroupAuthenticated = "moonrake:authenticated"
	// GroupAdmins is the group of the built-in admin account.
	GroupAdmins = "moonrake:admins"
	// AdminUser is the username of the built-in admin account.
	AdminUser = "moonrake:admin"
)

// Identity represents the authenticated actor making a request.
type Identity struct {
	User   string   `json:"user"`
	Groups []string `json:"groups,omitempty"`
	Name   string   `json:"name,omitempty"`
	Email  string   `json:"email,omitempty"`
	// Method is how the identity authenticated (for example "admin" or "oidc").
	Method string `json:"method,omitempty"`
}

type identityContextKey struct{}
type bearerTokenContextKey struct{}

// WithIdentity returns a child context carrying id.
func WithIdentity(ctx context.Context, id Identity) context.Context {
	return context.WithValue(ctx, identityContextKey{}, id)
}

// IdentityFromContext returns the authenticated Identity attached to ctx, if any.
func IdentityFromContext(ctx context.Context) (Identity, bool) {
	id, ok := ctx.Value(identityContextKey{}).(Identity)
	return id, ok
}

// WithoutIdentity returns a child context with any attached user Identity and
// bearer token cleared. Use for trusted platform-internal reads after route
// authorization has already succeeded.
func WithoutIdentity(ctx context.Context) context.Context {
	ctx = context.WithValue(ctx, identityContextKey{}, nil)
	return context.WithValue(ctx, bearerTokenContextKey{}, nil)
}

// WithBearerToken returns a child context carrying an opaque bearer credential
// (for example an OIDC ID token). Tokens are kept off Identity so Identity
// remains safe to log and hash in authorization caches.
func WithBearerToken(ctx context.Context, token string) context.Context {
	return context.WithValue(ctx, bearerTokenContextKey{}, token)
}

// BearerTokenFromContext returns the opaque bearer token attached to ctx, if any.
func BearerTokenFromContext(ctx context.Context) (string, bool) {
	tok, ok := ctx.Value(bearerTokenContextKey{}).(string)
	if !ok || tok == "" {
		return "", false
	}
	return tok, true
}

// Condition statuses.
const (
	ConditionTrue    = "True"
	ConditionFalse   = "False"
	ConditionUnknown = "Unknown"
)

// Condition types shared across Moonrake resources.
const (
	ConditionReady               = "Ready"
	ConditionSourceReady         = "SourceReady"
	ConditionAvailable           = "Available"
	ConditionAPICompatible       = "ApiCompatible"
	ConditionPermissionsApproved = "PermissionsApproved"
	ConditionDependentsClear     = "DependentsClear"
	ConditionSecretsReady        = "SecretsReady"
)

// Condition reports a single status condition on a Moonrake resource.
type Condition struct {
	Type               string    `json:"type"`
	Status             string    `json:"status"`
	Reason             string    `json:"reason,omitempty"`
	Message            string    `json:"message,omitempty"`
	ObservedGeneration int64     `json:"observedGeneration,omitempty"`
	LastTransitionTime time.Time `json:"lastTransitionTime,omitempty"`
}

// ComponentOutput names a value an Instance publishes for other Components.
type ComponentOutput string

// Standard component outputs.
const (
	OutputHost        ComponentOutput = "host"
	OutputPort        ComponentOutput = "port"
	OutputInternalURL ComponentOutput = "internalUrl"
	OutputURL         ComponentOutput = "url"
)

// ComponentRef points at an output published by another Component in the same Project.
type ComponentRef struct {
	Name   string          `json:"name"`
	Output ComponentOutput `json:"output"`
}

// SecretKeyRef points at a single key in a scoped secret store or a named
// external/plugin Secret (for example <component>-outputs).
type SecretKeyRef struct {
	Key   string `json:"key"`
	Name  string `json:"name,omitempty"`
	Scope string `json:"scope,omitempty"`
	Store string `json:"store,omitempty"`
}

// SecretKeyMeta describes one secret key without exposing its value.
type SecretKeyMeta struct {
	Key       string    `json:"key"`
	UpdatedAt time.Time `json:"updatedAt,omitempty"`
}

// SealingKey is the public half of a store's asymmetric sealing keypair.
type SealingKey struct {
	KeyID     string `json:"keyId"`
	Algorithm string `json:"algorithm"`
	PublicKey string `json:"publicKey"`
}

// SecretStoreConfig identifies a configured secret backend passed to runtime binders.
type SecretStoreConfig struct {
	Name     string `json:"name"`
	Provider string `json:"provider"`
	Delivery string `json:"delivery,omitempty"`
	Writable bool   `json:"writable,omitempty"`
	Config   []byte `json:"config,omitempty"`
}

// EnvVarSource reads an environment variable from another Component or a Secret.
type EnvVarSource struct {
	ComponentRef *ComponentRef `json:"componentRef,omitempty"`
	SecretRef    *SecretKeyRef `json:"secretRef,omitempty"`
}

// EnvVar is a named environment variable with either a literal Value or a ValueFrom reference.
type EnvVar struct {
	Name      string        `json:"name"`
	Value     *string       `json:"value,omitempty"`
	ValueFrom *EnvVarSource `json:"valueFrom,omitempty"`
}

// VarRef identifies a ${{ <component>.<output> }} cross-component variable reference.
type VarRef struct {
	Component string `json:"component"`
	Output    string `json:"output"`
}

// Resources sets CPU and memory allocations per replica (e.g. "250m", "256Mi").
type Resources struct {
	CPU    string `json:"cpu,omitempty"`
	Memory string `json:"memory,omitempty"`
}

// Position records a 2D canvas coordinate for a resource in the UI.
type Position struct {
	X float64 `json:"x"`
	Y float64 `json:"y"`
}

// LocalObjectRef names a resource in the local/platform scope.
type LocalObjectRef struct {
	Name string `json:"name"`
}

// RegistryScope describes whether a container registry credential is scoped to
// a single Project or shared cluster-wide.
type RegistryScope string

// Registry scopes.
const (
	RegistryScopeProject RegistryScope = "Project"
	RegistryScopeCluster RegistryScope = "Cluster"
)

// PullSecretRef names a container registry credential.
type PullSecretRef struct {
	Name  string        `json:"name"`
	Scope RegistryScope `json:"scope,omitempty"`
}
