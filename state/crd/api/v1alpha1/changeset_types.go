package v1alpha1

import (
	apiextensionsv1 "k8s.io/apiextensions-apiserver/pkg/apis/apiextensions/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

const (
	// ChangesetPendingName is the singleton name of the active Changeset in an
	// Environment namespace.
	ChangesetPendingName = "pending"

	// ChangesetSecretsSuffix is appended to a Changeset name to form its
	// companion Secret suffix.
	ChangesetSecretsSuffix = "-secrets"

	// ChangesetSecretsName is the legacy companion Secret name holding staged
	// secret values for Changeset/pending in an Environment namespace.
	ChangesetSecretsName = "changeset-pending-secrets"

	// ChangesetSealedSecretsConfigMap is the companion ConfigMap holding sealed
	// staged secret ciphertexts for Changeset/pending in an Environment namespace.
	ChangesetSealedSecretsConfigMap = "changeset-pending-sealed-secrets"

	// SecretTypeChangeset labels companion Secrets holding staged Changeset
	// secret values.
	SecretTypeChangeset = "changeset"
)

// StagedChangeOp identifies the mutation staged inside a Changeset.
// +kubebuilder:validation:Enum=create;update;delete
type StagedChangeOp string

// StagedChange operations.
const (
	StagedChangeCreate StagedChangeOp = "create"
	StagedChangeUpdate StagedChangeOp = "update"
	StagedChangeDelete StagedChangeOp = "delete"
)

// StagedChangeKind identifies the Moonrake resource kind targeted by a staged change.
// +kubebuilder:validation:Enum=component;instance;secret;instanceSecret;environment
type StagedChangeKind string

// StagedChange kinds.
const (
	StagedChangeKindComponent      StagedChangeKind = "component"
	StagedChangeKindInstance       StagedChangeKind = "instance"
	StagedChangeKindSecret         StagedChangeKind = "secret"
	StagedChangeKindInstanceSecret StagedChangeKind = "instanceSecret"
	StagedChangeKindEnvironment    StagedChangeKind = "environment"
)

// StagedChange records one pending edit inside an Environment Changeset prior to deploy.
type StagedChange struct {
	// Kind is the Moonrake resource kind targeted by this staged edit.
	// +required
	Kind StagedChangeKind `json:"kind"`

	// Name is the target resource or secret key name (for instanceSecret, "<instance>/<KEY>").
	// +required
	// +kubebuilder:validation:MinLength=1
	// +kubebuilder:validation:MaxLength=320
	Name string `json:"name"`

	// Operation is the mutation to apply on deploy (create, update, or delete).
	// +required
	Operation StagedChangeOp `json:"operation"`

	// Patch holds non-secret fields to apply on deploy. For secrets, Patch stores
	// key names only and never secret values.
	// +optional
	Patch *apiextensionsv1.JSON `json:"patch,omitempty"`

	// SecretRef references the companion Secret holding staged secret values.
	// +optional
	SecretRef string `json:"secretRef,omitempty"`

	// Actor is the username that last staged or updated this change.
	// +optional
	Actor string `json:"actor,omitempty"`

	// UpdatedAt is when this staged change was last updated.
	// +optional
	UpdatedAt metav1.Time `json:"updatedAt,omitempty"`
}

// ChangesetSpec is the desired state of a Changeset.
type ChangesetSpec struct {
	// Changes lists pending staged edits to apply when the Changeset is deployed.
	// +optional
	// +listType=atomic
	Changes []StagedChange `json:"changes,omitempty"`
}

// Changeset holds pending staged edits for a single Environment prior to deploy.
// It lives in the Environment's namespace under the singleton name "pending".
// +kubebuilder:object:root=true
// +kubebuilder:resource:scope=Namespaced,categories=moonrake,shortName=mr-cs
// +kubebuilder:printcolumn:name="Age",type=date,JSONPath=`.metadata.creationTimestamp`
type Changeset struct {
	metav1.TypeMeta   `json:",inline"`
	metav1.ObjectMeta `json:"metadata,omitempty"`

	// +optional
	Spec ChangesetSpec `json:"spec,omitempty"`
}

// ChangesetList contains a list of Changeset.
// +kubebuilder:object:root=true
type ChangesetList struct {
	metav1.TypeMeta `json:",inline"`
	metav1.ListMeta `json:"metadata,omitempty"`
	Items           []Changeset `json:"items"`
}

func init() {
	register(&Changeset{}, &ChangesetList{})
}
