package v1alpha1

import (
	apiextensionsv1 "k8s.io/apiextensions-apiserver/pkg/apis/apiextensions/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// SecretStorePhase summarises the lifecycle state of a SecretStore.
// +kubebuilder:validation:Enum=Pending;Ready;Degraded
type SecretStorePhase string

// SecretStore phases.
const (
	SecretStorePhasePending  SecretStorePhase = "Pending"
	SecretStorePhaseReady    SecretStorePhase = "Ready"
	SecretStorePhaseDegraded SecretStorePhase = "Degraded"
)

// SecretStoreAccess controls which Projects and Environments may consume keys
// from a shared SecretStore. An empty policy matches nothing (fail-closed).
type SecretStoreAccess struct {
	// AllProjects grants access to every Project in the cluster.
	// +optional
	AllProjects bool `json:"allProjects,omitempty"`

	// Projects explicitly lists Project names granted access to this store.
	// +optional
	// +listType=set
	// +kubebuilder:validation:MaxItems=256
	// +kubebuilder:validation:items:MinLength=1
	// +kubebuilder:validation:items:MaxLength=61
	// +kubebuilder:validation:items:Pattern=`^[a-z]([-a-z0-9]*[a-z0-9])?$`
	Projects []string `json:"projects,omitempty"`

	// ProjectSelector grants access to Projects whose metadata.labels match every
	// key/value pair specified here.
	// +optional
	ProjectSelector map[string]string `json:"projectSelector,omitempty"`

	// EnvironmentSelector further restricts access to Environments whose
	// metadata.labels match every key/value pair specified here. When omitted,
	// all Environments of matching Projects have access.
	// +optional
	EnvironmentSelector map[string]string `json:"environmentSelector,omitempty"`
}

// SecretStoreSpec is the desired state of a cluster-scoped SecretStore.
type SecretStoreSpec struct {
	// DisplayName is an optional human-readable label shown in the UI.
	// +optional
	// +kubebuilder:validation:MaxLength=128
	DisplayName string `json:"displayName,omitempty"`

	// Provider identifies the backend secret store driver (for example
	// "kubernetes", "vault", or "aws-sm").
	// +required
	// +kubebuilder:validation:MinLength=1
	// +kubebuilder:validation:MaxLength=63
	// +kubebuilder:validation:Pattern=`^[a-z][a-z0-9-]*$`
	Provider string `json:"provider"`

	// Delivery selects how the runtime delivers secrets to workloads (for
	// example "k8s-secret"). Defaults to the provider's native delivery mechanism.
	// +optional
	// +kubebuilder:validation:MaxLength=63
	Delivery string `json:"delivery,omitempty"`

	// Writable controls whether Moonrake may write or rotate keys in this store.
	// Defaults to true for the built-in kubernetes provider and false for
	// external providers.
	// +optional
	Writable *bool `json:"writable,omitempty"`

	// Access controls which Projects and Environments may consume keys from
	// this store.
	// +optional
	Access SecretStoreAccess `json:"access,omitempty"`

	// Config holds provider-specific non-secret configuration JSON.
	// +optional
	// +kubebuilder:pruning:PreserveUnknownFields
	Config *apiextensionsv1.JSON `json:"config,omitempty"`
}

// SecretKeyMeta describes a single secret key without exposing its value.
type SecretKeyMeta struct {
	// Key is the secret key name.
	// +required
	// +kubebuilder:validation:MinLength=1
	// +kubebuilder:validation:MaxLength=253
	Key string `json:"key"`

	// UpdatedAt records when this key was last written or rotated.
	// +optional
	UpdatedAt metav1.Time `json:"updatedAt,omitempty"`
}

// SecretStoreStatus is the observed state of a SecretStore.
type SecretStoreStatus struct {
	// Phase summarises the store's operational state.
	// +optional
	Phase SecretStorePhase `json:"phase,omitempty"`

	// MatchedProjects lists the Project names currently matched by spec.access.
	// +optional
	// +listType=set
	MatchedProjects []string `json:"matchedProjects,omitempty"`

	// KeyCount is the number of secret keys currently stored in this backend.
	// +optional
	KeyCount int32 `json:"keyCount,omitempty"`

	// Keys lists key names and last-updated timestamps (never values).
	// +optional
	// +listType=map
	// +listMapKey=key
	Keys []SecretKeyMeta `json:"keys,omitempty"`

	// Conditions report detailed reconciliation state.
	// +optional
	// +listType=map
	// +listMapKey=type
	Conditions []metav1.Condition `json:"conditions,omitempty"`

	// ObservedGeneration is the metadata.generation the status was written for.
	// +optional
	ObservedGeneration int64 `json:"observedGeneration,omitempty"`
}

// SecretStore configures a cluster-scoped shared or pluggable secret store.
// +kubebuilder:object:root=true
// +kubebuilder:subresource:status
// +kubebuilder:resource:scope=Cluster,categories=moonrake
// +kubebuilder:printcolumn:name="Provider",type=string,JSONPath=`.spec.provider`
// +kubebuilder:printcolumn:name="Phase",type=string,JSONPath=`.status.phase`
// +kubebuilder:printcolumn:name="Keys",type=integer,JSONPath=`.status.keyCount`
// +kubebuilder:printcolumn:name="Age",type=date,JSONPath=`.metadata.creationTimestamp`
// +kubebuilder:validation:XValidation:rule="self.metadata.name.matches('^[a-z]([-a-z0-9]*[a-z0-9])?$')",message="name must be lowercase letters, digits and '-', start with a letter and end with a letter or digit"
// +kubebuilder:validation:XValidation:rule="size(self.metadata.name) <= 32",message="name must be at most 32 characters so moonrake-store-<name>-sealed-secrets fits in 63"
// +kubebuilder:validation:XValidation:rule="self.metadata.name != 'default'",message="name 'default' is reserved for the built-in scoped secret store"
type SecretStore struct {
	metav1.TypeMeta   `json:",inline"`
	metav1.ObjectMeta `json:"metadata,omitempty"`

	// +required
	Spec SecretStoreSpec `json:"spec"`

	// +optional
	Status SecretStoreStatus `json:"status,omitempty"`
}

// SecretStoreList contains a list of SecretStore.
// +kubebuilder:object:root=true
type SecretStoreList struct {
	metav1.TypeMeta `json:",inline"`
	metav1.ListMeta `json:"metadata,omitempty"`
	Items           []SecretStore `json:"items"`
}

func init() {
	register(&SecretStore{}, &SecretStoreList{})
}
