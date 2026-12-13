package v1alpha1

import (
	apiextensionsv1 "k8s.io/apiextensions-apiserver/pkg/apis/apiextensions/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// SourceType is where a Component's code and image come from.
// +kubebuilder:validation:Enum=github
type SourceType string

// SourceGitHub is a GitHub repo whose Actions workflow pushes the image.
const SourceGitHub SourceType = "github"

// Source describes where a Component's image comes from.
type Source struct {
	// Type of source. Only github is supported in v1alpha1.
	// +required
	Type SourceType `json:"type"`

	// Config for the source type.
	// +required
	Config SourceConfig `json:"config"`

	// Trigger redeploys tracking instances when a new image is ready. Without
	// a trigger, instances deploy only when created or changed.
	// +optional
	Trigger *Trigger `json:"trigger,omitempty"`
}

// SourceConfig is the config of a github source: the repo and the image its
// Actions workflow pushes.
type SourceConfig struct {
	// Repo is the GitHub repository as owner/name. Webhooks from this repo
	// belong to the Component.
	// +required
	// +kubebuilder:validation:MaxLength=140
	// +kubebuilder:validation:Pattern=`^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$`
	Repo string `json:"repo"`

	// Image is the image repository without tag or digest, including the
	// registry host, e.g. ghcr.io/acme/api.
	// +required
	// +kubebuilder:validation:MaxLength=255
	// +kubebuilder:validation:Pattern=`^[a-z0-9]+([._-][a-z0-9]+)*(:[0-9]+)?(/[a-z0-9]+([._-][a-z0-9]+)*)+$`
	Image string `json:"image"`

	// Tag is the default tag instances track.
	// +optional
	// +kubebuilder:default=latest
	// +kubebuilder:validation:MaxLength=128
	// +kubebuilder:validation:Pattern=`^[A-Za-z0-9_][A-Za-z0-9_.-]*$`
	Tag string `json:"tag,omitempty"`

	// PullSecret is the registry credential used to resolve tags and pull
	// the image. The operator copies it into each Environment's namespace.
	// +optional
	PullSecret *PullSecretRef `json:"pullSecret,omitempty"`
}

// RegistryScope says where a pull Secret lives.
// +kubebuilder:validation:Enum=Project;Cluster
type RegistryScope string

// Registry scopes.
const (
	// RegistryProject is a Secret in the Project's namespace.
	RegistryProject RegistryScope = "Project"
	// RegistryCluster is a shared Secret in the operator's namespace. Its
	// moonrake.io/projects annotation limits which Projects may use it.
	RegistryCluster RegistryScope = "Cluster"
)

// PullSecretRef names a kubernetes.io/dockerconfigjson Secret.
type PullSecretRef struct {
	// Name of the Secret.
	// +required
	// +kubebuilder:validation:MinLength=1
	// +kubebuilder:validation:MaxLength=253
	Name string `json:"name"`

	// Scope is Project for a Secret in the Project's namespace or Cluster for
	// a shared Secret in the operator's namespace.
	// +optional
	// +kubebuilder:default=Project
	Scope RegistryScope `json:"scope,omitempty"`
}

// TriggerType is what tells Moonrake a new image is ready.
// +kubebuilder:validation:Enum=githubWebhook
type TriggerType string

// TriggerGitHubWebhook redeploys on signed GitHub webhooks.
const TriggerGitHubWebhook TriggerType = "githubWebhook"

// Trigger redeploys tracking instances when a new image is ready.
type Trigger struct {
	// Type of trigger. Only githubWebhook is supported in v1alpha1.
	// +required
	Type TriggerType `json:"type"`

	// Config for the trigger type.
	// +required
	Config TriggerConfig `json:"config"`
}

// WebhookEvent is a GitHub webhook event that triggers a deploy.
// +kubebuilder:validation:Enum=registry_package;workflow_run
type WebhookEvent string

// Webhook events.
const (
	EventRegistryPackage WebhookEvent = "registry_package"
	EventWorkflowRun     WebhookEvent = "workflow_run"
)

// TriggerConfig is the config of a githubWebhook trigger.
type TriggerConfig struct {
	// Events that trigger a deploy.
	// +optional
	// +listType=set
	// +kubebuilder:default={registry_package}
	// +kubebuilder:validation:MinItems=1
	Events []WebhookEvent `json:"events,omitempty"`

	// SecretRef is the webhook secret, a key of a Secret in the Component's
	// namespace.
	// +required
	SecretRef SecretKeyRef `json:"secretRef"`
}

// HealthCheck configures the HTTP readiness and liveness probes.
type HealthCheck struct {
	// Path to probe.
	// +required
	// +kubebuilder:validation:MaxLength=1024
	// +kubebuilder:validation:Pattern=`^/`
	Path string `json:"path"`

	// Port to probe. Defaults to the Component's port.
	// +optional
	// +kubebuilder:validation:Minimum=1
	// +kubebuilder:validation:Maximum=65535
	Port *int32 `json:"port,omitempty"`
}

// ComponentSpec is the desired state of a Component.
// +kubebuilder:validation:XValidation:rule="(has(self.plugin) && has(self.componentType)) || (has(self.source) && has(self.port) && self.port >= 1)",message="either plugin and componentType or source and port must be set"
// +kubebuilder:validation:XValidation:rule="(!has(self.plugin) && !has(self.componentType)) || (has(self.plugin) && has(self.componentType) && !has(self.source) && !has(self.port))",message="plugin and componentType must be set together and cannot be combined with source or port"
type ComponentSpec struct {
	// DisplayName is the label shown in the UI. Defaults to metadata.name.
	// +optional
	// +kubebuilder:validation:MaxLength=63
	DisplayName string `json:"displayName,omitempty"`

	// Plugin names the installed Plugin that provides this Component's type.
	// Required when componentType is set; mutually exclusive with source and port.
	// +optional
	// +kubebuilder:validation:MinLength=1
	// +kubebuilder:validation:MaxLength=47
	// +kubebuilder:validation:Pattern=`^[a-z]([-a-z0-9]*[a-z0-9])?$`
	Plugin string `json:"plugin,omitempty"`

	// ComponentType identifies the component type contributed by Plugin.
	// Required when plugin is set; mutually exclusive with source and port.
	// +optional
	// +kubebuilder:validation:MinLength=1
	// +kubebuilder:validation:MaxLength=128
	// +kubebuilder:validation:Pattern=`^[A-Za-z0-9][A-Za-z0-9_-]*$`
	ComponentType string `json:"componentType,omitempty"`

	// Provider optionally selects a specific provisioning provider ID declared
	// by the plugin component type (for example "cnpg" or "core"). When omitted,
	// the runtime picks the first available provider.
	// +optional
	// +kubebuilder:validation:MinLength=1
	// +kubebuilder:validation:MaxLength=63
	// +kubebuilder:validation:Pattern=`^[a-z0-9]([-a-z0-9]*[a-z0-9])?$`
	Provider string `json:"provider,omitempty"`

	// SchemaVersion is the settings schema version that spec.settings conforms to.
	// +optional
	// +kubebuilder:validation:Minimum=1
	SchemaVersion int32 `json:"schemaVersion,omitempty"`

	// Settings holds the plugin component type configuration validated against
	// the plugin's JSON Schema 2020-12 definition.
	// +optional
	Settings *apiextensionsv1.JSON `json:"settings,omitempty"`

	// Source is where the Component's image comes from for legacy app Components.
	// Mutually exclusive with plugin and componentType.
	// +optional
	Source Source `json:"source,omitempty,omitzero"`

	// Port the container listens on for legacy app Components.
	// Mutually exclusive with plugin and componentType.
	// +optional
	// +kubebuilder:validation:Minimum=1
	// +kubebuilder:validation:Maximum=65535
	Port int32 `json:"port,omitempty"`

	// HealthCheck configures HTTP probes. Without it, no probes are set.
	// +optional
	HealthCheck *HealthCheck `json:"healthCheck,omitempty"`

	// Replicas is the default replica count of every instance.
	// +optional
	// +kubebuilder:default=1
	// +kubebuilder:validation:Minimum=0
	Replicas *int32 `json:"replicas,omitempty"`

	// Resources are the default resources of every instance.
	// +optional
	Resources *Resources `json:"resources,omitempty"`

	// Env are the default variables of every instance.
	// +optional
	// +listType=map
	// +listMapKey=name
	// +kubebuilder:validation:MaxItems=256
	Env []EnvVar `json:"env,omitempty"`
}

// ComponentStatus is the observed state of a Component.
type ComponentStatus struct {
	// Instances lists the names of the Environments that hold an instance of
	// this Component.
	// +optional
	// +listType=set
	Instances []string `json:"instances,omitempty"`

	// Conditions: Ready; reason ProjectNotFound when the Project is missing.
	// +optional
	// +listType=map
	// +listMapKey=type
	Conditions []metav1.Condition `json:"conditions,omitempty"`

	// ObservedGeneration is the metadata.generation the status was written for.
	// +optional
	ObservedGeneration int64 `json:"observedGeneration,omitempty"`
}

// Component is a workload defined once per Project, in the Project's namespace.
// It gets one Instance with the same name in every Environment of the project.
// +kubebuilder:object:root=true
// +kubebuilder:subresource:status
// +kubebuilder:resource:scope=Namespaced,categories=moonrake,shortName=comp
// +kubebuilder:printcolumn:name="Image",type=string,JSONPath=`.spec.source.config.image`
// +kubebuilder:printcolumn:name="Ready",type=string,JSONPath=`.status.conditions[?(@.type=="Ready")].status`
// +kubebuilder:printcolumn:name="Age",type=date,JSONPath=`.metadata.creationTimestamp`
// +kubebuilder:validation:XValidation:rule="self.metadata.name.matches('^[a-z]([-a-z0-9]*[a-z0-9])?$')",message="name must be lowercase letters, digits and '-', start with a letter and end with a letter or digit"
// +kubebuilder:validation:XValidation:rule="size(self.metadata.name) <= 63",message="name must be at most 63 characters"
type Component struct {
	metav1.TypeMeta   `json:",inline"`
	metav1.ObjectMeta `json:"metadata,omitempty"`

	// +required
	Spec ComponentSpec `json:"spec"`

	// +optional
	Status ComponentStatus `json:"status,omitempty"`
}

// ComponentList contains a list of Component.
// +kubebuilder:object:root=true
type ComponentList struct {
	metav1.TypeMeta `json:",inline"`
	metav1.ListMeta `json:"metadata,omitempty"`
	Items           []Component `json:"items"`
}

func init() {
	register(&Component{}, &ComponentList{})
}
