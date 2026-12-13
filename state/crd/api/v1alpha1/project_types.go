package v1alpha1

import (
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// ProjectSpec is the desired state of a Project.
type ProjectSpec struct {
	// DisplayName is the label shown in the UI. Defaults to metadata.name.
	// +optional
	// +kubebuilder:validation:MaxLength=63
	DisplayName string `json:"displayName,omitempty"`

	// Variables are injected into every Component in every Environment of the
	// project. Only plain values are supported.
	// +optional
	// +listType=map
	// +listMapKey=name
	// +kubebuilder:validation:MaxItems=256
	// +kubebuilder:validation:XValidation:rule="self.all(v, has(v.value))",message="project variables support only value; use valueFrom in Component or Instance env"
	Variables []EnvVar `json:"variables,omitempty"`
}

// ProjectPhase summarises the state of a Project.
// +kubebuilder:validation:Enum=Pending;Active;Terminating
type ProjectPhase string

// Project phases.
const (
	ProjectPending     ProjectPhase = "Pending"
	ProjectActive      ProjectPhase = "Active"
	ProjectTerminating ProjectPhase = "Terminating"
)

// ProjectStatus is the observed state of a Project.
type ProjectStatus struct {
	// Namespace holding this Project's Environments and Components.
	// +optional
	Namespace string `json:"namespace,omitempty"`

	// Phase is Pending until the namespace exists, Active after, and
	// Terminating while the Project's namespaces are deleted.
	// +optional
	Phase ProjectPhase `json:"phase,omitempty"`

	// Environments lists the names of the Environments of this project.
	// +optional
	// +listType=set
	Environments []string `json:"environments,omitempty"`

	// Conditions: Ready, true once the namespace exists and
	// status.environments is current; reasons NamespaceConflict,
	// NamespaceTerminating, Terminating.
	// +optional
	// +listType=map
	// +listMapKey=type
	Conditions []metav1.Condition `json:"conditions,omitempty"`

	// ObservedGeneration is the metadata.generation the status was written for.
	// +optional
	ObservedGeneration int64 `json:"observedGeneration,omitempty"`
}

// Project groups Environments and Components. It owns a namespace with the same
// name, where its Environments and Components live.
// +kubebuilder:object:root=true
// +kubebuilder:subresource:status
// +kubebuilder:resource:scope=Cluster,categories=moonrake
// +kubebuilder:printcolumn:name="Display Name",type=string,JSONPath=`.spec.displayName`
// +kubebuilder:printcolumn:name="Phase",type=string,JSONPath=`.status.phase`
// +kubebuilder:printcolumn:name="Ready",type=string,JSONPath=`.status.conditions[?(@.type=="Ready")].status`
// +kubebuilder:printcolumn:name="Age",type=date,JSONPath=`.metadata.creationTimestamp`
// +kubebuilder:validation:XValidation:rule="self.metadata.name.matches('^[a-z]([-a-z0-9]*[a-z0-9])?$')",message="name must be lowercase letters, digits and '-', start with a letter and end with a letter or digit"
// +kubebuilder:validation:XValidation:rule="size(self.metadata.name) <= 61",message="name must be at most 61 characters so environment names fit in 63"
// +kubebuilder:validation:XValidation:rule="!(self.metadata.name in ['default', 'kube', 'moonrake', 'moonrake-plugin']) && !self.metadata.name.startsWith('kube-') && !self.metadata.name.startsWith('moonrake-plugin-')",message="name is reserved: default, kube, moonrake, moonrake-plugin, kube-* and moonrake-plugin-* are reserved namespaces"
type Project struct {
	metav1.TypeMeta   `json:",inline"`
	metav1.ObjectMeta `json:"metadata,omitempty"`

	// +optional
	Spec ProjectSpec `json:"spec,omitempty"`

	// +optional
	Status ProjectStatus `json:"status,omitempty"`
}

// ProjectList contains a list of Project.
// +kubebuilder:object:root=true
type ProjectList struct {
	metav1.TypeMeta `json:",inline"`
	metav1.ListMeta `json:"metadata,omitempty"`
	Items           []Project `json:"items"`
}

func init() {
	register(&Project{}, &ProjectList{})
}
