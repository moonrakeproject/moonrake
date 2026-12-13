package controller

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"maps"
	"slices"
	"strconv"
	"strings"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	rbacv1 "k8s.io/api/rbac/v1"
	"k8s.io/apimachinery/pkg/api/equality"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/apimachinery/pkg/util/intstr"
	corev1ac "k8s.io/client-go/applyconfigurations/core/v1"
	metav1ac "k8s.io/client-go/applyconfigurations/meta/v1"
	"k8s.io/utils/ptr"
	ctrl "sigs.k8s.io/controller-runtime"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/controller/controllerutil"
	"sigs.k8s.io/controller-runtime/pkg/handler"
	"sigs.k8s.io/controller-runtime/pkg/reconcile"

	"github.com/moonrakeproject/moonrake/packages/core/oci"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
	"github.com/moonrakeproject/moonrake/runtimes/kubernetes/operator/internal/k8sbackend"
	v1alpha1 "github.com/moonrakeproject/moonrake/state/crd/api/v1alpha1"
)

const (
	// PluginTokenSecretName is the Secret in moonrake-plugin-<name> holding the
	// shared token sent in X-Moonrake-Plugin-Token requests from the UI backend.
	PluginTokenSecretName = "moonrake-plugin-token"
	// PluginTokenSecretKey is the data key inside PluginTokenSecretName.
	PluginTokenSecretKey = "token"
	// PluginPullSecretName is the synced dockerconfigjson Secret in
	// moonrake-plugin-<name> when Plugin.spec.pullSecretRef is set.
	PluginPullSecretName = "moonrake-plugin-pull"
	// PluginIsolationNetworkPolicyName is the default isolation NetworkPolicy
	// installed in every plugin runtime namespace.
	PluginIsolationNetworkPolicyName = "plugin-isolation"
	// DefaultPluginBackendPort is the default ConnectRPC backend port when not
	// explicitly configured in the plugin manifest.
	DefaultPluginBackendPort int32 = oci.DefaultBackendPort
	// DefaultPluginBackendHealthPath is the default HTTP health check path when
	// not explicitly configured in the plugin manifest.
	DefaultPluginBackendHealthPath = oci.DefaultBackendHealthPath

	pluginTokenRandomBytes                 = 32
	uiComponentLabelKey                    = "app.kubernetes.io/component"
	uiComponentLabelValue                  = "ui"
	uiBackendPort                    int32 = 8080
	pluginBackendComponentLabelValue       = "plugin-backend"
	namespaceMetadataLabel                 = "kubernetes.io/metadata.name"

	// pluginInspectTimeout bounds remote OCI manifest inspection calls so an
	// unresponsive registry cannot stall the reconcile worker indefinitely.
	pluginInspectTimeout = 30 * time.Second
	// pluginFetchTimeout bounds remote OCI artifact download calls.
	pluginFetchTimeout = 2 * time.Minute
)

// PluginPuller resolves, inspects, and caches Moonrake OCI 1.1 plugin artifacts.
type PluginPuller interface {
	Inspect(ctx context.Context, ref string, pullSecretBytes []byte) (*oci.InspectResult, error)
	Fetch(ctx context.Context, ref string, pullSecretBytes []byte) (*oci.CachedArtifact, error)
}

// DependentsChecker counts Moonrake Components and Instances that still
// depend on a Plugin before removal.
type DependentsChecker interface {
	CountDependents(ctx context.Context, pluginName string) (int, error)
}

// LabelDependentsChecker counts Components and Instances labelled with
// moonrake.io/plugin=<name>.
type LabelDependentsChecker struct {
	client.Reader
}

// CountDependents returns the number of Components and uncounted Instances
// carrying label moonrake.io/plugin=<pluginName>.
func (c LabelDependentsChecker) CountDependents(ctx context.Context, pluginName string) (int, error) {
	selector := client.MatchingLabels{v1alpha1.LabelPlugin: pluginName}

	var components v1alpha1.ComponentList
	if err := c.List(ctx, &components, selector); err != nil {
		return 0, fmt.Errorf("list dependent components: %w", err)
	}
	seenComponents := make(map[string]struct{}, len(components.Items))
	count := 0
	for i := range components.Items {
		comp := &components.Items[i]
		seenComponents[comp.Namespace+"/"+comp.Name] = struct{}{}
		count++
	}

	var instances v1alpha1.InstanceList
	if err := c.List(ctx, &instances, selector); err != nil {
		return 0, fmt.Errorf("list dependent instances: %w", err)
	}
	for i := range instances.Items {
		inst := &instances.Items[i]
		proj := inst.Labels[v1alpha1.LabelProject]
		compName := inst.Labels[v1alpha1.LabelComponent]
		if compName == "" {
			compName = inst.Spec.Component
		}
		if proj != "" && compName != "" {
			if _, alreadyCounted := seenComponents[proj+"/"+compName]; alreadyCounted {
				continue
			}
		}
		count++
	}

	return count, nil
}

// PluginReconciler reconciles Plugin resources: inspecting OCI 1.1 artifacts,
// enforcing API compatibility and capability approval, isolating plugin
// runtimes in moonrake-plugin-<name>, reconciling hardened Kubernetes-free
// backend Deployments and Services directly, provisioning aggregated action
// ClusterRoles, and safely removing plugins without deleting user workloads.
type PluginReconciler struct {
	client.Client
	// APIReader reads user pull Secrets and existing plugin token Secrets
	// directly from the API server without relying on the filtered Secret cache.
	APIReader client.Reader
	Puller    PluginPuller
	// Dependents optionally overrides the default LabelDependentsChecker.
	Dependents DependentsChecker
	// OperatorNamespace holds optional plugin pull secrets and the UI backend.
	OperatorNamespace string
	// UIServiceAccount is the UI backend's ServiceAccount granted get-only
	// access to moonrake-plugin-token in each plugin namespace. Defaults to
	// <OperatorNamespace>/moonrake-ui.
	UIServiceAccount types.NamespacedName
}

