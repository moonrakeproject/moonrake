package v1alpha1

import (
	"fmt"

	"k8s.io/apimachinery/pkg/api/resource"
)

// Labels, annotations and finalizers set by the operator.
const (
	LabelProject     = "moonrake.io/project"
	LabelEnvironment = "moonrake.io/environment"
	LabelComponent   = "moonrake.io/component"
	LabelInstance    = "moonrake.io/instance"
	LabelPlugin      = "moonrake.io/plugin"

	// PluginNamespacePrefix prefixes every dedicated Plugin runtime namespace
	// (moonrake-plugin-<name>).
	PluginNamespacePrefix = "moonrake-plugin-"

	// LabelManagedBy marks every object the operator creates.
	LabelManagedBy = "app.kubernetes.io/managed-by"
	ManagedByValue = "moonrake-operator"

	// EnvironmentVariablesSecret holds the merged Project and Environment
	// variables in each Environment's namespace.
	EnvironmentVariablesSecret = "moonrake-environment-variables"

	// OutputsSecretSuffix is appended to an Instance name to form the
	// Secret name that holds its sensitive outputs in the Environment namespace.
	OutputsSecretSuffix = "-outputs"

	// SecretsSecretSuffix is appended to an Instance/Component name to form the
	// Secret name that holds its operator-generated immutable secrets.
	SecretsSecretSuffix = "-secrets"

	// AnnotationResolveRequested is set on an Instance by the webhook
	// receiver to the GitHub delivery ID that asked for the tracked tag to be
	// resolved again. The controller resolves when it differs from
	// status.lastResolvedRequest.
	AnnotationResolveRequested = "moonrake.io/resolve-requested"

	// AnnotationPreMigrationBackup records the previous raw settings JSON
	// before an automatic schema migration updates spec.settings.
	AnnotationPreMigrationBackup = "moonrake.io/pre-migration-backup"

	// AnnotationSettingsBackupPrefix prefixes versioned settings snapshots
	// recorded before an automatic schema migration (moonrake.io/settings-backup-v<N>).
	AnnotationSettingsBackupPrefix = "moonrake.io/settings-backup-v"

	// FinalizerNamespace deletes the namespace a Project or Environment owns
	// when it is deleted.
	FinalizerNamespace = "moonrake.io/namespace"

	// FinalizerInstances deletes a Component's Instances, which live in
	// other namespaces and so cannot be garbage collected through owner
	// references.
	FinalizerInstances = "moonrake.io/instances"

	// FinalizerWorkload cleans up operator-managed RBAC and outputs Secrets
	// for a plugin-backed Instance before the instance is deleted.
	FinalizerWorkload = "moonrake.io/workload"

	// FinalizerPlugin blocks deleting a Plugin while dependents exist (unless
	// forced) and cleans up its runtime namespace and RBAC before removal.
	FinalizerPlugin = "moonrake.io/plugin"

	// AnnotationForceRemove on a Plugin allows deletion to proceed even when
	// Components still reference component types contributed by the Plugin.
	AnnotationForceRemove = "moonrake.io/force-remove"

	// AnnotationOwnerUID records the UID of the Environment that owns a
	// namespace. A namespace is only adopted when it matches.
	AnnotationOwnerUID = "moonrake.io/owner-uid"

	// AnnotationLastActor is set by the UI backend to the identity that last
	// deployed, promoted or edited an Instance.
	AnnotationLastActor = "moonrake.io/last-actor"

	// AnnotationAllowedProjects on a shared registry Secret in the operator's
	// namespace lists the Projects allowed to use it, comma separated. Unset
	// or "*" allows every Project.
	AnnotationAllowedProjects = "moonrake.io/projects"

	// LabelPropagated marks Roles and RoleBindings the operator copied from a
	// Project's namespace into its Environment namespaces.
	LabelPropagated = "moonrake.io/propagated"

	// AnnotationPropagatedFrom names the source Role or RoleBinding of a copy.
	AnnotationPropagatedFrom = "moonrake.io/propagated-from"

	// LabelActionGrant marks a single-action Role and its RoleBinding in a
	// Project namespace for propagation into the Project's Environment namespaces.
	LabelActionGrant = "moonrake.io/action-grant"

	// FieldManager is the server-side apply field manager.
	FieldManager = "moonrake-operator"
)

// ClusterRoles that grant access to Moonrake. A RoleBinding to one of them in a
// Project's namespace covers the whole Project; one in an Environment's
// namespace covers that Environment only.
const (
	RoleAdmin    = "moonrake-admin"
	RoleEditor   = "moonrake-editor"
	RoleDeployer = "moonrake-deployer"
	RoleViewer   = "moonrake-viewer"

	// UIRoleBinding is the legacy RoleBinding name cleaned up by the operator
	// in Project and Environment namespaces.
	UIRoleBinding = "moonrake-ui"
)

// AccessRoles are the ClusterRoles the operator propagates from a Project's
// namespace into its Environment namespaces.
var AccessRoles = []string{RoleAdmin, RoleEditor, RoleDeployer, RoleViewer}

// EnvironmentNamespace is the namespace of an Environment's Instances.
func EnvironmentNamespace(project, environment string) string {
	return project + "-" + environment
}

// PluginNamespace is the dedicated runtime namespace of a Plugin.
func PluginNamespace(name string) string {
	return PluginNamespacePrefix + name
}

// SettingsBackupAnnotation returns the versioned backup annotation key
// (moonrake.io/settings-backup-v<version>) for a pre-migration settings snapshot.
func SettingsBackupAnnotation(version int32) string {
	return fmt.Sprintf("%s%d", AnnotationSettingsBackupPrefix, version)
}

