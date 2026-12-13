package driver

import (
	"context"

	"github.com/moonrakeproject/moonrake/packages/core/spec"
)

// WatchEventType identifies the kind of state change emitted on a watch stream.
type WatchEventType string

const (
	WatchAdded    WatchEventType = "ADDED"
	WatchModified WatchEventType = "MODIFIED"
	WatchDeleted  WatchEventType = "DELETED"
)

// WatchEvent is a single state change emitted by a resource store watch stream.
type WatchEvent[T any] struct {
	Type   WatchEventType
	Object T
}

// State is the canonical persistence and watch contract for Moonrake.
// Implementations include state/crd (Kubernetes CRDs) and future SQLite/Postgres
// state stores. Every method receives ctx carrying the authenticated spec.Identity.
type State interface {
	Projects() ProjectStore
	Environments() EnvironmentStore
	Components() ComponentStore
	Instances() InstanceStore
	Plugins() PluginStore
	Tasks() TaskStore
	Changesets() ChangesetStore

	Secrets() SecretStore
	Registries() RegistryStore
	Access() Authorizer
}

// ProjectStore manages cluster-scoped Projects.
type ProjectStore interface {
	Get(ctx context.Context, name string) (spec.Project, error)
	List(ctx context.Context) ([]spec.Project, error)
	Create(ctx context.Context, project spec.Project) (spec.Project, error)
	Update(ctx context.Context, project spec.Project) (spec.Project, error)
	UpdateStatus(ctx context.Context, project spec.Project) (spec.Project, error)
	Delete(ctx context.Context, name string) error
	Watch(ctx context.Context) (<-chan WatchEvent[spec.Project], error)
}

// EnvironmentStore manages Project-scoped Environments.
type EnvironmentStore interface {
	Get(ctx context.Context, project, name string) (spec.Environment, error)
	List(ctx context.Context, project string) ([]spec.Environment, error)
	Create(ctx context.Context, env spec.Environment) (spec.Environment, error)
	Update(ctx context.Context, env spec.Environment) (spec.Environment, error)
	UpdateStatus(ctx context.Context, env spec.Environment) (spec.Environment, error)
	Delete(ctx context.Context, project, name string) error
	Watch(ctx context.Context, project string) (<-chan WatchEvent[spec.Environment], error)
}

// ComponentStore manages Project-scoped Components.
type ComponentStore interface {
	Get(ctx context.Context, project, name string) (spec.Component, error)
	List(ctx context.Context, project string) ([]spec.Component, error)
	Create(ctx context.Context, comp spec.Component) (spec.Component, error)
	Update(ctx context.Context, comp spec.Component) (spec.Component, error)
	UpdateStatus(ctx context.Context, comp spec.Component) (spec.Component, error)
	Delete(ctx context.Context, project, name string) error
	Watch(ctx context.Context, project string) (<-chan WatchEvent[spec.Component], error)
}

// InstanceStore manages Environment-scoped Instances.
type InstanceStore interface {
	Get(ctx context.Context, project, env, name string) (spec.Instance, error)
	List(ctx context.Context, project, env string) ([]spec.Instance, error)
	Create(ctx context.Context, inst spec.Instance) (spec.Instance, error)
	Update(ctx context.Context, inst spec.Instance) (spec.Instance, error)
	UpdateStatus(ctx context.Context, inst spec.Instance) (spec.Instance, error)
	Delete(ctx context.Context, project, env, name string) error
	Watch(ctx context.Context, project, env string) (<-chan WatchEvent[spec.Instance], error)
}

// PluginStore manages cluster-scoped Plugins.
type PluginStore interface {
	Get(ctx context.Context, name string) (spec.Plugin, error)
	List(ctx context.Context) ([]spec.Plugin, error)
	Create(ctx context.Context, plugin spec.Plugin) (spec.Plugin, error)
	Update(ctx context.Context, plugin spec.Plugin) (spec.Plugin, error)
	UpdateStatus(ctx context.Context, plugin spec.Plugin) (spec.Plugin, error)
	Delete(ctx context.Context, name string) error
	Watch(ctx context.Context) (<-chan WatchEvent[spec.Plugin], error)
}

// TaskStore manages Environment-scoped one-shot Tasks.
type TaskStore interface {
	Get(ctx context.Context, project, env, name string) (spec.Task, error)
	List(ctx context.Context, project, env string) ([]spec.Task, error)
	Create(ctx context.Context, task spec.Task) (spec.Task, error)
	UpdateStatus(ctx context.Context, task spec.Task) (spec.Task, error)
	Delete(ctx context.Context, project, env, name string) error
	Watch(ctx context.Context, project, env string) (<-chan WatchEvent[spec.Task], error)
}

// ChangesetStore manages staged per-environment edits prior to deploy.
type ChangesetStore interface {
	Get(ctx context.Context, project, env string) (spec.Changeset, error)
	// Upsert creates or updates the pending Changeset for an environment.
	// stagedSecrets maps <secretName> -> map[key]value:
	//   - If stagedSecrets == nil, any existing companion Secret is left untouched.
	//   - If stagedSecrets is non-nil (including an empty map), the companion Secret
	//     is synced to contain ONLY keys present in stagedSecrets (and deleted if empty).
	Upsert(ctx context.Context, changeset spec.Changeset, stagedSecrets map[string]map[string]string) (spec.Changeset, error)
	GetStagedSecrets(ctx context.Context, project, env string) (map[string]map[string]string, error)
	Delete(ctx context.Context, project, env string) error
	Watch(ctx context.Context, project, env string) (<-chan WatchEvent[spec.Changeset], error)
}

// SecretStore manages environment secrets, resolved component outputs, plugin
// shared tokens, and platform system secrets.
type SecretStore interface {
	Get(ctx context.Context, project, env, name string) (spec.Secret, error)
	List(ctx context.Context, project, env string) ([]spec.Secret, error)
	Upsert(ctx context.Context, secret spec.Secret) (spec.Secret, error)
	Delete(ctx context.Context, project, env, name string) error

	GetComponentOutputs(ctx context.Context, project, env, component string) (map[string][]byte, error)
	GetPluginToken(ctx context.Context, plugin string) (string, error)
	LoadOrCreateSystemSecret(ctx context.Context, name string, generate func() (map[string][]byte, error)) (map[string][]byte, error)
}

// RegistryStore manages cluster-shared and project-scoped container registry credentials.
type RegistryStore interface {
	GetCluster(ctx context.Context, name string) (spec.Registry, error)
	ListCluster(ctx context.Context) ([]spec.Registry, error)
	UpsertCluster(ctx context.Context, reg spec.Registry) (spec.Registry, error)
	DeleteCluster(ctx context.Context, name string) error

	GetProject(ctx context.Context, project, name string) (spec.Registry, error)
	ListProject(ctx context.Context, project string) ([]spec.Registry, error)
	UpsertProject(ctx context.Context, project string, reg spec.Registry) (spec.Registry, error)
	DeleteProject(ctx context.Context, project, name string) error
}