// +kubebuilder:rbac:groups=moonrake.io,resources=plugins,verbs=get;list;watch;update;patch
// +kubebuilder:rbac:groups=moonrake.io,resources=plugins/status,verbs=get;update;patch
// +kubebuilder:rbac:groups=moonrake.io,resources=plugins/finalizers,verbs=update
// +kubebuilder:rbac:groups="",resources=namespaces,verbs=get;list;watch;create;update;patch;delete
// +kubebuilder:rbac:groups="",resources=serviceaccounts,verbs=get;list;watch;create;update;patch;delete
// +kubebuilder:rbac:groups="",resources=secrets,verbs=get;list;watch;create;update;patch;delete
// +kubebuilder:rbac:groups="",resources=configmaps;services;persistentvolumeclaims,verbs=get;list;watch;create;update;patch;delete
// +kubebuilder:rbac:groups="",resources=pods,verbs=get;list;watch;delete
// +kubebuilder:rbac:groups="",resources=pods/log;events,verbs=get;list;watch
// +kubebuilder:rbac:groups=apps,resources=deployments;statefulsets;daemonsets;replicasets,verbs=get;list;watch;create;update;patch;delete
// +kubebuilder:rbac:groups=batch,resources=jobs;cronjobs,verbs=get;list;watch;create;update;patch;delete
// +kubebuilder:rbac:groups=networking.k8s.io,resources=networkpolicies,verbs=get;list;watch;create;update;patch;delete
// +kubebuilder:rbac:groups=autoscaling,resources=horizontalpodautoscalers,verbs=get;list;watch;create;update;patch;delete
// +kubebuilder:rbac:groups=policy,resources=poddisruptionbudgets,verbs=get;list;watch;create;update;patch;delete
// +kubebuilder:rbac:groups=rbac.authorization.k8s.io,resources=clusterroles,verbs=get;list;watch;create;update;patch;delete
// +kubebuilder:rbac:groups=rbac.authorization.k8s.io,resources=roles;rolebindings,verbs=get;list;watch;create;update;patch;delete

// Reconcile brings a Plugin's runtime namespace, backend release, RBAC, and
// status in line with its spec.
func (r *PluginReconciler) Reconcile(ctx context.Context, req ctrl.Request) (ctrl.Result, error) {
	var plugin v1alpha1.Plugin
	if err := r.Get(ctx, req.NamespacedName, &plugin); err != nil {
		return ctrl.Result{}, client.IgnoreNotFound(err)
	}
	if !plugin.DeletionTimestamp.IsZero() {
		return r.finalize(ctx, &plugin)
	}
	if err := r.ensureFinalizer(ctx, &plugin); err != nil {
		return ctrl.Result{}, err
	}

	status := plugin.Status.DeepCopy()
	status.ObservedGeneration = plugin.Generation
	result, err := r.reconcile(ctx, &plugin, status)
	return result, errors.Join(err, applyStatus(ctx, r, &plugin, status))
}

