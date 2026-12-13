package spec

import (
	"encoding/json"
	"time"
)

// ProjectPhase summarizes the lifecycle state of a Project.
type ProjectPhase string

// Project phases.
const (
	ProjectPending     ProjectPhase = "Pending"
	ProjectActive      ProjectPhase = "Active"
	ProjectTerminating ProjectPhase = "Terminating"
)

// ProjectSpec is the desired state of a Project.
type ProjectSpec struct {
	DisplayName string   `json:"displayName,omitempty"`
	Variables   []EnvVar `json:"variables,omitempty"`
}

// ProjectStatus is the observed state of a Project.
type ProjectStatus struct {
	Namespace          string       `json:"namespace,omitempty"`
	Phase              ProjectPhase `json:"phase,omitempty"`
	Environments       []string     `json:"environments,omitempty"`
	Conditions         []Condition  `json:"conditions,omitempty"`
	ObservedGeneration int64        `json:"observedGeneration,omitempty"`
}

// Project groups Environments and Components.
type Project struct {
	Name            string            `json:"name"`
	Labels          map[string]string `json:"labels,omitempty"`
	Annotations     map[string]string `json:"annotations,omitempty"`
	Generation      int64             `json:"generation,omitempty"`
	ResourceVersion string            `json:"resourceVersion,omitempty"`
	CreatedAt       time.Time         `json:"createdAt,omitempty"`
	Spec            ProjectSpec       `json:"spec,omitempty"`
	Status          ProjectStatus     `json:"status,omitempty"`
}

// EnvironmentPhase summarizes the lifecycle state of an Environment.
type EnvironmentPhase string

// Environment phases.
const (
	EnvironmentPending     EnvironmentPhase = "Pending"
	EnvironmentActive      EnvironmentPhase = "Active"
	EnvironmentTerminating EnvironmentPhase = "Terminating"
)

// EnvironmentSpec is the desired state of an Environment.
type EnvironmentSpec struct {
	DisplayName string   `json:"displayName,omitempty"`
	Variables   []EnvVar `json:"variables,omitempty"`
}

// EnvironmentStatus is the observed state of an Environment.
type EnvironmentStatus struct {
	Namespace          string           `json:"namespace,omitempty"`
	Phase              EnvironmentPhase `json:"phase,omitempty"`
	Conditions         []Condition      `json:"conditions,omitempty"`
	ObservedGeneration int64            `json:"observedGeneration,omitempty"`
}

// Environment is one isolated copy of a Project (for example staging or production).
type Environment struct {
	Name            string            `json:"name"`
	Project         string            `json:"project"`
	Labels          map[string]string `json:"labels,omitempty"`
	Annotations     map[string]string `json:"annotations,omitempty"`
	Generation      int64             `json:"generation,omitempty"`
	ResourceVersion string            `json:"resourceVersion,omitempty"`
	CreatedAt       time.Time         `json:"createdAt,omitempty"`
	Spec            EnvironmentSpec   `json:"spec,omitempty"`
	Status          EnvironmentStatus `json:"status,omitempty"`
}

// SourceType identifies where a legacy Component's code and image come from.
type SourceType string

// SourceGitHub is a GitHub repository whose workflow pushes container images.
const SourceGitHub SourceType = "github"

// TriggerType identifies what triggers redeploys for a legacy Component.
type TriggerType string

// TriggerGitHubWebhook redeploys on signed GitHub webhooks.
const TriggerGitHubWebhook TriggerType = "githubWebhook"

// WebhookEvent is a GitHub webhook event that triggers a deploy.
type WebhookEvent string

// Supported GitHub webhook events.
const (
	EventRegistryPackage WebhookEvent = "registry_package"
	EventWorkflowRun     WebhookEvent = "workflow_run"
)

// TriggerConfig configures a githubWebhook trigger.
type TriggerConfig struct {
	Events    []WebhookEvent `json:"events,omitempty"`
	SecretRef SecretKeyRef   `json:"secretRef"`
}

