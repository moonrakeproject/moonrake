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
	// Tag to track. Defaults to the Service's tag.
	// +optional
	// +kubebuilder:validation:MaxLength=128
	// +kubebuilder:validation:Pattern=`^[A-Za-z0-9_][A-Za-z0-9_.-]*$`
	Tag string `json:"tag,omitempty"`

	// Digest to run, e.g. sha256:4f1c....
	// +optional
	// +kubebuilder:validation:Pattern=`^sha256:[a-f0-9]{64}$`
	Digest string `json:"digest,omitempty"`
}

// ServiceInstanceSpec is the desired state of a ServiceInstance.
type ServiceInstanceSpec struct {
	// Service is the name of the Service this is an instance of. It must equal
	// metadata.name.
	// +required
	// +kubebuilder:validation:MinLength=1
	// +kubebuilder:validation:MaxLength=63
	// +kubebuilder:validation:XValidation:rule="self == oldSelf",message="service is immutable"
	Service string `json:"service"`

	// Release says which image version to run for legacy app Services.
	// Optional for plugin-backed Services.
	// +optional
	Release Release `json:"release,omitempty,omitzero"`

	// SchemaVersion is the settings schema version that spec.settings conforms to.
	// +optional
	// +kubebuilder:validation:Minimum=1
	SchemaVersion int32 `json:"schemaVersion,omitempty"`

	// Settings holds per-environment JSON overrides deep-merged over the
	// parent Service's settings.
	// +optional
	Settings *apiextensionsv1.JSON `json:"settings,omitempty"`

	// Replicas overrides the Service's replicas.
	// +optional
	// +kubebuilder:validation:Minimum=0
	Replicas *int32 `json:"replicas,omitempty"`

	// Resources overrides the Service's resources.
	// +optional
	Resources *Resources `json:"resources,omitempty"`

	// Env overrides Service variables with the same name.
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

// ServiceInstancePhase summarises the state of a ServiceInstance.
// +kubebuilder:validation:Enum=Pending;Deploying;Running;Failed
type ServiceInstancePhase string

// ServiceInstance phases.
const (
	PhasePending   ServiceInstancePhase = "Pending"
	PhaseDeploying ServiceInstancePhase = "Deploying"
	PhaseRunning   ServiceInstancePhase = "Running"
	PhaseFailed    ServiceInstancePhase = "Failed"
)

// Outputs are values other Services can read through serviceRef.
type Outputs struct {
	// Host is the in-cluster DNS name.
	// +optional
	Host string `json:"host,omitempty"`

	// Port is the Service's port.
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

// OutputValue holds one output published by a plugin-backed ServiceInstance.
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

// HelmReleaseStatus records the deployed Helm release for a plugin-backed
// ServiceInstance.
type HelmReleaseStatus struct {
	// ReleaseName is the Helm release name in the Environment namespace.
	// +optional
	ReleaseName string `json:"releaseName,omitempty"`

	// Revision is the deployed Helm release revision number.
	// +optional
	Revision int `json:"revision,omitempty"`

	// ChartVersion is the version of the Helm chart deployed.
	// +optional
	ChartVersion string `json:"chartVersion,omitempty"`

	// InputHash fingerprints the rendered chart inputs so identical reconciles
	// do not bump the Helm release revision.
	// +optional
	InputHash string `json:"inputHash,omitempty"`
}

// ServiceInstanceStatus is the observed state of a ServiceInstance.
type ServiceInstanceStatus struct {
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
	Phase ServiceInstancePhase `json:"phase,omitempty"`

	// URL is the public URL, if any.
	// +optional
	URL string `json:"url,omitempty"`

	// ReadyReplicas is the number of ready pods.
	// +optional
	ReadyReplicas int32 `json:"readyReplicas,omitempty"`

	// LastDeployedAt is when the running image or Helm release was last changed.
	// +optional
	LastDeployedAt *metav1.Time `json:"lastDeployedAt,omitempty"`

	// LastResolvedRequest is the last moonrake.io/resolve-requested annotation
	// value the controller acted on.
	// +optional
	LastResolvedRequest string `json:"lastResolvedRequest,omitempty"`

	// Outputs holds legacy app outputs (host, port, internalUrl, url).
	// +optional
	Outputs *Outputs `json:"outputs,omitempty"`

	// ServiceOutputs holds declared outputs for plugin-backed ServiceInstances.
	// Sensitive outputs are marked Sensitive=true with an empty Value and
	// stored in the <instance>-outputs Secret.
	// +optional
	ServiceOutputs map[string]OutputValue `json:"serviceOutputs,omitempty"`

	// HelmRelease records the deployed Helm release for plugin-backed instances.
	// +optional
	HelmRelease *HelmReleaseStatus `json:"helmRelease,omitempty"`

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

// ServiceInstance is a Service running in one Environment. It lives in the
// Environment's namespace and holds what differs there.
// +kubebuilder:object:root=true
// +kubebuilder:subresource:status
// +kubebuilder:resource:categories=moonrake,shortName=si
// +kubebuilder:printcolumn:name="Release",type=string,JSONPath=`.spec.release.type`
// +kubebuilder:printcolumn:name="Phase",type=string,JSONPath=`.status.phase`
// +kubebuilder:printcolumn:name="URL",type=string,JSONPath=`.status.url`
// +kubebuilder:printcolumn:name="Digest",type=string,JSONPath=`.status.digest`,priority=1
// +kubebuilder:printcolumn:name="Age",type=date,JSONPath=`.metadata.creationTimestamp`
// +kubebuilder:validation:XValidation:rule="self.metadata.name == self.spec.service",message="name must equal spec.service"
type ServiceInstance struct {
	metav1.TypeMeta   `json:",inline"`
	metav1.ObjectMeta `json:"metadata,omitempty"`

	// +required
	Spec ServiceInstanceSpec `json:"spec"`

	// +optional
	Status ServiceInstanceStatus `json:"status,omitempty"`
}

// ServiceInstanceList contains a list of ServiceInstance.
// +kubebuilder:object:root=true
type ServiceInstanceList struct {
	metav1.TypeMeta `json:",inline"`
	metav1.ListMeta `json:"metadata,omitempty"`
	Items           []ServiceInstance `json:"items"`
}

func init() {
	register(&ServiceInstance{}, &ServiceInstanceList{})
}