func (r *PluginReconciler) reconcile(ctx context.Context, plugin *v1alpha1.Plugin, status *v1alpha1.PluginStatus) (ctrl.Result, error) {
	setCond := func(condType string, condStatus metav1.ConditionStatus, reason, message string) {
		meta.SetStatusCondition(&status.Conditions, metav1.Condition{
			Type:               condType,
			Status:             condStatus,
			Reason:             reason,
			Message:            message,
			ObservedGeneration: plugin.Generation,
		})
	}
	fail := func(phase v1alpha1.PluginPhase, reason, message string) {
		status.Phase = phase
		setReady(&status.Conditions, plugin.Generation, metav1.ConditionFalse, reason, message)
	}

	// 1. Disabled check runs BEFORE pull-secret lookup, OCI inspect, and
	// permission approval so disabling an unreachable, incompatible, or
	// unapproved plugin always tears down runtime resources and RBAC cleanly.
	if plugin.Spec.Enabled != nil && !*plugin.Spec.Enabled {
		pluginNS := v1alpha1.PluginNamespace(plugin.Name)
		if err := r.deletePluginBackend(ctx, plugin.Name, pluginNS); err != nil {
			return ctrl.Result{}, fmt.Errorf("clean up disabled plugin backend: %w", err)
		}
		if err := r.deletePluginUITokenRBAC(ctx, plugin.Name, pluginNS); err != nil {
			return ctrl.Result{}, err
		}
		if err := r.deleteActionClusterRoles(ctx, plugin.Name); err != nil {
			return ctrl.Result{}, err
		}
		status.BackendEndpoint = ""
		fail(v1alpha1.PluginPhasePending, v1alpha1.ReasonPluginDisabled, "plugin is disabled")
		return ctrl.Result{}, nil
	}

	// 2. Pull optional pullSecretRef from OperatorNamespace via uncached APIReader.
	pullSecretBytes, secretReason, secretMsg, err := r.readPullSecret(ctx, plugin)
	if err != nil {
		return ctrl.Result{}, err
	}
	if secretReason != "" {
		phase := v1alpha1.PluginPhasePending
		if secretReason == v1alpha1.ReasonPullSecretInvalid {
			phase = v1alpha1.PluginPhaseFailed
		}
		fail(phase, secretReason, secretMsg)
		return ctrl.Result{RequeueAfter: retryAfter}, nil
	}

	// 3. Inspect OCI artifact manifest and verify API version compatibility.
	inspectCtx, cancelInspect := context.WithTimeout(ctx, pluginInspectTimeout)
	defer cancelInspect()
	inspect, err := r.Puller.Inspect(inspectCtx, plugin.Spec.Ref, pullSecretBytes)
	if err != nil {
		switch {
		case errors.Is(err, oci.ErrIncompatibleAPI):
			setCond(v1alpha1.ConditionAPICompatible, metav1.ConditionFalse, v1alpha1.ReasonIncompatibleAPI, err.Error())
			fail(v1alpha1.PluginPhaseIncompatible, v1alpha1.ReasonIncompatibleAPI, err.Error())
			return ctrl.Result{}, nil
		case errors.Is(err, oci.ErrInvalidReference):
			fail(v1alpha1.PluginPhaseFailed, v1alpha1.ReasonInvalidRef, err.Error())
			return ctrl.Result{}, nil
		default:
			phase := v1alpha1.PluginPhaseFailed
			if status.ResolvedDigest != "" {
				phase = v1alpha1.PluginPhaseDegraded
			}
			fail(phase, v1alpha1.ReasonInspectFailed, err.Error())
			return ctrl.Result{RequeueAfter: retryAfter}, nil
		}
	}

	if !inspect.Compatible {
		reasonMsg := inspect.IncompatibleReason
		if reasonMsg == "" {
			reasonMsg = fmt.Sprintf("incompatible plugin API version %q", inspect.Manifest.PluginAPIVersion)
		}
		setCond(v1alpha1.ConditionAPICompatible, metav1.ConditionFalse, v1alpha1.ReasonIncompatibleAPI, reasonMsg)
		fail(v1alpha1.PluginPhaseIncompatible, v1alpha1.ReasonIncompatibleAPI, reasonMsg)
		return ctrl.Result{}, nil
	}

	setCond(v1alpha1.ConditionAPICompatible, metav1.ConditionTrue, v1alpha1.ReasonAPICompatible,
		fmt.Sprintf("plugin API version %s is compatible", inspect.Manifest.PluginAPIVersion))

	// Always expose newly declared capabilities and runtime permissions so
	// admins can review and approve them. On initial install (no prior version
	// running yet), also surface the inspected metadata immediately. On upgrade,
	// keep the prior running version metadata intact until approval succeeds.
	declaredCaps := toV1Alpha1Capabilities(inspect.Summaries.DeclaredCapabilities)
	status.DeclaredCapabilities = declaredCaps
	approvedK8sCRDs := plugin.Spec.ApprovedRuntimePermissions[k8sbackend.RuntimeName]
	provEval, evalErr := evaluateManifestProviders(inspect.Manifest, r.RESTMapper(), approvedK8sCRDs)
	if evalErr != nil {
		fail(v1alpha1.PluginPhaseFailed, v1alpha1.ReasonInspectFailed, evalErr.Error())
		return ctrl.Result{}, nil
	}
	if len(provEval.declaredK8sCRDs) > 0 {
		status.DeclaredRuntimePermissions = map[string][]string{
			k8sbackend.RuntimeName: provEval.declaredK8sCRDs,
		}
	} else {
		status.DeclaredRuntimePermissions = nil
	}
	if status.ResolvedDigest == "" {
		applyInspectMetadata(status, inspect)
		status.ComponentTypes = provEval.componentTypes
	}

	// 4. Capability & runtime permission approval gate.
	if err := validateCapabilities(plugin.Spec.ApprovedCapabilities); err != nil {
		setCond(v1alpha1.ConditionPermissionsApproved, metav1.ConditionFalse, v1alpha1.ReasonPermissionsForbidden, err.Error())
		fail(v1alpha1.PluginPhaseFailed, v1alpha1.ReasonPermissionsForbidden, err.Error())
		return ctrl.Result{}, nil
	}

	unapproved := unapprovedCapabilities(declaredCaps, plugin.Spec.ApprovedCapabilities)
	if len(unapproved) > 0 {
		msg := fmt.Sprintf("plugin declares unapproved capabilities: %s", formatCapabilities(unapproved))
		setCond(v1alpha1.ConditionPermissionsApproved, metav1.ConditionFalse, v1alpha1.ReasonPermissionsNotApproved, msg)
		fail(v1alpha1.PluginPhasePendingApproval, v1alpha1.ReasonPermissionsNotApproved, msg)
		return ctrl.Result{}, nil
	}

	if len(provEval.blockingMissingCRDs) > 0 {
		msg := fmt.Sprintf("required Kubernetes CRD(s) not installed: %s", strings.Join(provEval.blockingMissingCRDs, ", "))
		fail(v1alpha1.PluginPhaseIncompatible, v1alpha1.ReasonMissingCRD, msg)
		return ctrl.Result{}, nil
	}

	if len(provEval.blockingUnapprovedCRDs) > 0 {
		msg := fmt.Sprintf("plugin declares unapproved Kubernetes CRDs: %s", strings.Join(provEval.blockingUnapprovedCRDs, ", "))
		setCond(v1alpha1.ConditionPermissionsApproved, metav1.ConditionFalse, v1alpha1.ReasonPermissionsNotApproved, msg)
		fail(v1alpha1.PluginPhasePendingApproval, v1alpha1.ReasonPermissionsNotApproved, msg)
		return ctrl.Result{}, nil
	}

	approvedMsg := "no platform capabilities declared"
	if len(declaredCaps) > 0 || len(provEval.declaredK8sCRDs) > 0 {
		approvedMsg = "all declared capabilities and runtime permissions are approved"
	}
	setCond(v1alpha1.ConditionPermissionsApproved, metav1.ConditionTrue, v1alpha1.ReasonPermissionsApproved, approvedMsg)

	// 5. Full artifact fetch (pinned to the inspected digest) & isolated runtime namespace.
	fetchRef, err := oci.RefWithDigest(plugin.Spec.Ref, inspect.Digest)
	if err != nil {
		fail(v1alpha1.PluginPhaseFailed, v1alpha1.ReasonInvalidRef, err.Error())
		return ctrl.Result{}, nil
	}
	fetchCtx, cancelFetch := context.WithTimeout(ctx, pluginFetchTimeout)
	defer cancelFetch()
	artifact, err := r.Puller.Fetch(fetchCtx, fetchRef, pullSecretBytes)
	if err != nil {
		phase := v1alpha1.PluginPhaseFailed
		if status.ResolvedDigest != "" {
			phase = v1alpha1.PluginPhaseDegraded
		}
		fail(phase, v1alpha1.ReasonFetchFailed, err.Error())
		return ctrl.Result{RequeueAfter: retryAfter}, nil
	}

	applyArtifactMetadata(status, artifact)
	status.ComponentTypes = provEval.componentTypes
	if len(provEval.declaredK8sCRDs) > 0 {
		status.DeclaredRuntimePermissions = map[string][]string{
			k8sbackend.RuntimeName: provEval.declaredK8sCRDs,
		}
	} else {
		status.DeclaredRuntimePermissions = nil
	}

	pluginNS := v1alpha1.PluginNamespace(plugin.Name)
	nsReason, nsMsg, err := r.reconcileRuntimeNamespace(ctx, plugin, pluginNS)
	if err != nil {
		return ctrl.Result{}, err
	}
	if nsReason != "" {
		phase := v1alpha1.PluginPhaseFailed
		if nsReason == v1alpha1.ReasonNamespaceTerminating {
			phase = v1alpha1.PluginPhaseInstalling
		}
		fail(phase, nsReason, nsMsg)
		return ctrl.Result{}, nil
	}

	if err := r.reconcileServiceAccount(ctx, plugin.Name, pluginNS); err != nil {
		return ctrl.Result{}, err
	}
	if err := r.ensurePluginTokenSecret(ctx, plugin.Name, pluginNS); err != nil {
		return ctrl.Result{}, err
	}
	if err := r.reconcilePluginUITokenRBAC(ctx, plugin.Name, pluginNS); err != nil {
		return ctrl.Result{}, err
	}

	port := artifact.Manifest.Backend.EffectivePort()
	if err := r.reconcileNetworkPolicy(ctx, plugin, pluginNS, port); err != nil {
		return ctrl.Result{}, err
	}

	// 6. Direct hardened backend Deployment + Service reconciliation.
	endpoint, err := r.reconcilePluginBackend(ctx, plugin, pluginNS, artifact.Manifest.Backend, pullSecretBytes)
	if err != nil {
		phase := v1alpha1.PluginPhaseFailed
		if status.BackendEndpoint != "" {
			phase = v1alpha1.PluginPhaseDegraded
		}
		fail(phase, v1alpha1.ReasonBackendDeployFailed, err.Error())
		return ctrl.Result{RequeueAfter: retryAfter}, nil
	}
	status.BackendEndpoint = endpoint

	// 7. Aggregated action ClusterRoles (zero escalate).
	if err := r.reconcileActionClusterRoles(ctx, plugin, artifact.Manifest.Actions); err != nil {
		return ctrl.Result{}, err
	}

	// 8. Ready.
	status.Phase = v1alpha1.PluginPhaseReady
	setReady(&status.Conditions, plugin.Generation, metav1.ConditionTrue, v1alpha1.ReasonReconciled, "")
	return ctrl.Result{}, nil
}