// Trigger redeploys tracking instances when a new image is published.
type Trigger struct {
	Type   TriggerType   `json:"type"`
	Config TriggerConfig `json:"config"`
}

// SourceConfig configures a GitHub container image source.
type SourceConfig struct {
	Repo       string         `json:"repo"`
	Image      string         `json:"image"`
	Tag        string         `json:"tag,omitempty"`
	PullSecret *PullSecretRef `json:"pullSecret,omitempty"`
}

// Source describes where a legacy Component's image comes from.
type Source struct {
	Type    SourceType   `json:"type"`
	Config  SourceConfig `json:"config"`
	Trigger *Trigger     `json:"trigger,omitempty"`
}

// HealthCheck configures HTTP readiness and liveness probes for a legacy Component.
type HealthCheck struct {
	Path string `json:"path"`
	Port *int32 `json:"port,omitempty"`
}

// ComponentSpec is the desired state of a Component.
type ComponentSpec struct {
	DisplayName   string          `json:"displayName,omitempty"`
	Plugin        string          `json:"plugin,omitempty"`
	ComponentType string          `json:"componentType,omitempty"`
	Provider      string          `json:"provider,omitempty"`
	SchemaVersion int32           `json:"schemaVersion,omitempty"`
	Settings      json.RawMessage `json:"settings,omitempty"`
	Source        *Source         `json:"source,omitempty"`
	Port          int32           `json:"port,omitempty"`
	HealthCheck   *HealthCheck    `json:"healthCheck,omitempty"`
	Replicas      *int32          `json:"replicas,omitempty"`
	Resources     *Resources      `json:"resources,omitempty"`
	Env           []EnvVar        `json:"env,omitempty"`
	Position      *Position       `json:"position,omitempty"`
}

// ComponentStatus is the observed state of a Component.
type ComponentStatus struct {
	Instances          []string    `json:"instances,omitempty"`
	Conditions         []Condition `json:"conditions,omitempty"`
	ObservedGeneration int64       `json:"observedGeneration,omitempty"`
}

// Component defines a workload template once per Project.
type Component struct {
	Name            string            `json:"name"`
	Project         string            `json:"project"`
	Labels          map[string]string `json:"labels,omitempty"`
	Annotations     map[string]string `json:"annotations,omitempty"`
	Generation      int64             `json:"generation,omitempty"`
	ResourceVersion string            `json:"resourceVersion,omitempty"`
	CreatedAt       time.Time         `json:"createdAt,omitempty"`
	Spec            ComponentSpec     `json:"spec"`
	Status          ComponentStatus   `json:"status,omitempty"`
}

// ReleaseType says how a legacy Instance selects its container image.
type ReleaseType string

const (
	// ReleaseTrack follows a mutable tag and redeploys on webhooks.
	ReleaseTrack ReleaseType = "track"
	// ReleasePin runs one exact digest and ignores webhooks.
	ReleasePin ReleaseType = "pin"
)

// ReleaseConfig holds the tracked tag or pinned digest for a Release.
type ReleaseConfig struct {
	Tag    string `json:"tag,omitempty"`
	Digest string `json:"digest,omitempty"`
}

// Release describes which image version an Instance runs.
type Release struct {
	Type   ReleaseType    `json:"type"`
	Config *ReleaseConfig `json:"config,omitempty"`
}

// InstanceSpec is the desired state of an Instance in one Environment.
type InstanceSpec struct {
	Component     string          `json:"component"`
	Provider      string          `json:"provider,omitempty"`
	Release       *Release        `json:"release,omitempty"`
	SchemaVersion int32           `json:"schemaVersion,omitempty"`
	Settings      json.RawMessage `json:"settings,omitempty"`
	Replicas      *int32          `json:"replicas,omitempty"`
	Resources     *Resources      `json:"resources,omitempty"`
	Env           []EnvVar        `json:"env,omitempty"`
	Domains       []string        `json:"domains,omitempty"`
}

// InstancePhase summarizes the lifecycle state of an Instance.
type InstancePhase string

