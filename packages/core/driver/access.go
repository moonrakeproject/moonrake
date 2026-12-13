package driver

import (
	"context"

	"github.com/moonrakeproject/moonrake/packages/core/spec"
)

// ScopeLevel identifies the authorization boundary of a Permission or RoleBinding.
type ScopeLevel string

const (
	ScopeCluster     ScopeLevel = "cluster"
	ScopeProject     ScopeLevel = "project"
	ScopeEnvironment ScopeLevel = "environment"
	ScopeInstance    ScopeLevel = "instance"
	ScopeStore       ScopeLevel = "store"
)

// Scope identifies the cluster, project, or environment a permission check or
// role binding applies to.
type Scope struct {
	Level       ScopeLevel `json:"level"`
	Project     string     `json:"project,omitempty"`
	Environment string     `json:"environment,omitempty"`
}

// Permission represents a semantic Moonrake capability check independent of
// Kubernetes RBAC verbs or API groups.
type Permission struct {
	// Action is a canonical action name from package rbac (for example
	// "projects.create", "instances.deploy", "logs.read", or
	// "plugin.<name>.<action>").
	Action   string `json:"action"`
	Scope    Scope  `json:"scope"`
	Resource string `json:"resource,omitempty"`
}

// Authorizer evaluates semantic Moonrake permissions and manages role bindings.
type Authorizer interface {
	Can(ctx context.Context, perm Permission) (bool, error)
	CanBatch(ctx context.Context, perms []Permission) ([]bool, error)

	ListBindings(ctx context.Context, scope Scope) ([]spec.RoleBinding, error)
	CreateBinding(ctx context.Context, scope Scope, b spec.RoleBinding) (spec.RoleBinding, error)
	DeleteBinding(ctx context.Context, scope Scope, name string) error
}