func applyInspectMetadata(status *v1alpha1.PluginStatus, inspect *oci.InspectResult) {
	status.Version = inspect.Manifest.Version
	status.DisplayName = inspect.Manifest.DisplayName
	status.Description = inspect.Manifest.Description
	status.ResolvedDigest = inspect.Digest
	status.PluginAPIVersion = inspect.Manifest.PluginAPIVersion
	status.UIEntry = inspect.Manifest.UIEntry
	applySummaries(status, inspect.Summaries)
}

func applyArtifactMetadata(status *v1alpha1.PluginStatus, artifact *oci.CachedArtifact) {
	status.Version = artifact.Manifest.Version
	status.DisplayName = artifact.Manifest.DisplayName
	status.Description = artifact.Manifest.Description
	status.ResolvedDigest = artifact.Digest
	status.PluginAPIVersion = artifact.Manifest.PluginAPIVersion
	status.UIEntry = artifact.Manifest.UIEntry
	applySummaries(status, artifact.Summaries)
}

func applySummaries(status *v1alpha1.PluginStatus, s oci.StatusSummaries) {
	status.ComponentTypes = toV1Alpha1ComponentTypes(s.ComponentTypes)
	status.Panels = toV1Alpha1Panels(s.Panels)
	status.Actions = toV1Alpha1Actions(s.Actions)
	status.DeclaredCapabilities = toV1Alpha1Capabilities(s.DeclaredCapabilities)
}

func toV1Alpha1Capabilities(in []spec.PluginCapability) []v1alpha1.PluginCapability {
	if len(in) == 0 {
		return nil
	}
	out := make([]v1alpha1.PluginCapability, len(in))
	for i, c := range in {
		out[i] = v1alpha1.PluginCapability(c)
	}
	return out
}

func toV1Alpha1ComponentTypes(in []spec.PluginComponentTypeSummary) []v1alpha1.PluginComponentTypeSummary {
	if len(in) == 0 {
		return nil
	}
	out := make([]v1alpha1.PluginComponentTypeSummary, len(in))
	for i, ct := range in {
		var outputs []v1alpha1.PluginOutputSummary
		if len(ct.Outputs) > 0 {
			outputs = make([]v1alpha1.PluginOutputSummary, len(ct.Outputs))
			for j, o := range ct.Outputs {
				outputs[j] = v1alpha1.PluginOutputSummary{
					Name:        o.Name,
					Description: o.Description,
					Sensitive:   o.Sensitive,
				}
			}
		}
		var providers []v1alpha1.PluginProviderSummary
		if len(ct.Providers) > 0 {
			providers = make([]v1alpha1.PluginProviderSummary, len(ct.Providers))
			for j, pr := range ct.Providers {
				providers[j] = v1alpha1.PluginProviderSummary{
					ID:                pr.ID,
					DisplayName:       pr.DisplayName,
					Description:       pr.Description,
					Runtime:           pr.Runtime,
					Available:         pr.Available,
					UnavailableReason: pr.UnavailableReason,
				}
			}
		}
		out[i] = v1alpha1.PluginComponentTypeSummary{
			ID:                ct.ID,
			DisplayName:       ct.DisplayName,
			Icon:              ct.Icon,
			Description:       ct.Description,
			SchemaVersion:     ct.SchemaVersion,
			CoreResource:      ct.CoreResource,
			SupportedRuntimes: slices.Clone(ct.SupportedRuntimes),
			Providers:         providers,
			Outputs:           outputs,
		}
	}
	return out
}

func toV1Alpha1Panels(in []spec.PluginPanelSummary) []v1alpha1.PluginPanelSummary {
	if len(in) == 0 {
		return nil
	}
	out := make([]v1alpha1.PluginPanelSummary, len(in))
	for i, p := range in {
		out[i] = v1alpha1.PluginPanelSummary{
			ID:             p.ID,
			Title:          p.Title,
			Icon:           p.Icon,
			ComponentTypes: slices.Clone(p.ComponentTypes),
		}
	}
	return out
}

