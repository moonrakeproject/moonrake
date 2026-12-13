package v1alpha1

import (
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// LocalObjectReference names an object in the operator's namespace.
type LocalObjectReference struct {
	// Name of the referenced object.
	// +required
	// +kubebuilder:validation:MinLength=1
	// +kubebuilder:validation:MaxLength=253
	Name string `json:"name"`
}

// PluginScopeType controls which Projects a Plugin is available to.
// +kubebuilder:validation:Enum=Cluster;Projects
type PluginScopeType string

// Plugin scope types.
const (
	// PluginScopeCluster makes the Plugin available to every Project.
	PluginScopeCluster PluginScopeType = "Cluster"
	// PluginScopeProjects restricts the Plugin to the listed Projects.
	PluginScopeProjects PluginScopeType = "Projects"
)

// PluginScope configures which Projects may use a Plugin.
// +kubebuilder:validation:XValidation:rule="self.type != 'Projects' || (has(self.projects) && size(self.projects) > 0)",message="projects must be non-empty when scope type is Projects"
// +kubebuilder:validation:XValidation:rule="self.type != 'Cluster' || !has(self.projects) || size(self.projects) == 0",message="projects must be empty when scope type is Cluster"
type PluginScope struct {
	// Type is Cluster (all Projects) or Projects (only the listed Projects).
	// +optional
	// +kubebuilder:default=Cluster
	Type PluginScopeType `json:"type,omitempty"`

	// Projects lists the Project names allowed to use this Plugin when type is
	// Projects.
	// +optional
	// +listType=set
	// +kubebuilder:validation:MaxItems=256
	// +kubebuilder:validation:items:MinLength=1
	// +kubebuilder:validation:items:MaxLength=61
	// +kubebuilder:validation:items:Pattern=`^[a-z]([-a-z0-9]*[a-z0-9])?$`
	Projects []string `json:"projects,omitempty"`
}

// PluginCapability names a platform capability granted to a Plugin through the
// Moonrake platform API rather than direct Kubernetes RBAC.
// +kubebuilder:validation:Enum=component:read;component:write;jobs:run
type PluginCapability string

// Plugin capabilities.
const (
	// PluginCapabilityComponentRead allows reading component status and settings.
	PluginCapabilityComponentRead PluginCapability = "component:read"
	// PluginCapabilityComponentWrite allows updating component settings and triggering redeploys.
	PluginCapabilityComponentWrite PluginCapability = "component:write"
	// PluginCapabilityJobsRun allows launching one-shot Task jobs for a component.
	PluginCapabilityJobsRun PluginCapability = "jobs:run"
)

// PluginSpec is the desired state of a Plugin.
type PluginSpec struct {
	// Ref is the pinned OCI 1.1 artifact reference for the plugin, e.g.
	// ghcr.io/moonrakeproject/plugins:1.0.0 or a digest reference. The
	// mutable :latest tag is rejected.
	// +required
	// +kubebuilder:validation:MinLength=1
	// +kubebuilder:validation:MaxLength=512
	// +kubebuilder:validation:XValidation:rule="!self.endsWith(':latest')",message="ref must not use the mutable :latest tag; pin a version tag or digest"
	Ref string `json:"ref"`

	// PullSecretRef names a kubernetes.io/dockerconfigjson Secret in the
	// operator's namespace used to pull the plugin OCI artifact.
	// +optional
	PullSecretRef *LocalObjectReference `json:"pullSecretRef,omitempty"`

	// Scope controls whether the plugin is available cluster-wide or only to
	// specific Projects.
	// +optional
	// +kubebuilder:default={type: Cluster}
	Scope PluginScope `json:"scope,omitempty"`

	// Enabled controls whether the plugin is active.
	// +optional
	// +kubebuilder:default=true
	Enabled *bool `json:"enabled,omitempty"`

	// ApprovedCapabilities lists the platform capabilities approved by a cluster
	// admin for this plugin.
	// +optional
	// +listType=set
	// +kubebuilder:validation:MaxItems=16
	ApprovedCapabilities []PluginCapability `json:"approvedCapabilities,omitempty"`

	// ApprovedRuntimePermissions maps runtime name (e.g. "kubernetes") to
	// approved runtime-specific permissions (for Kubernetes, third-party CRD
	// GVK strings such as "postgresql.cnpg.io/v1/Cluster").
	// +optional
	ApprovedRuntimePermissions map[string][]string `json:"approvedRuntimePermissions,omitempty"`
}

// PluginPhase summarises the lifecycle state of a Plugin.
// +kubebuilder:validation:Enum=Pending;PendingApproval;Incompatible;Installing;Ready;Degraded;Removing;Failed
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

// PluginActionRole is the minimum built-in Moonrake role that inherits a plugin
// action through ClusterRole aggregation.
// +kubebuilder:validation:Enum=viewer;deployer;editor;admin
type PluginActionRole string

// Plugin action roles.
const (
	PluginActionRoleViewer   PluginActionRole = "viewer"
	PluginActionRoleDeployer PluginActionRole = "deployer"
	PluginActionRoleEditor   PluginActionRole = "editor"
	PluginActionRoleAdmin    PluginActionRole = "admin"
)

// PluginOutputSummary describes one output a plugin component type publishes.
type PluginOutputSummary struct {
	// Name of the output key.
	// +required
	Name string `json:"name"`

	// Description explains what the output contains.
	// +optional
	Description string `json:"description,omitempty"`

	// Sensitive marks outputs stored in a Secret rather than status.outputs.
	// +optional
	Sensitive bool `json:"sensitive,omitempty"`
}

// PluginProviderSummary summarizes one provisioning option declared by a
// plugin component type and whether it is available on the current runtime.
type PluginProviderSummary struct {
	// ID is the unique provider identifier within the component type.
	// +required
	ID string `json:"id"`

	// DisplayName is the human-readable label shown in the UI picker.
	// +optional
	DisplayName string `json:"displayName,omitempty"`

	// Description explains what this provider runs.
	// +optional
	Description string `json:"description,omitempty"`

	// Runtime is the required runtime name (empty means portable).
	// +optional
	Runtime string `json:"runtime,omitempty"`

	// Available reports whether this provider's prerequisites are satisfied.
	// +optional
	Available bool `json:"available"`

	// UnavailableReason explains why this provider is disabled in the UI.
	// +optional
	UnavailableReason string `json:"unavailableReason,omitempty"`
}

// PluginComponentTypeSummary summarises a component type contributed by a Plugin.
type PluginComponentTypeSummary struct {
	// ID is the unique identifier of the component type within the plugin.
	// +required
	ID string `json:"id"`

	// DisplayName is the label shown in the UI.
	// +optional
	DisplayName string `json:"displayName,omitempty"`

	// Icon is the icon identifier shown in the UI.
	// +optional
	Icon string `json:"icon,omitempty"`

	// Description summarises what this component type runs.
	// +optional
	Description string `json:"description,omitempty"`

	// SchemaVersion is the current settings schema version for this component type.
	// +optional
	// +kubebuilder:validation:Minimum=1
	SchemaVersion int32 `json:"schemaVersion,omitempty"`

	// CoreResource names the portable core semantic resource kind when backed by one.
	// +optional
	CoreResource string `json:"coreResource,omitempty"`

	// SupportedRuntimes lists the runtimes this component type supports when it
	// has no portable fallback (empty means portable across all runtimes).
	// +optional
	// +listType=set
	SupportedRuntimes []string `json:"supportedRuntimes,omitempty"`

	// Providers lists the ordered provisioning options and their availability.
	// +optional
	// +listType=map
	// +listMapKey=id
	Providers []PluginProviderSummary `json:"providers,omitempty"`

	// Outputs lists the outputs instances of this component type publish.
	// +optional
	// +listType=map
	// +listMapKey=name
	Outputs []PluginOutputSummary `json:"outputs,omitempty"`
}

// PluginPanelSummary summarises a UI panel contributed by a Plugin.
type PluginPanelSummary struct {
	// ID is the unique identifier of the panel within the plugin.
	// +required
	ID string `json:"id"`

	// Title is the tab label shown in the UI.
	// +optional
	Title string `json:"title,omitempty"`

	// Icon is the icon identifier shown in the UI.
	// +optional
	Icon string `json:"icon,omitempty"`

	// ComponentTypes lists the component type IDs this panel applies to.
	// +optional
	// +listType=set
	ComponentTypes []string `json:"componentTypes,omitempty"`
}

// PluginActionSummary summarises an action exposed by a Plugin backend.
type PluginActionSummary struct {
	// ID is the unique identifier of the action within the plugin.
	// +required
	ID string `json:"id"`

	// DisplayName is the label shown in the UI.
	// +optional
	DisplayName string `json:"displayName,omitempty"`

	// Description explains what the action does.
	// +optional
	Description string `json:"description,omitempty"`

	// ComponentTypes lists the component type IDs this action applies to.
	// +optional
	// +listType=set
	ComponentTypes []string `json:"componentTypes,omitempty"`

	// Role is the minimum built-in role that inherits this action.
	// +optional
	Role PluginActionRole `json:"role,omitempty"`

	// Mutating indicates whether this action changes workload or external state.
	// +optional
	Mutating bool `json:"mutating,omitempty"`

	// Streaming indicates whether this action uses server-streaming responses.
	// +optional
	Streaming bool `json:"streaming,omitempty"`
}

// PluginStatus is the observed state of a Plugin. It holds compact metadata
// only (no UI bundles) so etcd objects stay under 15 KB.
type PluginStatus struct {
	// Phase summarises the plugin's lifecycle state.
	// +optional
	Phase PluginPhase `json:"phase,omitempty"`

	// Version is the semantic version reported by the plugin manifest.
	// +optional
	Version string `json:"version,omitempty"`

	// DisplayName is the human-readable name reported by the plugin manifest.
	// +optional
	DisplayName string `json:"displayName,omitempty"`

	// Description summarises what this plugin provides.
	// +optional
	Description string `json:"description,omitempty"`

	// ResolvedDigest is the immutable OCI digest resolved from spec.ref.
	// +optional
	ResolvedDigest string `json:"resolvedDigest,omitempty"`

	// PluginAPIVersion is the @moonrake/plugin API version the plugin targets.
	// +optional
	PluginAPIVersion string `json:"pluginApiVersion,omitempty"`

	// BackendEndpoint is the in-cluster URL of the plugin's ConnectRPC backend,
	// if it deploys one.
	// +optional
	BackendEndpoint string `json:"backendEndpoint,omitempty"`

	// UIEntry is the relative ESM entry module path inside the plugin UI bundle
	// (for example "entry.js"), if the plugin contributes a UI.
	// +optional
	UIEntry string `json:"uiEntry,omitempty"`

	// ComponentTypes summarises the component types contributed by this plugin.
	// +optional
	// +listType=map
	// +listMapKey=id
	ComponentTypes []PluginComponentTypeSummary `json:"componentTypes,omitempty"`

	// Panels summarises the UI panels contributed by this plugin.
	// +optional
	// +listType=map
	// +listMapKey=id
	Panels []PluginPanelSummary `json:"panels,omitempty"`

	// Actions summarises the actions exposed by this plugin.
	// +optional
	// +listType=map
	// +listMapKey=id
	Actions []PluginActionSummary `json:"actions,omitempty"`

	// DeclaredCapabilities lists the platform capabilities requested by the
	// plugin manifest.
	// +optional
	// +listType=set
	DeclaredCapabilities []PluginCapability `json:"declaredCapabilities,omitempty"`

	// DeclaredRuntimePermissions maps runtime name (e.g. "kubernetes") to
	// runtime-specific permissions requested by the plugin manifest.
	// +optional
	DeclaredRuntimePermissions map[string][]string `json:"declaredRuntimePermissions,omitempty"`

	// Conditions report detailed readiness and reconciliation state.
	// +optional
	// +listType=map
	// +listMapKey=type
	Conditions []metav1.Condition `json:"conditions,omitempty"`

	// ObservedGeneration is the metadata.generation the status was written for.
	// +optional
	ObservedGeneration int64 `json:"observedGeneration,omitempty"`
}

// Plugin installs a Moonrake plugin from an OCI 1.1 artifact. It runs in its
// own namespace moonrake-plugin-<name> and extends Moonrake with component types,
// UI panels, and ConnectRPC actions.
// +kubebuilder:object:root=true
// +kubebuilder:subresource:status
// +kubebuilder:resource:scope=Cluster,categories=moonrake
// +kubebuilder:printcolumn:name="Version",type=string,JSONPath=`.status.version`
// +kubebuilder:printcolumn:name="Phase",type=string,JSONPath=`.status.phase`
// +kubebuilder:printcolumn:name="Ready",type=string,JSONPath=`.status.conditions[?(@.type=="Ready")].status`
// +kubebuilder:printcolumn:name="Age",type=date,JSONPath=`.metadata.creationTimestamp`
// +kubebuilder:validation:XValidation:rule="self.metadata.name.matches('^[a-z]([-a-z0-9]*[a-z0-9])?$')",message="name must be lowercase letters, digits and '-', start with a letter and end with a letter or digit"
// +kubebuilder:validation:XValidation:rule="size(self.metadata.name) <= 47",message="name must be at most 47 characters so moonrake-plugin-<name> fits in 63"
type Plugin struct {
	metav1.TypeMeta   `json:",inline"`
	metav1.ObjectMeta `json:"metadata,omitempty"`

	// +required
	Spec PluginSpec `json:"spec"`

	// +optional
	Status PluginStatus `json:"status,omitempty"`
}

// PluginList contains a list of Plugin.
// +kubebuilder:object:root=true
type PluginList struct {
	metav1.TypeMeta `json:",inline"`
	metav1.ListMeta `json:"metadata,omitempty"`
	Items           []Plugin `json:"items"`
}

func init() {
	register(&Plugin{}, &PluginList{})
}
