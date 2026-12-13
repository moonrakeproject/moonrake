package v1alpha1

import (
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// TaskPhase summarizes the lifecycle state of a Task.
// +kubebuilder:validation:Enum=Pending;Running;Succeeded;Failed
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
	// Component names the Component in this Environment that the Task runs for.
	// SecretEnv keys are mounted exclusively from <component>-secrets.
	// +required
	// +kubebuilder:validation:MinLength=1
	// +kubebuilder:validation:MaxLength=63
	// +kubebuilder:validation:Pattern=`^[a-z]([-a-z0-9]*[a-z0-9])?$`
	Component string `json:"component"`

	// Plugin names the installed Plugin that requested this Task.
	// +required
	// +kubebuilder:validation:MinLength=1
	// +kubebuilder:validation:MaxLength=47
	// +kubebuilder:validation:Pattern=`^[a-z]([-a-z0-9]*[a-z0-9])?$`
	Plugin string `json:"plugin"`

	// Image is the container image executed by the Task Job.
	// +required
	// +kubebuilder:validation:MinLength=1
	// +kubebuilder:validation:MaxLength=512
	Image string `json:"image"`

	// Command overrides the container entrypoint.
	// +optional
	// +listType=atomic
	Command []string `json:"command,omitempty"`

	// Args are arguments passed to the container entrypoint.
	// +optional
	// +listType=atomic
	Args []string `json:"args,omitempty"`

	// Env sets plain environment variables on the Task container.
	// +optional
	Env map[string]string `json:"env,omitempty"`

	// SecretEnv maps container environment variable names to keys inside this
	// component's own operator-managed <component>-secrets Secret.
	// +optional
	SecretEnv map[string]string `json:"secretEnv,omitempty"`

	// Labels attaches optional metadata labels to the Task Job.
	// +optional
	Labels map[string]string `json:"labels,omitempty"`

	// TTLSecondsAfterFinished limits the lifetime of the finished Job in seconds.
	// +optional
	// +kubebuilder:default=86400
	// +kubebuilder:validation:Minimum=0
	TTLSecondsAfterFinished *int32 `json:"ttlSecondsAfterFinished,omitempty"`
}

// TaskStatus is the observed state of a Task.
type TaskStatus struct {
	// Phase summarizes the Task execution state.
	// +optional
	Phase TaskPhase `json:"phase,omitempty"`

	// JobName is the name of the Kubernetes Job created for this Task.
	// +optional
	JobName string `json:"jobName,omitempty"`

	// StartedAt is when the underlying Job started executing.
	// +optional
	StartedAt *metav1.Time `json:"startedAt,omitempty"`

	// CompletedAt is when the underlying Job completed.
	// +optional
	CompletedAt *metav1.Time `json:"completedAt,omitempty"`

	// Active is the number of actively running Pods.
	// +optional
	Active int32 `json:"active,omitempty"`

	// Succeeded is the number of Pods that reached Succeeded.
	// +optional
	Succeeded int32 `json:"succeeded,omitempty"`

	// Failed is the number of Pods that reached Failed.
	// +optional
	Failed int32 `json:"failed,omitempty"`

	// Message provides human-readable details about the current Task status.
	// +optional
	Message string `json:"message,omitempty"`

	// ObservedGeneration is the metadata.generation the status was written for.
	// +optional
	ObservedGeneration int64 `json:"observedGeneration,omitempty"`
}

// Task runs a one-shot hardened Kubernetes Job for a Component inside an
// Environment namespace.
// +kubebuilder:object:root=true
// +kubebuilder:subresource:status
// +kubebuilder:resource:scope=Namespaced,categories=moonrake,shortName=mr-task
// +kubebuilder:printcolumn:name="Component",type=string,JSONPath=`.spec.component`
// +kubebuilder:printcolumn:name="Plugin",type=string,JSONPath=`.spec.plugin`
// +kubebuilder:printcolumn:name="Phase",type=string,JSONPath=`.status.phase`
// +kubebuilder:printcolumn:name="Job",type=string,JSONPath=`.status.jobName`
// +kubebuilder:printcolumn:name="Age",type=date,JSONPath=`.metadata.creationTimestamp`
type Task struct {
	metav1.TypeMeta   `json:",inline"`
	metav1.ObjectMeta `json:"metadata,omitempty"`

	// +required
	Spec TaskSpec `json:"spec"`

	// +optional
	Status TaskStatus `json:"status,omitempty"`
}

// TaskList contains a list of Task.
// +kubebuilder:object:root=true
type TaskList struct {
	metav1.TypeMeta `json:",inline"`
	metav1.ListMeta `json:"metadata,omitempty"`
	Items           []Task `json:"items"`
}

func init() {
	register(&Task{}, &TaskList{})
}