func toV1Alpha1Actions(in []spec.PluginActionSummary) []v1alpha1.PluginActionSummary {
	if len(in) == 0 {
		return nil
	}
	out := make([]v1alpha1.PluginActionSummary, len(in))
	for i, a := range in {
		out[i] = v1alpha1.PluginActionSummary{
			ID:             a.ID,
			DisplayName:    a.DisplayName,
			Description:    a.Description,
			ComponentTypes: slices.Clone(a.ComponentTypes),
			Role:           v1alpha1.PluginActionRole(a.Role),
			Mutating:       a.Mutating,
			Streaming:      a.Streaming,
		}
	}
	return out
}

func (r *PluginReconciler) readPullSecret(ctx context.Context, plugin *v1alpha1.Plugin) (
	data []byte, reason, message string, err error,
) {
	reader := r.APIReader
	if reader == nil {
		reader = r.Client
	}
	return readPluginPullSecret(ctx, reader, r.OperatorNamespace, plugin)
}

func (r *PluginReconciler) reconcileRuntimeNamespace(ctx context.Context, plugin *v1alpha1.Plugin, pluginNS string) (reason, message string, err error) {
	var ns corev1.Namespace
	err = r.Get(ctx, client.ObjectKey{Name: pluginNS}, &ns)
	switch {
	case apierrors.IsNotFound(err):
	case err != nil:
		return "", "", err
	case !ns.DeletionTimestamp.IsZero():
		return v1alpha1.ReasonNamespaceTerminating,
			fmt.Sprintf("waiting for the previous namespace %q to finish deleting", pluginNS), nil
	case !metav1.IsControlledBy(&ns, plugin):
		return v1alpha1.ReasonNamespaceConflict,
			fmt.Sprintf("namespace %q exists and does not belong to plugin %q", pluginNS, plugin.Name), nil
	}

	nsApply := corev1ac.Namespace(pluginNS).
		WithLabels(pluginLabels(plugin.Name)).
		WithOwnerReferences(metav1ac.OwnerReference().
			WithAPIVersion(v1alpha1.GroupVersion.String()).
			WithKind("Plugin").
			WithName(plugin.Name).
			WithUID(plugin.UID).
			WithController(true).
			WithBlockOwnerDeletion(true))
	if err := r.Apply(ctx, nsApply, client.FieldOwner(v1alpha1.FieldManager), client.ForceOwnership); err != nil {
		return "", "", fmt.Errorf("apply plugin namespace %q: %w", pluginNS, err)
	}
	return "", "", nil
}

func (r *PluginReconciler) reconcileServiceAccount(ctx context.Context, pluginName, pluginNS string) error {
	saApply := corev1ac.ServiceAccount(pluginServiceAccountName(pluginName), pluginNS).
		WithLabels(pluginLabels(pluginName))
	if err := r.Apply(ctx, saApply, client.FieldOwner(v1alpha1.FieldManager), client.ForceOwnership); err != nil {
		return fmt.Errorf("apply plugin service account: %w", err)
	}
	return nil
}

func (r *PluginReconciler) ensurePluginTokenSecret(ctx context.Context, pluginName, pluginNS string) error {
	reader := r.APIReader
	if reader == nil {
		reader = r.Client
	}
	var existing corev1.Secret
	err := reader.Get(ctx, client.ObjectKey{Namespace: pluginNS, Name: PluginTokenSecretName}, &existing)
	if err == nil {
		if len(existing.Data[PluginTokenSecretKey]) > 0 {
			return nil
		}
		token, genErr := generatePluginToken()
		if genErr != nil {
			return genErr
		}
		if existing.Data == nil {
			existing.Data = map[string][]byte{}
		}
		existing.Data[PluginTokenSecretKey] = []byte(token)
		if existing.Labels == nil {
			existing.Labels = map[string]string{}
		}
		maps.Copy(existing.Labels, pluginLabels(pluginName))
		return r.Update(ctx, &existing)
	}
	if !apierrors.IsNotFound(err) {
		return fmt.Errorf("get plugin token secret: %w", err)
	}

	token, err := generatePluginToken()
	if err != nil {
		return err
	}
	secret := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{
			Name:      PluginTokenSecretName,
			Namespace: pluginNS,
			Labels:    pluginLabels(pluginName),
		},
		Type: corev1.SecretTypeOpaque,
		Data: map[string][]byte{
			PluginTokenSecretKey: []byte(token),
		},
	}
	return client.IgnoreAlreadyExists(r.Create(ctx, secret))
}

func generatePluginToken() (string, error) {
	buf := make([]byte, pluginTokenRandomBytes)
	if _, err := rand.Read(buf); err != nil {
		return "", fmt.Errorf("generate plugin token: %w", err)
	}
	return hex.EncodeToString(buf), nil
}