// Instance phases.
const (
	PhasePending   InstancePhase = "Pending"
	PhaseDeploying InstancePhase = "Deploying"
	PhaseRunning   InstancePhase = "Running"
	PhaseFailed    InstancePhase = "Failed"
)

// Outputs holds standard outputs for legacy app Instances.
type Outputs struct {
	Host        string `json:"host,omitempty"`
	Port        int32  `json:"port,omitempty"`
	InternalURL string `json:"internalUrl,omitempty"`
	URL         string `json:"url,omitempty"`
}

// OutputValue holds one output published by a plugin-backed Instance.
// Sensitive outputs have Sensitive=true and an empty Value; their actual value
// is stored in the Secret store.
type OutputValue struct {
	Value     string `json:"value,omitempty"`
	Sensitive bool   `json:"sensitive,omitempty"`
}

// InstanceRevisionSummary records a historical revision snapshot for an Instance.
type InstanceRevisionSummary struct {
	Revision  int32           `json:"revision"`
	Image     string          `json:"image,omitempty"`
	Settings  json.RawMessage `json:"settings,omitempty"`
	CreatedAt time.Time       `json:"createdAt"`
}

// InstanceStatus is the observed state of an Instance.
type InstanceStatus struct {
	Digest              string                    `json:"digest,omitempty"`
	Image               string                    `json:"image,omitempty"`
	Phase               InstancePhase             `json:"phase,omitempty"`
	Provider            string                    `json:"provider,omitempty"`
	URL                 string                    `json:"url,omitempty"`
	ReadyReplicas       int32                     `json:"readyReplicas,omitempty"`
	LastDeployedAt      *time.Time                `json:"lastDeployedAt,omitempty"`
	LastResolvedRequest string                    `json:"lastResolvedRequest,omitempty"`
	Outputs             *Outputs                  `json:"outputs,omitempty"`
	ComponentOutputs    map[string]OutputValue    `json:"componentOutputs,omitempty"`
	Runtime             *WorkloadStatus           `json:"runtime,omitempty"`
	Revisions           []InstanceRevisionSummary `json:"revisions,omitempty"`
	Conditions          []Condition               `json:"conditions,omitempty"`
	ObservedGeneration  int64                     `json:"observedGeneration,omitempty"`
}

// Instance is a Component running inside one Environment.
type Instance struct {
	Name            string            `json:"name"`
	Project         string            `json:"project"`
	Environment     string            `json:"environment"`
	Labels          map[string]string `json:"labels,omitempty"`
	Annotations     map[string]string `json:"annotations,omitempty"`
	Generation      int64             `json:"generation,omitempty"`
	ResourceVersion string            `json:"resourceVersion,omitempty"`
	CreatedAt       time.Time         `json:"createdAt,omitempty"`
	Spec            InstanceSpec      `json:"spec"`
	Status          InstanceStatus    `json:"status,omitempty"`
}

// PluginScopeType controls which Projects a Plugin is available to.
type PluginScopeType string

// Plugin scope types.
const (
	PluginScopeCluster  PluginScopeType = "Cluster"
	PluginScopeProjects PluginScopeType = "Projects"
)

// PluginScope configures which Projects may use a Plugin.
type PluginScope struct {
	Type     PluginScopeType `json:"type,omitempty"`
	Projects []string        `json:"projects,omitempty"`
}

// PluginCapability names a platform capability granted to a Plugin through the
// Moonrake platform API.
type PluginCapability string

// Supported plugin capabilities.
const (
	PluginCapabilityComponentRead  PluginCapability = "component:read"
	PluginCapabilityComponentWrite PluginCapability = "component:write"
	PluginCapabilityJobsRun        PluginCapability = "jobs:run"
)

// PluginActionRole is the minimum built-in Moonrake role that inherits a plugin action.
type PluginActionRole string

// Supported plugin action roles.
const (
	PluginActionRoleViewer   PluginActionRole = "viewer"
	PluginActionRoleDeployer PluginActionRole = "deployer"
	PluginActionRoleEditor   PluginActionRole = "editor"
	PluginActionRoleAdmin    PluginActionRole = "admin"
)

