package v1alpha1

import (
	apiextensionsv1 "k8s.io/apiextensions-apiserver/pkg/apis/apiextensions/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// ReleaseType says how an instance picks its image.
// +kubebuilder:validation:Enum=track;pin
type ReleaseType string

const (
	// ReleaseTrack follows a tag and redeploys on webhooks.
	ReleaseTrack ReleaseType = "track"
	// ReleasePin runs one exact digest and ignores webhooks.
	ReleasePin ReleaseType = "pin"
)

// Release says which image version an instance runs.
// +kubebuilder:validation:XValidation:rule="self.type != 'track' || !has(self.config) || !has(self.config.digest)",message="digest is not allowed when release type is track"
// +kubebuilder:validation:XValidation:rule="self.type != 'pin' || (has(self.config) && has(self.config.digest))",message="digest is required when release type is pin"
// +kubebuilder:validation:XValidation:rule="self.type != 'pin' || !has(self.config) || !has(self.config.tag)",message="tag is not allowed when release type is pin"
type Release struct {
	// Type is track, to follow a tag and redeploy on webhooks, or pin, to run
	// one exact digest.
	// +required
	Type ReleaseType `json:"type"`

	// Config holds the tag to track or the digest to pin.
	// +optional
	Config *ReleaseConfig `json:"config,omitempty"`
}

// ReleaseConfig holds tag for track releases and digest for pin releases.
type ReleaseConfig struct {
	// Tag to track. Defaults to the Component's tag.
	// +optional
	// +kubebuilder:validation:MaxLength=128
	// +kubebuilder:validation:Pattern=`^[A-Za-z0-9_][A-Za-z0-9_.-]*$`
	Tag string `json:"tag,omitempty"`

	// Digest to run, e.g. sha256:4f1c....
	// +optional
	// +kubebuilder:validation:Pattern=`^sha256:[a-f0-9]{64}$`
	Digest string `json:"digest,omitempty"`
}

// InstanceSpec is the desired state of an Instance.
type InstanceSpec struct {
	// Component is the name of the Component this is an instance of. It must equal
	// metadata.name.
	// +required
	// +kubebuilder:validation:MinLength=1
	// +kubebuilder:validation:MaxLength=63
	// +kubebuilder:validation:XValidation:rule="self == oldSelf",message="component is immutable"
	Component string `json:"component"`

	// Provider optionally overrides the Component's provisioning provider ID for
	// this Environment (for example "core" in dev and "cnpg" in prod). Once an
	// Instance has been provisioned, changing its provider is rejected.
	// +optional
	// +kubebuilder:validation:MinLength=1
	// +kubebuilder:validation:MaxLength=63
	// +kubebuilder:validation:Pattern=`^[a-z0-9]([-a-z0-9]*[a-z0-9])?$`
	Provider string `json:"provider,omitempty"`

	// Release says which image version to run for legacy app Components.
	// Optional for plugin-backed Components.
	// +optional
	Release Release `json:"release,omitempty,omitzero"`

	// SchemaVersion is the settings schema version that spec.settings conforms to.
	// +optional
	// +kubebuilder:validation:Minimum=1
	SchemaVersion int32 `json:"schemaVersion,omitempty"`

	// Settings holds per-environment JSON overrides deep-merged over the
	// parent Component's settings.
	// +optional
	Settings *apiextensionsv1.JSON `json:"settings,omitempty"`

	// Replicas overrides the Component's replicas.
	// +optional
	// +kubebuilder:validation:Minimum=0
	Replicas *int32 `json:"replicas,omitempty"`

	// Resources overrides the Component's resources.
	// +optional
	Resources *Resources `json:"resources,omitempty"`

	// Env overrides Component variables with the same name.
	// +optional
	// +listType=map
	// +listMapKey=name
	// +kubebuilder:validation:MaxItems=256
	Env []EnvVar `json:"env,omitempty"`

	// Domains served by this instance through an HTTPRoute on the operator's
	// Gateway.
	// +optional
	// +listType=set
	// +kubebuilder:validation:MaxItems=10
	// +kubebuilder:validation:items:MaxLength=253
	// +kubebuilder:validation:items:Pattern=`^([a-z0-9]([-a-z0-9]*[a-z0-9])?\.)+[a-z0-9]([-a-z0-9]*[a-z0-9])?$`
	Domains []string `json:"domains,omitempty"`
}

// InstancePhase summarises the state of an Instance.
// +kubebuilder:validation:Enum=Pending;Deploying;Running;Failed
type InstancePhase string

// Instance phases.
const (
	PhasePending   InstancePhase = "Pending"
	PhaseDeploying InstancePhase = "Deploying"
	PhaseRunning   InstancePhase = "Running"
	PhaseFailed    InstancePhase = "Failed"
)

// Outputs are values other Components can read through componentRef.
type Outputs struct {
	// Host is the in-cluster DNS name.
	// +optional
	Host string `json:"host,omitempty"`

	// Port is the Component's port.
	// +optional
	Port int32 `json:"port,omitempty"`

	// InternalURL is http://host:port.
	// +optional
	InternalURL string `json:"internalUrl,omitempty"`

	// URL is the public URL of the first domain, if any. It uses https when
	// the Gateway listener serving that domain is HTTPS.
	// +optional
	URL string `json:"url,omitempty"`
}

// OutputValue holds one output published by a plugin-backed Instance.
// Sensitive outputs have Sensitive=true and an empty Value; their actual value
// is stored in the <instance>-outputs Secret in the Environment namespace.
type OutputValue struct {
	// Value is the plaintext output value. Always empty when Sensitive is true.
	// +optional
	Value string `json:"value,omitempty"`

	// Sensitive indicates the value is stored in the <instance>-outputs Secret
	// rather than in status.
	// +optional
	Sensitive bool `json:"sensitive,omitempty"`
}

// InstancePodSummary summarizes one Pod belonging to an Instance workload.
type InstancePodSummary struct {
	// Name of the Pod.
	// +required
	Name string `json:"name"`

	// Phase is the Pod lifecycle phase.
	// +optional
	Phase string `json:"phase,omitempty"`

	// Ready reports whether the Pod is Ready.
	// +optional
	Ready bool `json:"ready,omitempty"`

	// Restarts is the sum of container restart counts across the Pod.
	// +optional
	Restarts int32 `json:"restarts,omitempty"`

	// Image is the primary container image running in the Pod.
	// +optional
	Image string `json:"image,omitempty"`

	// StartedAt is when the Pod started running.
	// +optional
	StartedAt *metav1.Time `json:"startedAt,omitempty"`
}

// InstanceRuntimeStatus summarizes the live Kubernetes workload state of an
// Instance.
type InstanceRuntimeStatus struct {
	// Revision is the current monotonically increasing deployment revision.
	// +optional
	Revision int32 `json:"revision,omitempty"`

	// Image is the primary container image currently reconciled.
	// +optional
	Image string `json:"image,omitempty"`

	// DesiredReplicas is the desired replica count.
	// +optional
	DesiredReplicas int32 `json:"desiredReplicas,omitempty"`

	// ReadyReplicas is the number of ready Pods.
	// +optional
	ReadyReplicas int32 `json:"readyReplicas,omitempty"`

	// AvailableReplicas is the number of available Pods.
	// +optional
	AvailableReplicas int32 `json:"availableReplicas,omitempty"`

	// UpdatedReplicas is the number of Pods running the latest template.
	// +optional
	UpdatedReplicas int32 `json:"updatedReplicas,omitempty"`

	// Pods lists the current Pods belonging to this Instance.
	// +optional
	// +listType=map
	// +listMapKey=name
	Pods []InstancePodSummary `json:"pods,omitempty"`

	// PodSelector optionally overrides the default moonrake.io/component label
	// selector when querying logs and events for operator-managed workloads.
	// +optional
	PodSelector map[string]string `json:"podSelector,omitempty"`
}

// InstanceRevisionSummary records a historical revision snapshot for an
// Instance.
type InstanceRevisionSummary struct {
	// Revision is the sequential revision number starting at 1.
	// +required
	// +kubebuilder:validation:Minimum=1
	Revision int32 `json:"revision"`

	// Image is the primary container image deployed in this revision.
	// +optional
	Image string `json:"image,omitempty"`

	// Settings is the merged settings snapshot for this revision.
	// +optional
	Settings *apiextensionsv1.JSON `json:"settings,omitempty"`

	// CreatedAt is when this revision was created.
	// +required
	CreatedAt metav1.Time `json:"createdAt"`
}

// InstanceStatus is the observed state of an Instance.
type InstanceStatus struct {
	// Digest is the exact image running.
	// +optional
	Digest string `json:"digest,omitempty"`

	// Image is the full reference running: image:tag@digest for track
	// releases and image@digest for pin releases.
	// +optional
	Image string `json:"image,omitempty"`

	// Phase summarises the conditions: Pending while waiting on something,
	// Deploying while rolling out, Running once available, Failed when it
	// cannot proceed without a change.
	// +optional
	Phase InstancePhase `json:"phase,omitempty"`

	// Provider is the pinned provisioning provider ID reconciled for this Instance.
	// +optional
	Provider string `json:"provider,omitempty"`

	// URL is the public URL, if any.
	// +optional
	URL string `json:"url,omitempty"`

	// ReadyReplicas is the number of ready pods.
	// +optional
	ReadyReplicas int32 `json:"readyReplicas,omitempty"`

	// LastDeployedAt is when the running image or workload revision was last changed.
	// +optional
	LastDeployedAt *metav1.Time `json:"lastDeployedAt,omitempty"`

	// LastResolvedRequest is the last moonrake.io/resolve-requested annotation
	// value the controller acted on.
	// +optional
	LastResolvedRequest string `json:"lastResolvedRequest,omitempty"`

	// Outputs holds legacy app outputs (host, port, internalUrl, url).
	// +optional
	Outputs *Outputs `json:"outputs,omitempty"`

	// ComponentOutputs holds declared outputs for plugin-backed Instances.
	// Sensitive outputs are marked Sensitive=true with an empty Value and
	// stored in the <instance>-outputs Secret.
	// +optional
	ComponentOutputs map[string]OutputValue `json:"componentOutputs,omitempty"`

	// Runtime summarizes the live workload replicas, image, and Pods.
	// +optional
	Runtime *InstanceRuntimeStatus `json:"runtime,omitempty"`

	// Revisions records up to the last 10 deployed revisions of this Instance.
	// +optional
	// +listType=map
	// +listMapKey=revision
	// +kubebuilder:validation:MaxItems=10
	Revisions []InstanceRevisionSummary `json:"revisions,omitempty"`

	// Conditions: SourceReady (the image resolved), Available (the Deployment
	// runs every replica of the current image) and Ready (both, plus
	// dependencies and domains). See the README for reasons.
	// +optional
	// +listType=map
	// +listMapKey=type
	Conditions []metav1.Condition `json:"conditions,omitempty"`

	// ObservedGeneration is the metadata.generation the status was written for.
	// +optional
	ObservedGeneration int64 `json:"observedGeneration,omitempty"`
}

// Instance is a Component running in one Environment. It lives in the
// Environment's namespace and holds what differs there.
// +kubebuilder:object:root=true
// +kubebuilder:subresource:status
// +kubebuilder:resource:categories=moonrake,shortName=inst
// +kubebuilder:printcolumn:name="Release",type=string,JSONPath=`.spec.release.type`
// +kubebuilder:printcolumn:name="Phase",type=string,JSONPath=`.status.phase`
// +kubebuilder:printcolumn:name="URL",type=string,JSONPath=`.status.url`
// +kubebuilder:printcolumn:name="Digest",type=string,JSONPath=`.status.digest`,priority=1
// +kubebuilder:printcolumn:name="Age",type=date,JSONPath=`.metadata.creationTimestamp`
// +kubebuilder:validation:XValidation:rule="self.metadata.name == self.spec.component",message="name must equal spec.component"
type Instance struct {
	metav1.TypeMeta   `json:",inline"`
	metav1.ObjectMeta `json:"metadata,omitempty"`

	// +required
	Spec InstanceSpec `json:"spec"`

	// +optional
	Status InstanceStatus `json:"status,omitempty"`
}

// InstanceList contains a list of Instance.
// +kubebuilder:object:root=true
type InstanceList struct {
	metav1.TypeMeta `json:",inline"`
	metav1.ListMeta `json:"metadata,omitempty"`
	Items           []Instance `json:"items"`
}

func init() {
	register(&Instance{}, &InstanceList{})
}