func (r *PluginReconciler) reconcileNetworkPolicy(ctx context.Context, plugin *v1alpha1.Plugin, pluginNS string, backendPort int32) error {
	tcp := corev1.ProtocolTCP
	udp := corev1.ProtocolUDP
	portBackend := intstr.FromInt32(backendPort)
	portDNS := intstr.FromInt32(53)
	portUI := intstr.FromInt32(uiBackendPort)

	opNS := r.OperatorNamespace
	if opNS == "" {
		opNS = "moonrake"
	}

	uiPeer := networkingv1.NetworkPolicyPeer{
		NamespaceSelector: &metav1.LabelSelector{
			MatchLabels: map[string]string{
				namespaceMetadataLabel: opNS,
			},
		},
		PodSelector: &metav1.LabelSelector{
			MatchLabels: map[string]string{
				uiComponentLabelKey: uiComponentLabelValue,
			},
		},
	}

	envNamespaceSelector := &metav1.LabelSelector{
		MatchLabels: map[string]string{
			v1alpha1.LabelManagedBy: v1alpha1.ManagedByValue,
		},
		MatchExpressions: []metav1.LabelSelectorRequirement{
			{
				Key:      v1alpha1.LabelEnvironment,
				Operator: metav1.LabelSelectorOpExists,
			},
		},
	}
	allowEnvEgress := false
	switch plugin.Spec.Scope.Type {
	case "", v1alpha1.PluginScopeCluster:
		allowEnvEgress = true
	case v1alpha1.PluginScopeProjects:
		if len(plugin.Spec.Scope.Projects) > 0 {
			allowEnvEgress = true
			projects := slices.Clone(plugin.Spec.Scope.Projects)
			slices.Sort(projects)
			envNamespaceSelector.MatchExpressions = append(envNamespaceSelector.MatchExpressions,
				metav1.LabelSelectorRequirement{
					Key:      v1alpha1.LabelProject,
					Operator: metav1.LabelSelectorOpIn,
					Values:   projects,
				})
		}
	}

	egress := []networkingv1.NetworkPolicyEgressRule{
		// DNS.
		{
			Ports: []networkingv1.NetworkPolicyPort{
				{Protocol: &udp, Port: &portDNS},
				{Protocol: &tcp, Port: &portDNS},
			},
		},
	}
	if len(plugin.Spec.ApprovedCapabilities) > 0 {
		// Platform callback egress to Moonrake UI backend (never K8s API 443/6443).
		egress = append(egress, networkingv1.NetworkPolicyEgressRule{
			To: []networkingv1.NetworkPolicyPeer{uiPeer},
			Ports: []networkingv1.NetworkPolicyPort{
				{Protocol: &tcp, Port: &portUI},
			},
		})
	}
	if allowEnvEgress {
		// In-scope Moonrake environment namespaces (database/broker traffic).
		egress = append(egress, networkingv1.NetworkPolicyEgressRule{
			To: []networkingv1.NetworkPolicyPeer{
				{NamespaceSelector: envNamespaceSelector},
			},
		})
	}

	want := &networkingv1.NetworkPolicy{
		ObjectMeta: metav1.ObjectMeta{
			Name:      PluginIsolationNetworkPolicyName,
			Namespace: pluginNS,
			Labels:    pluginLabels(plugin.Name),
		},
		Spec: networkingv1.NetworkPolicySpec{
			PodSelector: metav1.LabelSelector{},
			PolicyTypes: []networkingv1.PolicyType{
				networkingv1.PolicyTypeIngress,
				networkingv1.PolicyTypeEgress,
			},
			Ingress: []networkingv1.NetworkPolicyIngressRule{
				{
					From: []networkingv1.NetworkPolicyPeer{uiPeer},
					Ports: []networkingv1.NetworkPolicyPort{
						{Protocol: &tcp, Port: &portBackend},
					},
				},
			},
			Egress: egress,
		},
	}

	var got networkingv1.NetworkPolicy
	err := r.Get(ctx, client.ObjectKeyFromObject(want), &got)
	switch {
	case apierrors.IsNotFound(err):
		return client.IgnoreAlreadyExists(r.Create(ctx, want))
	case err != nil:
		return fmt.Errorf("get networkpolicy: %w", err)
	}
	if equality.Semantic.DeepEqual(got.Spec, want.Spec) && maps.Equal(got.Labels, want.Labels) {
		return nil
	}
	got.Spec = want.Spec
	got.Labels = want.Labels
	return r.Update(ctx, &got)
}

func pluginBackendLabels(pluginName string) map[string]string {
	return map[string]string{
		"app.kubernetes.io/name":      pluginName,
		"app.kubernetes.io/component": pluginBackendComponentLabelValue,
		v1alpha1.LabelManagedBy:       v1alpha1.ManagedByValue,
		v1alpha1.LabelPlugin:          pluginName,
	}
}

func pluginBackendSelectorLabels(pluginName string) map[string]string {
	return map[string]string{
		"app.kubernetes.io/name":      pluginName,
		"app.kubernetes.io/component": pluginBackendComponentLabelValue,
		v1alpha1.LabelPlugin:          pluginName,
	}
}