// PluginPhase summarizes the lifecycle state of a Plugin.
type PluginPhase string

// Plugin phases.
const (
	PluginPhasePending         PluginPhase = "Pending"
	PluginPhasePendingApproval PluginPhase = "PendingApproval"
	PluginPhaseIncompatible    PluginPhase = "Incompatible"
	PluginPhaseInstalling      PluginPhase = "Installing"
	PluginPhaseReady           PluginPhase = "Ready"
	PluginPhaseDegraded        PluginPhase = "Degraded"
	PluginPhaseRemoving        PluginPhase = "Removing"
	PluginPhaseFailed          PluginPhase = "Failed"
)

// PluginOutputSummary describes one output a plugin component type publishes.
type PluginOutputSummary struct {
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
	Sensitive   bool   `json:"sensitive,omitempty"`
}

// PluginProviderSummary summarizes one provisioning option declared by a
// plugin component type and whether it is available on the current runtime.
type PluginProviderSummary struct {
	ID                string `json:"id"`
	DisplayName       string `json:"displayName,omitempty"`
	Description       string `json:"description,omitempty"`
	Runtime           string `json:"runtime,omitempty"`
	Available         bool   `json:"available"`
	UnavailableReason string `json:"unavailableReason,omitempty"`
}

// PluginComponentTypeSummary summarizes a component type contributed by a Plugin.
type PluginComponentTypeSummary struct {
	ID                string                  `json:"id"`
	DisplayName       string                  `json:"displayName,omitempty"`
	Icon              string                  `json:"icon,omitempty"`
	Description       string                  `json:"description,omitempty"`
	SchemaVersion     int32                   `json:"schemaVersion,omitempty"`
	CoreResource      string                  `json:"coreResource,omitempty"`
	SupportedRuntimes []string                `json:"supportedRuntimes,omitempty"`
	Providers         []PluginProviderSummary `json:"providers,omitempty"`
	Outputs           []PluginOutputSummary   `json:"outputs,omitempty"`
}

// PluginPanelSummary summarizes a UI panel contributed by a Plugin.
type PluginPanelSummary struct {
	ID             string   `json:"id"`
	Title          string   `json:"title,omitempty"`
	Icon           string   `json:"icon,omitempty"`
	ComponentTypes []string `json:"componentTypes,omitempty"`
}

// PluginActionSummary summarizes an action exposed by a Plugin backend.
type PluginActionSummary struct {
	ID             string           `json:"id"`
	DisplayName    string           `json:"displayName,omitempty"`
	Description    string           `json:"description,omitempty"`
	ComponentTypes []string         `json:"componentTypes,omitempty"`
	Role           PluginActionRole `json:"role,omitempty"`
	Mutating       bool             `json:"mutating,omitempty"`
	Streaming      bool             `json:"streaming,omitempty"`
}

// PluginSpec is the desired state of a Plugin.
type PluginSpec struct {
	Ref                        string              `json:"ref"`
	PullSecretRef              *LocalObjectRef     `json:"pullSecretRef,omitempty"`
	Scope                      PluginScope         `json:"scope,omitempty"`
	Enabled                    *bool               `json:"enabled,omitempty"`
	ApprovedCapabilities       []PluginCapability  `json:"approvedCapabilities,omitempty"`
	ApprovedRuntimePermissions map[string][]string `json:"approvedRuntimePermissions,omitempty"`
}