// Condition types.
const (
	ConditionReady               = "Ready"
	ConditionSourceReady         = "SourceReady"
	ConditionAvailable           = "Available"
	ConditionAPICompatible       = "ApiCompatible"
	ConditionPermissionsApproved = "PermissionsApproved"
	ConditionDependentsClear     = "DependentsClear"
)

// Condition reasons.
const (
	ReasonReconciled             = "Reconciled"
	ReasonTerminating            = "Terminating"
	ReasonProjectNotFound        = "ProjectNotFound"
	ReasonNamespaceConflict      = "NamespaceConflict"
	ReasonNamespaceTerminating   = "NamespaceTerminating"
	ReasonDependencyNotReady     = "DependencyNotReady"
	ReasonComponentNotFound      = "ComponentNotFound"
	ReasonEnvironmentNotFound    = "EnvironmentNotFound"
	ReasonResolved               = "Resolved"
	ReasonResolveFailed          = "ResolveFailed"
	ReasonPullSecretNotFound     = "PullSecretNotFound"
	ReasonPullSecretNotAllowed   = "PullSecretNotAllowed"
	ReasonPullSecretInvalid      = "PullSecretInvalid"
	ReasonDeploying              = "Deploying"
	ReasonAvailable              = "Available"
	ReasonRolloutFailed          = "RolloutFailed"
	ReasonGatewayNotConfigured   = "GatewayNotConfigured"
	ReasonGatewayNotFound        = "GatewayNotFound"
	ReasonRouteNotAccepted       = "RouteNotAccepted"
	ReasonInvalidRef             = "InvalidRef"
	ReasonInspectFailed          = "InspectFailed"
	ReasonFetchFailed            = "FetchFailed"
	ReasonIncompatibleAPI        = "IncompatibleAPI"
	ReasonAPICompatible          = "ApiCompatible"
	ReasonPermissionsNotApproved = "PermissionsNotApproved"
	ReasonPermissionsApproved    = "PermissionsApproved"
	ReasonPermissionsForbidden   = "PermissionsForbidden"
	ReasonPluginDisabled         = "PluginDisabled"
	ReasonBackendDeployFailed    = "BackendDeployFailed"
	ReasonDependentsExist        = "DependentsExist"
	ReasonDependentsClear        = "DependentsClear"
	ReasonInvalidSettings        = "InvalidSettings"
	ReasonMigrationFailed        = "MigrationFailed"
	ReasonPluginNotFound         = "PluginNotFound"
	ReasonPluginNotInScope       = "PluginNotInScope"
	ReasonPluginNotReady         = "PluginNotReady"
	ReasonMissingCRD             = "MissingCRD"
	ReasonProviderUnavailable    = "ProviderUnavailable"
	ReasonProviderImmutable      = "ProviderImmutable"
)

// EnvVar is an environment variable: a name plus exactly one of value or
// valueFrom.
// +kubebuilder:validation:XValidation:rule="has(self.value) != has(self.valueFrom)",message="exactly one of value or valueFrom must be set"
type EnvVar struct {
	// Name of the variable.
	// +required
	// +kubebuilder:validation:MaxLength=256
	// +kubebuilder:validation:Pattern=`^[A-Za-z_][A-Za-z0-9_]*$`
	Name string `json:"name"`

	// Value is a plain value.
	// +optional
	// +kubebuilder:validation:MaxLength=32768
	Value *string `json:"value,omitempty"`

	// ValueFrom reads the value from another Component or a Secret.
	// +optional
	ValueFrom *EnvVarSource `json:"valueFrom,omitempty"`
}

// EnvVarSource holds exactly one of componentRef or secretRef.
// +kubebuilder:validation:XValidation:rule="has(self.componentRef) != has(self.secretRef)",message="exactly one of componentRef or secretRef must be set"
type EnvVarSource struct {
	// ComponentRef reads an output of another Component's instance in the same
	// Environment.
	// +optional
	ComponentRef *ComponentRef `json:"componentRef,omitempty"`

	// SecretRef reads a key of a Secret in the Environment's namespace.
	// +optional
	SecretRef *SecretKeyRef `json:"secretRef,omitempty"`
}

// ComponentOutput names a value an Instance publishes in status.outputs
// or status.componentOutputs.
// +kubebuilder:validation:MinLength=1
// +kubebuilder:validation:MaxLength=128
// +kubebuilder:validation:Pattern=`^[A-Za-z_][A-Za-z0-9_]*$`
type ComponentOutput string

// Component outputs.
const (
	OutputHost        ComponentOutput = "host"
	OutputPort        ComponentOutput = "port"
	OutputInternalURL ComponentOutput = "internalUrl"
	OutputURL         ComponentOutput = "url"
)

// ComponentRef points at another Component of the same Project by its name.
type ComponentRef struct {
	// Name of the Component.
	// +required
	// +kubebuilder:validation:MinLength=1
	// +kubebuilder:validation:MaxLength=63
	Name string `json:"name"`

	// Output to read.
	// +required
	Output ComponentOutput `json:"output"`
}

// SecretKeyRef points at one key of a Secret.
type SecretKeyRef struct {
	// Name of the Secret.
	// +required
	// +kubebuilder:validation:MinLength=1
	// +kubebuilder:validation:MaxLength=253
	Name string `json:"name"`

	// Key within the Secret.
	// +required
	// +kubebuilder:validation:MinLength=1
	// +kubebuilder:validation:MaxLength=253
	Key string `json:"key"`
}

// Resources sets the CPU and memory of each replica. Both are applied as
// requests and limits.
type Resources struct {
	// CPU per replica, e.g. 250m.
	// +optional
	CPU *resource.Quantity `json:"cpu,omitempty"`

	// Memory per replica, e.g. 256Mi.
	// +optional
	Memory *resource.Quantity `json:"memory,omitempty"`
}