func (r *PluginReconciler) reconcilePluginBackend(
	ctx context.Context,
	plugin *v1alpha1.Plugin,
	pluginNS string,
	backend *oci.BackendManifest,
	pullSecretBytes []byte,
) (string, error) {
	if backend == nil || backend.Image == "" {
		if err := r.deletePluginBackend(ctx, plugin.Name, pluginNS); err != nil {
			return "", err
		}
		return "", nil
	}

	port := backend.EffectivePort()
	healthPath := backend.EffectiveHealthPath()
	labels := pluginBackendLabels(plugin.Name)
	selector := pluginBackendSelectorLabels(plugin.Name)

	var imagePullSecrets []corev1.LocalObjectReference
	if plugin.Spec.PullSecretRef != nil && len(pullSecretBytes) > 0 {
		pullSecret := &corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{
				Name:      PluginPullSecretName,
				Namespace: pluginNS,
			},
		}
		if _, err := controllerutil.CreateOrUpdate(ctx, r.Client, pullSecret, func() error {
			pullSecret.Labels = pluginLabels(plugin.Name)
			pullSecret.Type = corev1.SecretTypeDockerConfigJson
			pullSecret.Data = map[string][]byte{
				corev1.DockerConfigJsonKey: slices.Clone(pullSecretBytes),
			}
			return nil
		}); err != nil {
			return "", fmt.Errorf("reconcile plugin pull secret: %w", err)
		}
		imagePullSecrets = []corev1.LocalObjectReference{{Name: PluginPullSecretName}}
	} else {
		stalePullSecret := &corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{Name: PluginPullSecretName, Namespace: pluginNS},
		}
		if err := client.IgnoreNotFound(r.Delete(ctx, stalePullSecret)); err != nil {
			return "", fmt.Errorf("delete stale plugin pull secret: %w", err)
		}
	}

	deploy := &appsv1.Deployment{
		ObjectMeta: metav1.ObjectMeta{
			Name:      plugin.Name,
			Namespace: pluginNS,
		},
	}
	if _, err := controllerutil.CreateOrUpdate(ctx, r.Client, deploy, func() error {
		deploy.Labels = maps.Clone(labels)
		deploy.Spec.Replicas = ptr.To[int32](1)
		if deploy.Spec.Selector == nil {
			deploy.Spec.Selector = &metav1.LabelSelector{MatchLabels: maps.Clone(selector)}
		}
		deploy.Spec.Template.Labels = maps.Clone(labels)

		podSpec := &deploy.Spec.Template.Spec
		podSpec.ServiceAccountName = pluginServiceAccountName(plugin.Name)
		podSpec.AutomountServiceAccountToken = ptr.To(false)
		podSpec.ImagePullSecrets = imagePullSecrets
		podSpec.SecurityContext = &corev1.PodSecurityContext{
			RunAsNonRoot: ptr.To(true),
			SeccompProfile: &corev1.SeccompProfile{
				Type: corev1.SeccompProfileTypeRuntimeDefault,
			},
		}
		podSpec.Volumes = []corev1.Volume{
			{
				Name: "tmp",
				VolumeSource: corev1.VolumeSource{
					EmptyDir: &corev1.EmptyDirVolumeSource{},
				},
			},
		}

		var container corev1.Container
		if len(podSpec.Containers) == 1 && podSpec.Containers[0].Name == "backend" {
			container = podSpec.Containers[0]
		}
		container.Name = "backend"
		container.Image = backend.Image
		container.Ports = []corev1.ContainerPort{
			{
				Name:          "http",
				ContainerPort: port,
				Protocol:      corev1.ProtocolTCP,
			},
		}
		container.Env = []corev1.EnvVar{
			{
				Name:  "PORT",
				Value: strconv.Itoa(int(port)),
			},
			{
				Name:  "HOST",
				Value: "0.0.0.0",
			},
			{
				Name: "MOONRAKE_PLUGIN_TOKEN",
				ValueFrom: &corev1.EnvVarSource{
					SecretKeyRef: &corev1.SecretKeySelector{
						LocalObjectReference: corev1.LocalObjectReference{
							Name: PluginTokenSecretName,
						},
						Key: PluginTokenSecretKey,
					},
				},
			},
		}
		container.VolumeMounts = []corev1.VolumeMount{
			{
				Name:      "tmp",
				MountPath: "/tmp",
			},
		}
		container.ReadinessProbe = &corev1.Probe{
			ProbeHandler: corev1.ProbeHandler{
				HTTPGet: &corev1.HTTPGetAction{
					Path:   healthPath,
					Port:   intstr.FromInt32(port),
					Scheme: corev1.URISchemeHTTP,
				},
			},
			InitialDelaySeconds: 2,
			PeriodSeconds:       5,
			TimeoutSeconds:      2,
			SuccessThreshold:    1,
			FailureThreshold:    3,
		}
		container.LivenessProbe = &corev1.Probe{
			ProbeHandler: corev1.ProbeHandler{
				HTTPGet: &corev1.HTTPGetAction{
					Path:   healthPath,
					Port:   intstr.FromInt32(port),
					Scheme: corev1.URISchemeHTTP,
				},
			},
			InitialDelaySeconds: 5,
			PeriodSeconds:       10,
			TimeoutSeconds:      2,
			SuccessThreshold:    1,
			FailureThreshold:    3,
		}
		container.Resources = corev1.ResourceRequirements{
			Requests: corev1.ResourceList{
				corev1.ResourceCPU:    resource.MustParse("50m"),
				corev1.ResourceMemory: resource.MustParse("128Mi"),
			},
			Limits: corev1.ResourceList{
				corev1.ResourceCPU:    resource.MustParse("500m"),
				corev1.ResourceMemory: resource.MustParse("512Mi"),
			},
		}
		container.SecurityContext = &corev1.SecurityContext{
			AllowPrivilegeEscalation: ptr.To(false),
			ReadOnlyRootFilesystem:   ptr.To(true),
			Capabilities: &corev1.Capabilities{
				Drop: []corev1.Capability{"ALL"},
			},
		}
		podSpec.Containers = []corev1.Container{container}
		return nil
	}); err != nil {
		return "", fmt.Errorf("reconcile plugin backend deployment: %w", err)
	}

	svc := &corev1.Service{
		ObjectMeta: metav1.ObjectMeta{
			Name:      plugin.Name,
			Namespace: pluginNS,
		},
	}
	if _, err := controllerutil.CreateOrUpdate(ctx, r.Client, svc, func() error {
		svc.Labels = maps.Clone(labels)
		svc.Spec.Type = corev1.ServiceTypeClusterIP
		svc.Spec.Selector = maps.Clone(selector)
		svc.Spec.Ports = []corev1.ServicePort{
			{
				Name:       "http",
				Protocol:   corev1.ProtocolTCP,
				Port:       port,
				TargetPort: intstr.FromInt32(port),
			},
		}
		return nil
	}); err != nil {
		return "", fmt.Errorf("reconcile plugin backend service: %w", err)
	}

	return fmt.Sprintf("http://%s.%s.svc.cluster.local:%d", svc.Name, pluginNS, port), nil
}

func (r *PluginReconciler) deletePluginBackend(ctx context.Context, pluginName, pluginNS string) error {
	deploy := &appsv1.Deployment{
		ObjectMeta: metav1.ObjectMeta{Name: pluginName, Namespace: pluginNS},
	}
	if err := client.IgnoreNotFound(r.Delete(ctx, deploy)); err != nil {
		return fmt.Errorf("delete plugin backend deployment: %w", err)
	}
	svc := &corev1.Service{
		ObjectMeta: metav1.ObjectMeta{Name: pluginName, Namespace: pluginNS},
	}
	if err := client.IgnoreNotFound(r.Delete(ctx, svc)); err != nil {
		return fmt.Errorf("delete plugin backend service: %w", err)
	}
	pullSecret := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{Name: PluginPullSecretName, Namespace: pluginNS},
	}
	if err := client.IgnoreNotFound(r.Delete(ctx, pullSecret)); err != nil {
		return fmt.Errorf("delete plugin pull secret: %w", err)
	}
	return nil
}

func (r *PluginReconciler) ensureFinalizer(ctx context.Context, plugin *v1alpha1.Plugin) error {
	base := plugin.DeepCopy()
	controllerutil.AddFinalizer(plugin, v1alpha1.FinalizerPlugin)
	if equality.Semantic.DeepEqual(base.ObjectMeta, plugin.ObjectMeta) {
		return nil
	}
	return r.Patch(ctx, plugin, client.MergeFromWithOptions(base, client.MergeFromWithOptimisticLock{}))
}