// PluginStatus is the observed state of a Plugin.
type PluginStatus struct {
	Phase                      PluginPhase                  `json:"phase,omitempty"`
	Version                    string                       `json:"version,omitempty"`
	DisplayName                string                       `json:"displayName,omitempty"`
	Description                string                       `json:"description,omitempty"`
	ResolvedDigest             string                       `json:"resolvedDigest,omitempty"`
	PluginAPIVersion           string                       `json:"pluginApiVersion,omitempty"`
	BackendEndpoint            string                       `json:"backendEndpoint,omitempty"`
	UIEntry                    string                       `json:"uiEntry,omitempty"`
	ComponentTypes             []PluginComponentTypeSummary `json:"componentTypes,omitempty"`
	Panels                     []PluginPanelSummary         `json:"panels,omitempty"`
	Actions                    []PluginActionSummary        `json:"actions,omitempty"`
	DeclaredCapabilities       []PluginCapability           `json:"declaredCapabilities,omitempty"`
	DeclaredRuntimePermissions map[string][]string          `json:"declaredRuntimePermissions,omitempty"`
	Conditions                 []Condition                  `json:"conditions,omitempty"`
	ObservedGeneration         int64                        `json:"observedGeneration,omitempty"`
}

// Plugin installs a Moonrake plugin from an OCI 1.1 artifact.
type Plugin struct {
	Name            string            `json:"name"`
	Labels          map[string]string `json:"labels,omitempty"`
	Annotations     map[string]string `json:"annotations,omitempty"`
	Generation      int64             `json:"generation,omitempty"`
	ResourceVersion string            `json:"resourceVersion,omitempty"`
	CreatedAt       time.Time         `json:"createdAt,omitempty"`
	Spec            PluginSpec        `json:"spec"`
	Status          PluginStatus      `json:"status,omitempty"`
}

// TaskPhase summarizes the execution state of a Task.
type TaskPhase string

// Task phases.
const (
	TaskPhasePending   TaskPhase = "Pending"
	TaskPhaseRunning   TaskPhase = "Running"
	TaskPhaseSucceeded TaskPhase = "Succeeded"
	TaskPhaseFailed    TaskPhase = "Failed"
)

// TaskSpec is the desired state of a one-shot Task.
type TaskSpec struct {
	Component               string            `json:"component"`
	Plugin                  string            `json:"plugin"`
	Image                   string            `json:"image"`
	Command                 []string          `json:"command,omitempty"`
	Args                    []string          `json:"args,omitempty"`
	Env                     map[string]string `json:"env,omitempty"`
	SecretEnv               map[string]string `json:"secretEnv,omitempty"`
	Labels                  map[string]string `json:"labels,omitempty"`
	TTLSecondsAfterFinished *int32            `json:"ttlSecondsAfterFinished,omitempty"`
}

// TaskStatus is the observed state of a Task.
type TaskStatus struct {
	Phase              TaskPhase  `json:"phase,omitempty"`
	JobName            string     `json:"jobName,omitempty"`
	StartedAt          *time.Time `json:"startedAt,omitempty"`
	CompletedAt        *time.Time `json:"completedAt,omitempty"`
	Active             int32      `json:"active,omitempty"`
	Succeeded          int32      `json:"succeeded,omitempty"`
	Failed             int32      `json:"failed,omitempty"`
	Message            string     `json:"message,omitempty"`
	ObservedGeneration int64      `json:"observedGeneration,omitempty"`
}

// Task executes a one-shot job for a Component inside an Environment.
type Task struct {
	Name            string            `json:"name"`
	Project         string            `json:"project"`
	Environment     string            `json:"environment"`
	Labels          map[string]string `json:"labels,omitempty"`
	Annotations     map[string]string `json:"annotations,omitempty"`
	Generation      int64             `json:"generation,omitempty"`
	ResourceVersion string            `json:"resourceVersion,omitempty"`
	CreatedAt       time.Time         `json:"createdAt,omitempty"`
	Spec            TaskSpec          `json:"spec"`
	Status          TaskStatus        `json:"status,omitempty"`
}

// StagedChangeOp identifies the mutation staged inside a Changeset.
type StagedChangeOp string

const (
	StagedChangeCreate StagedChangeOp = "create"
	StagedChangeUpdate StagedChangeOp = "update"
	StagedChangeDelete StagedChangeOp = "delete"
)

// StagedChange resource kinds and singleton Changeset name.
const (
	StagedKindComponent      = "component"
	StagedKindInstance       = "instance"
	StagedKindSecret         = "secret"
	StagedKindInstanceSecret = "instanceSecret"
	StagedKindEnvironment    = "environment"
	PendingChangesetName     = "pending"
)

// StagedChange records one pending edit inside an Environment Changeset before deploy.
type StagedChange struct {
	Kind      string          `json:"kind"` // component | instance | secret | environment
	Name      string          `json:"name"`
	Operation StagedChangeOp  `json:"operation"`
	Patch     json.RawMessage `json:"patch,omitempty"`
	SecretRef string          `json:"secretRef,omitempty"`
	Actor     string          `json:"actor,omitempty"`
	UpdatedAt time.Time       `json:"updatedAt,omitempty"`
}

// Changeset holds pending staged edits for a single Environment prior to deploy.
type Changeset struct {
	Name            string         `json:"name"`
	Project         string         `json:"project"`
	Environment     string         `json:"environment"`
	ResourceVersion string         `json:"resourceVersion,omitempty"`
	Changes         []StagedChange `json:"changes,omitempty"`
	CreatedAt       time.Time      `json:"createdAt,omitempty"`
	UpdatedAt       time.Time      `json:"updatedAt,omitempty"`
}

// SecretStorePhase summarizes the lifecycle state of a SecretStore.
type SecretStorePhase string

// SecretStore phases.
const (
	SecretStorePhasePending  SecretStorePhase = "Pending"
	SecretStorePhaseReady    SecretStorePhase = "Ready"
	SecretStorePhaseDegraded SecretStorePhase = "Degraded"
)

// SecretStoreAccess controls which Projects and Environments may consume keys
// from a shared SecretStore. An empty access policy matches nothing (fail-closed).
type SecretStoreAccess struct {
	AllProjects         bool              `json:"allProjects,omitempty"`
	Projects            []string          `json:"projects,omitempty"`
	ProjectSelector     map[string]string `json:"projectSelector,omitempty"`
	EnvironmentSelector map[string]string `json:"environmentSelector,omitempty"`
}

// IsEmpty reports whether no project grant is configured.
func (a SecretStoreAccess) IsEmpty() bool {
	return !a.AllProjects && len(a.Projects) == 0 && len(a.ProjectSelector) == 0
}

func labelsMatch(have, want map[string]string) bool {
	for k, v := range want {
		if have[k] != v {
			return false
		}
	}
	return true
}

// MatchesProject reports whether a Project with projectName and projectLabels
// is granted access by a.
func (a SecretStoreAccess) MatchesProject(projectName string, projectLabels map[string]string) bool {
	if projectName == "" {
		return false
	}
	if a.AllProjects {
		return true
	}
	for _, p := range a.Projects {
		if p == projectName {
			return true
		}
	}
	if len(a.ProjectSelector) > 0 && labelsMatch(projectLabels, a.ProjectSelector) {
		return true
	}
	return false
}

// MatchesEnvironment reports whether an Environment in projectName is granted
// access by a. The Project must match and, when EnvironmentSelector is set,
// every selector label must match envLabels.
func (a SecretStoreAccess) MatchesEnvironment(projectName string, projectLabels, envLabels map[string]string) bool {
	if !a.MatchesProject(projectName, projectLabels) {
		return false
	}
	if len(a.EnvironmentSelector) > 0 && !labelsMatch(envLabels, a.EnvironmentSelector) {
		return false
	}
	return true
}

// SecretStoreSpec is the desired state of a cluster-scoped SecretStore.
type SecretStoreSpec struct {
	DisplayName string            `json:"displayName,omitempty"`
	Provider    string            `json:"provider"`
	Delivery    string            `json:"delivery,omitempty"`
	Writable    *bool             `json:"writable,omitempty"`
	Access      SecretStoreAccess `json:"access,omitempty"`
	Config      json.RawMessage   `json:"config,omitempty"`
}