func (r *PluginReconciler) countDependents(ctx context.Context, pluginName string) (int, error) {
	if r.Dependents != nil {
		return r.Dependents.CountDependents(ctx, pluginName)
	}
	return LabelDependentsChecker{Reader: r.Client}.CountDependents(ctx, pluginName)
}

func (r *PluginReconciler) finalize(ctx context.Context, plugin *v1alpha1.Plugin) (ctrl.Result, error) {
	if !controllerutil.ContainsFinalizer(plugin, v1alpha1.FinalizerPlugin) {
		return ctrl.Result{}, nil
	}

	status := plugin.Status.DeepCopy()
	status.ObservedGeneration = plugin.Generation

	forceRemove := plugin.Annotations[v1alpha1.AnnotationForceRemove] == "true"
	if !forceRemove {
		count, err := r.countDependents(ctx, plugin.Name)
		if err != nil {
			return ctrl.Result{}, err
		}
		if count > 0 {
			msg := fmt.Sprintf("cannot remove plugin %q: %d dependent component(s) still reference it; remove dependents or set annotation %s=true",
				plugin.Name, count, v1alpha1.AnnotationForceRemove)
			status.Phase = v1alpha1.PluginPhaseRemoving
			meta.SetStatusCondition(&status.Conditions, metav1.Condition{
				Type:               v1alpha1.ConditionDependentsClear,
				Status:             metav1.ConditionFalse,
				Reason:             v1alpha1.ReasonDependentsExist,
				Message:            msg,
				ObservedGeneration: plugin.Generation,
			})
			setReady(&status.Conditions, plugin.Generation, metav1.ConditionFalse, v1alpha1.ReasonDependentsExist, msg)
			if err := applyStatus(ctx, r, plugin, status); err != nil {
				return ctrl.Result{}, err
			}
			return ctrl.Result{RequeueAfter: retryAfter}, nil
		}
	}

	clearMsg := "no dependent components found"
	if forceRemove {
		clearMsg = "forced removal requested; leaving user workloads untouched"
	}
	meta.SetStatusCondition(&status.Conditions, metav1.Condition{
		Type:               v1alpha1.ConditionDependentsClear,
		Status:             metav1.ConditionTrue,
		Reason:             v1alpha1.ReasonDependentsClear,
		Message:            clearMsg,
		ObservedGeneration: plugin.Generation,
	})

	pluginNS := v1alpha1.PluginNamespace(plugin.Name)
	if err := r.deletePluginBackend(ctx, plugin.Name, pluginNS); err != nil {
		return ctrl.Result{}, err
	}
	if err := r.deletePluginUITokenRBAC(ctx, plugin.Name, pluginNS); err != nil {
		return ctrl.Result{}, err
	}
	if err := r.deleteActionClusterRoles(ctx, plugin.Name); err != nil {
		return ctrl.Result{}, err
	}

	var ns corev1.Namespace
	err := r.Get(ctx, client.ObjectKey{Name: pluginNS}, &ns)
	if client.IgnoreNotFound(err) != nil {
		return ctrl.Result{}, err
	}
	if err == nil && metav1.IsControlledBy(&ns, plugin) {
		if ns.DeletionTimestamp.IsZero() {
			if err := r.Delete(ctx, &ns); client.IgnoreNotFound(err) != nil {
				return ctrl.Result{}, fmt.Errorf("delete plugin namespace %q: %w", pluginNS, err)
			}
		}
		status.Phase = v1alpha1.PluginPhaseRemoving
		setReady(&status.Conditions, plugin.Generation, metav1.ConditionFalse, v1alpha1.ReasonTerminating,
			fmt.Sprintf("waiting for namespace %q to be deleted", pluginNS))
		return ctrl.Result{}, applyStatus(ctx, r, plugin, status)
	}

	base := plugin.DeepCopy()
	controllerutil.RemoveFinalizer(plugin, v1alpha1.FinalizerPlugin)
	return ctrl.Result{}, r.Patch(ctx, plugin, client.MergeFromWithOptions(base, client.MergeFromWithOptimisticLock{}))
}

// SetupWithManager registers the PluginReconciler and watches owned runtime
// namespaces, action ClusterRoles, and plugin-labelled backend/RBAC/dependent objects.
func (r *PluginReconciler) SetupWithManager(mgr ctrl.Manager) error {
	enqueueByPluginLabel := handler.EnqueueRequestsFromMapFunc(
		func(_ context.Context, obj client.Object) []reconcile.Request {
			name := obj.GetLabels()[v1alpha1.LabelPlugin]
			if name == "" {
				return nil
			}
			return []reconcile.Request{{NamespacedName: client.ObjectKey{Name: name}}}
		})

	enqueueBackendByPluginLabel := handler.EnqueueRequestsFromMapFunc(
		func(_ context.Context, obj client.Object) []reconcile.Request {
			name := obj.GetLabels()[v1alpha1.LabelPlugin]
			if name == "" || obj.GetNamespace() != v1alpha1.PluginNamespace(name) {
				return nil
			}
			return []reconcile.Request{{NamespacedName: client.ObjectKey{Name: name}}}
		})

	return ctrl.NewControllerManagedBy(mgr).
		For(&v1alpha1.Plugin{}).
		Owns(&corev1.Namespace{}).
		Owns(&rbacv1.ClusterRole{}).
		Watches(&appsv1.Deployment{}, enqueueBackendByPluginLabel).
		Watches(&corev1.Service{}, enqueueBackendByPluginLabel).
		Watches(&rbacv1.Role{}, enqueueByPluginLabel).
		Watches(&rbacv1.RoleBinding{}, enqueueByPluginLabel).
		Watches(&networkingv1.NetworkPolicy{}, enqueueByPluginLabel).
		Watches(&v1alpha1.Component{}, enqueueByPluginLabel).
		Watches(&v1alpha1.Instance{}, enqueueByPluginLabel).
		Complete(r)
}