// IsWritable reports whether Moonrake may write/rotate keys in this store.
// Defaults to true for the built-in "kubernetes" provider when Writable is nil.
func (s SecretStoreSpec) IsWritable() bool {
	if s.Writable != nil {
		return *s.Writable
	}
	return s.Provider == "" || s.Provider == "kubernetes"
}

// SecretStoreStatus is the observed state of a SecretStore.
type SecretStoreStatus struct {
	Phase              SecretStorePhase `json:"phase,omitempty"`
	MatchedProjects    []string         `json:"matchedProjects,omitempty"`
	KeyCount           int32            `json:"keyCount,omitempty"`
	Keys               []SecretKeyMeta  `json:"keys,omitempty"`
	Conditions         []Condition      `json:"conditions,omitempty"`
	ObservedGeneration int64            `json:"observedGeneration,omitempty"`
}

// SecretStore configures a cluster-scoped shared or external secret backend.
type SecretStore struct {
	Name            string            `json:"name"`
	Labels          map[string]string `json:"labels,omitempty"`
	Annotations     map[string]string `json:"annotations,omitempty"`
	Generation      int64             `json:"generation,omitempty"`
	ResourceVersion string            `json:"resourceVersion,omitempty"`
	CreatedAt       time.Time         `json:"createdAt,omitempty"`
	Spec            SecretStoreSpec   `json:"spec"`
	Status          SecretStoreStatus `json:"status,omitempty"`
}

// SecretStoreProviderSummary describes a SecretStore backend provider and
// whether it is supported on the active runtime.
type SecretStoreProviderSummary struct {
	ID                string `json:"id"`
	DisplayName       string `json:"displayName"`
	Description       string `json:"description,omitempty"`
	Delivery          string `json:"delivery,omitempty"`
	Writable          bool   `json:"writable"`
	ClientSealing     bool   `json:"clientSealing"`
	Available         bool   `json:"available"`
	UnavailableReason string `json:"unavailableReason,omitempty"`
}

// Secret represents a scoped key-value secret (environment variables, component outputs, or system secrets).
type Secret struct {
	Name        string            `json:"name"`
	Project     string            `json:"project,omitempty"`
	Environment string            `json:"environment,omitempty"`
	Type        string            `json:"type,omitempty"`
	Keys        []string          `json:"keys,omitempty"`
	Data        map[string][]byte `json:"data,omitempty"`
	Annotations map[string]string `json:"annotations,omitempty"`
	CreatedAt   time.Time         `json:"createdAt,omitempty"`
}

// Registry represents a project-scoped or cluster-shared container registry credential.
type Registry struct {
	Name             string        `json:"name"`
	Scope            RegistryScope `json:"scope"`
	Project          string        `json:"project,omitempty"`
	Server           string        `json:"server,omitempty"`
	Username         string        `json:"username,omitempty"`
	Password         string        `json:"password,omitempty"`
	AllowedProjects  []string      `json:"allowedProjects,omitempty"`
	DockerConfigJSON []byte        `json:"-"`
	CreatedAt        time.Time     `json:"createdAt,omitempty"`
}

// Subject identifies a user or group granted access by a RoleBinding.
type Subject struct {
	Kind string `json:"kind"` // User | Group
	Name string `json:"name"`
}

// ActionGrant identifies a single fine-grained plugin action granted by a binding.
type ActionGrant struct {
	Plugin string `json:"plugin"`
	Action string `json:"action"`
}

// RoleBinding grants a Moonrake role or single plugin action to one or more subjects.
type RoleBinding struct {
	Name           string       `json:"name"`
	Scope          string       `json:"scope"` // cluster | project | environment
	Project        string       `json:"project,omitempty"`
	Environment    string       `json:"environment,omitempty"`
	RoleKind       string       `json:"roleKind,omitempty"`
	RoleName       string       `json:"roleName,omitempty"`
	Action         *ActionGrant `json:"action,omitempty"`
	Subjects       []Subject    `json:"subjects"`
	Propagated     bool         `json:"propagated,omitempty"`
	PropagatedFrom string       `json:"propagatedFrom,omitempty"`
}
