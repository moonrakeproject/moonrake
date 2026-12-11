package controller

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"maps"
	"slices"

	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	rbacv1 "k8s.io/api/rbac/v1"
	"k8s.io/apimachinery/pkg/api/equality"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/util/intstr"
	corev1ac "k8s.io/client-go/applyconfigurations/core/v1"
	metav1ac "k8s.io/client-go/applyconfigurations/meta/v1"
	ctrl "sigs.k8s.io/controller-runtime"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/controller/controllerutil"
	"sigs.k8s.io/controller-runtime/pkg/handler"
	"sigs.k8s.io/controller-runtime/pkg/reconcile"

	v1alpha1 "github.com/moonrakeproject/moonrake/apps/operator/api/v1alpha1"
	"github.com/moonrakeproject/moonrake/apps/operator/internal/helm"
	"github.com/moonrakeproject/moonrake/apps/operator/internal/oci"
)

const (
	// PluginTokenSecretName is the Secret in moonrake-plugin-<name> holding the
	// shared token sent in X-Moonrake-Plugin-Token requests from the UI backend.
	PluginTokenSecretName = "moonrake-plugin-token"
	// PluginTokenSecretKey is the data key inside PluginTokenSecretName.
	PluginTokenSecretKey = "token"
	// PluginIsolationNetworkPolicyName is the default isolation NetworkPolicy
	// installed in every plugin runtime namespace.
	PluginIsolationNetworkPolicyName = "plugin-isolation"
	// DefaultPluginBackendPort is the default ConnectRPC backend port when not
	// explicitly configured in the plugin manifest.
	DefaultPluginBackendPort int32 = 8080

	pluginTokenRandomBytes = 32
	uiComponentLabelKey    = "app.kubernetes.io/component"
	uiComponentLabelValue  = "ui"
	namespaceMetadataLabel = "kubernetes.io/metadata.name"
)

// PluginPuller resolves, inspects, and caches Moonrake OCI 1.1 plugin artifacts.
type PluginPuller interface {
	Inspect(ctx context.Context, ref string, pullSecretBytes []byte) (*oci.InspectResult, error)
	Fetch(ctx context.Context, ref string, pullSecretBytes []byte) (*oci.CachedArtifact, error)
}

// DependentsChecker counts Moonrake Services and ServiceInstances that still
// depend on a Plugin before removal.
type DependentsChecker interface {
	CountDependents(ctx context.Context, pluginName string) (int, error)
}

// LabelDependentsChecker counts Services and ServiceInstances labelled with
// moonrake.io/plugin=<name>.
type LabelDependentsChecker struct {
	client.Reader
}

// CountDependents returns the number of Services and uncounted ServiceInstances
// carrying label moonrake.io/plugin=<pluginName>.
func (c LabelDependentsChecker) CountDependents(ctx context.Context, pluginName string) (int, error) {
	selector := client.MatchingLabels{v1alpha1.LabelPlugin: pluginName}

	var services v1alpha1.ServiceList
	if err := c.List(ctx, &services, selector); err != nil {
		return 0, fmt.Errorf("list dependent services: %w", err)
	}
	seenServices := make(map[string]struct{}, len(services.Items))
	count := 0
	for i := range services.Items {
		svc := &services.Items[i]
		seenServices[svc.Namespace+"/"+svc.Name] = struct{}{}
		count++
	}

	var instances v1alpha1.ServiceInstanceList
	if err := c.List(ctx, &instances, selector); err != nil {
		return 0, fmt.Errorf("list dependent service instances: %w", err)
	}
	for i := range instances.Items {
		si := &instances.Items[i]
		proj := si.Labels[v1alpha1.LabelProject]
		svcName := si.Labels[v1alpha1.LabelService]
		if svcName == "" {
			svcName = si.Spec.Service
		}
		if proj != "" && svcName != "" {
			if _, alreadyCounted := seenServices[proj+"/"+svcName]; alreadyCounted {
				continue
			}
		}
		count++
	}

	return count, nil
}

// PluginReconciler reconciles Plugin resources: inspecting OCI 1.1 artifacts,
// enforcing API compatibility and zero-escalate permission approval, isolating
// plugin runtimes in moonrake-plugin-<name>, deploying backend Helm charts,
// provisioning aggregated action ClusterRoles and scoped environment RBAC, and
// safely removing plugins without deleting user workloads.
type PluginReconciler struct {
	client.Client
	// APIReader reads user pull Secrets and existing plugin token Secrets
	// directly from the API server without relying on the filtered Secret cache.
	APIReader client.Reader
	Puller    PluginPuller
	Helm      helm.Runner
	// Dependents optionally overrides the default LabelDependentsChecker.
	Dependents DependentsChecker
	// OperatorNamespace holds optional plugin pull secrets and the UI backend.
	OperatorNamespace string
	// AllowSecretPermissions permits approving core/secrets rules in plugin RBAC.
	AllowSecretPermissions bool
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

	// 1. Pull optional pullSecretRef from OperatorNamespace via uncached APIReader.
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

	// 2. Inspect OCI artifact manifest and verify API version compatibility.
	inspect, err := r.Puller.Inspect(ctx, plugin.Spec.Ref, pullSecretBytes)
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

	setCond(v1alpha1.ConditionAPICompatible, metav1.ConditionTrue, v1alpha1.ReasonAPICompatible,
		fmt.Sprintf("plugin API version %s is compatible", inspect.Manifest.PluginAPIVersion))

	// Always expose newly declared permissions so admins can review and approve
	// them. On initial install (no prior version running yet), also surface the
	// inspected metadata immediately. On upgrade, keep the prior running version
	// metadata intact until permission approval succeeds.
	status.DeclaredPermissions = inspect.Summaries.DeclaredPermissions
	if status.ResolvedDigest == "" {
		applyInspectMetadata(status, inspect)
	}

	// 3. Permission approval gate & zero-escalate ceiling validation.
	if err := validateGrantablePermissions(plugin.Spec.ApprovedPermissions, r.AllowSecretPermissions); err != nil {
		setCond(v1alpha1.ConditionPermissionsApproved, metav1.ConditionFalse, v1alpha1.ReasonPermissionsForbidden, err.Error())
		fail(v1alpha1.PluginPhaseFailed, v1alpha1.ReasonPermissionsForbidden, err.Error())
		return ctrl.Result{}, nil
	}

	unapproved := unapprovedPermissions(inspect.Summaries.DeclaredPermissions, plugin.Spec.ApprovedPermissions)
	if len(unapproved) > 0 {
		msg := fmt.Sprintf("plugin declares unapproved permissions: %s", formatPolicyRules(unapproved))
		setCond(v1alpha1.ConditionPermissionsApproved, metav1.ConditionFalse, v1alpha1.ReasonPermissionsNotApproved, msg)
		fail(v1alpha1.PluginPhasePendingApproval, v1alpha1.ReasonPermissionsNotApproved, msg)
		return ctrl.Result{}, nil
	}

	approvedMsg := "no Kubernetes RBAC permissions declared"
	if len(inspect.Summaries.DeclaredPermissions) > 0 {
		approvedMsg = "all declared permissions are approved"
	}
	setCond(v1alpha1.ConditionPermissionsApproved, metav1.ConditionTrue, v1alpha1.ReasonPermissionsApproved, approvedMsg)

	// 4. Disabled check.
	if plugin.Spec.Enabled != nil && !*plugin.Spec.Enabled {
		pluginNS := v1alpha1.PluginNamespace(plugin.Name)
		if r.Helm != nil {
			if err := r.Helm.Uninstall(ctx, pluginNS, plugin.Name); err != nil {
				return ctrl.Result{}, fmt.Errorf("uninstall disabled plugin backend: %w", err)
			}
		}
		if err := r.deleteActionClusterRoles(ctx, plugin.Name); err != nil {
			return ctrl.Result{}, err
		}
		if err := r.cleanupStaleEnvironmentRBAC(ctx, plugin.Name, nil); err != nil {
			return ctrl.Result{}, err
		}
		status.BackendEndpoint = ""
		fail(v1alpha1.PluginPhasePending, v1alpha1.ReasonPluginDisabled, "plugin is disabled")
		return ctrl.Result{}, nil
	}

	// 5. Full artifact fetch & isolated runtime namespace.
	artifact, err := r.Puller.Fetch(ctx, plugin.Spec.Ref, pullSecretBytes)
	if err != nil {
		phase := v1alpha1.PluginPhaseFailed
		if status.ResolvedDigest != "" {
			phase = v1alpha1.PluginPhaseDegraded
		}
		fail(phase, v1alpha1.ReasonFetchFailed, err.Error())
		return ctrl.Result{RequeueAfter: retryAfter}, nil
	}

	applyArtifactMetadata(status, artifact)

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

	port := DefaultPluginBackendPort
	if artifact.Manifest.Backend != nil && artifact.Manifest.Backend.Port > 0 {
		port = artifact.Manifest.Backend.Port
	}
	if err := r.reconcileNetworkPolicy(ctx, plugin, pluginNS, port); err != nil {
		return ctrl.Result{}, err
	}

	// 6. Backend Helm chart deployment.
	backendChartPath := artifact.BackendChartPath()
	if backendChartPath != "" {
		if r.Helm == nil {
			return ctrl.Result{}, fmt.Errorf("helm runner is not configured")
		}
		_, err := r.Helm.InstallOrUpgrade(ctx, helm.ReleaseArgs{
			Namespace:   pluginNS,
			ReleaseName: plugin.Name,
			ChartPath:   backendChartPath,
			Values: map[string]any{
				"serviceAccountName": pluginServiceAccountName(plugin.Name),
				"tokenSecretName":    PluginTokenSecretName,
				"pluginName":         plugin.Name,
				"port":               int(port),
			},
			Labels: pluginLabels(plugin.Name),
			Atomic: true,
		})
		if err != nil {
			phase := v1alpha1.PluginPhaseFailed
			if status.BackendEndpoint != "" {
				phase = v1alpha1.PluginPhaseDegraded
			}
			fail(phase, v1alpha1.ReasonBackendDeployFailed, err.Error())
			return ctrl.Result{RequeueAfter: retryAfter}, nil
		}
		status.BackendEndpoint = fmt.Sprintf("http://%s.%s.svc:%d", plugin.Name, pluginNS, port)
	} else {
		if r.Helm != nil {
			if err := r.Helm.Uninstall(ctx, pluginNS, plugin.Name); err != nil {
				return ctrl.Result{}, fmt.Errorf("uninstall removed backend chart: %w", err)
			}
		}
		status.BackendEndpoint = ""
	}

	// 7. Aggregated action ClusterRoles (zero escalate).
	if err := r.reconcileActionClusterRoles(ctx, plugin, artifact.Manifest.Actions); err != nil {
		return ctrl.Result{}, err
	}

	// 8. Scoped environment RBAC.
	if err := r.reconcileEnvironmentRBAC(ctx, plugin); err != nil {
		return ctrl.Result{}, err
	}

	// 9. Ready.
	status.Phase = v1alpha1.PluginPhaseReady
	setReady(&status.Conditions, plugin.Generation, metav1.ConditionTrue, v1alpha1.ReasonReconciled, "")
	return ctrl.Result{}, nil
}

func applyInspectMetadata(status *v1alpha1.PluginStatus, inspect *oci.InspectResult) {
	status.Version = inspect.Manifest.Version
	status.ResolvedDigest = inspect.Digest
	status.PluginAPIVersion = inspect.Manifest.PluginAPIVersion
	status.ServiceTypes = inspect.Summaries.ServiceTypes
	status.Panels = inspect.Summaries.Panels
	status.Actions = inspect.Summaries.Actions
	status.DeclaredPermissions = inspect.Summaries.DeclaredPermissions
}

func applyArtifactMetadata(status *v1alpha1.PluginStatus, artifact *oci.CachedArtifact) {
	status.Version = artifact.Manifest.Version
	status.ResolvedDigest = artifact.Digest
	status.PluginAPIVersion = artifact.Manifest.PluginAPIVersion
	status.ServiceTypes = artifact.Summaries.ServiceTypes
	status.Panels = artifact.Summaries.Panels
	status.Actions = artifact.Summaries.Actions
	status.DeclaredPermissions = artifact.Summaries.DeclaredPermissions
}

func (r *PluginReconciler) readPullSecret(ctx context.Context, plugin *v1alpha1.Plugin) (
	data []byte, reason, message string, err error,
) {
	if plugin.Spec.PullSecretRef == nil {
		return nil, "", "", nil
	}
	reader := r.APIReader
	if reader == nil {
		reader = r.Client
	}
	ns := r.OperatorNamespace
	name := plugin.Spec.PullSecretRef.Name
	var secret corev1.Secret
	if err := reader.Get(ctx, client.ObjectKey{Namespace: ns, Name: name}, &secret); err != nil {
		if apierrors.IsNotFound(err) {
			return nil, v1alpha1.ReasonPullSecretNotFound,
				fmt.Sprintf("pull secret %q not found in namespace %q", name, ns), nil
		}
		return nil, "", "", err
	}
	if secret.Type != corev1.SecretTypeDockerConfigJson {
		return nil, v1alpha1.ReasonPullSecretInvalid,
			fmt.Sprintf("pull secret %s/%s has type %q, want %q", ns, name, secret.Type, corev1.SecretTypeDockerConfigJson), nil
	}
	raw := secret.Data[corev1.DockerConfigJsonKey]
	if len(raw) == 0 {
		return nil, v1alpha1.ReasonPullSecretInvalid,
			fmt.Sprintf("pull secret %s/%s is missing key %q", ns, name, corev1.DockerConfigJsonKey), nil
	}
	return raw, "", "", nil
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
	portHTTPS := intstr.FromInt32(443)
	portKubeAPI := intstr.FromInt32(6443)

	opNS := r.OperatorNamespace
	if opNS == "" {
		opNS = "moonrake"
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
	if plugin.Spec.Scope.Type == v1alpha1.PluginScopeProjects && len(plugin.Spec.Scope.Projects) > 0 {
		projects := slices.Clone(plugin.Spec.Scope.Projects)
		slices.Sort(projects)
		envNamespaceSelector.MatchExpressions = append(envNamespaceSelector.MatchExpressions,
			metav1.LabelSelectorRequirement{
				Key:      v1alpha1.LabelProject,
				Operator: metav1.LabelSelectorOpIn,
				Values:   projects,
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
					From: []networkingv1.NetworkPolicyPeer{
						{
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
						},
					},
					Ports: []networkingv1.NetworkPolicyPort{
						{Protocol: &tcp, Port: &portBackend},
					},
				},
			},
			Egress: []networkingv1.NetworkPolicyEgressRule{
				// DNS.
				{
					Ports: []networkingv1.NetworkPolicyPort{
						{Protocol: &udp, Port: &portDNS},
						{Protocol: &tcp, Port: &portDNS},
					},
				},
				// Kubernetes API server.
				{
					Ports: []networkingv1.NetworkPolicyPort{
						{Protocol: &tcp, Port: &portHTTPS},
						{Protocol: &tcp, Port: &portKubeAPI},
					},
				},
				// In-scope Moonrake environment namespaces.
				{
					To: []networkingv1.NetworkPolicyPeer{
						{NamespaceSelector: envNamespaceSelector},
					},
				},
			},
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
			msg := fmt.Sprintf("cannot remove plugin %q: %d dependent service(s) still reference it; remove dependents or set annotation %s=true",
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

	clearMsg := "no dependent services found"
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
	if r.Helm != nil {
		if err := r.Helm.Uninstall(ctx, pluginNS, plugin.Name); err != nil {
			return ctrl.Result{}, fmt.Errorf("uninstall plugin backend release: %w", err)
		}
	}
	if err := r.deleteActionClusterRoles(ctx, plugin.Name); err != nil {
		return ctrl.Result{}, err
	}
	if err := r.cleanupStaleEnvironmentRBAC(ctx, plugin.Name, nil); err != nil {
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
// namespaces, action ClusterRoles, Moonrake environment namespaces, and
// plugin-labelled RBAC/NetworkPolicy/dependent objects.
func (r *PluginReconciler) SetupWithManager(mgr ctrl.Manager) error {
	enqueueAllPlugins := handler.EnqueueRequestsFromMapFunc(
		func(ctx context.Context, obj client.Object) []reconcile.Request {
			ns, ok := obj.(*corev1.Namespace)
			if !ok {
				return nil
			}
			if _, isEnv := environmentForNamespace(ns); !isEnv {
				return nil
			}
			var plugins v1alpha1.PluginList
			if err := r.List(ctx, &plugins); err != nil {
				ctrl.LoggerFrom(ctx).Error(err, "list plugins for environment namespace", "namespace", ns.Name)
				return nil
			}
			reqs := make([]reconcile.Request, 0, len(plugins.Items))
			for i := range plugins.Items {
				reqs = append(reqs, reconcile.Request{NamespacedName: client.ObjectKey{Name: plugins.Items[i].Name}})
			}
			return reqs
		})

	enqueueByPluginLabel := handler.EnqueueRequestsFromMapFunc(
		func(_ context.Context, obj client.Object) []reconcile.Request {
			name := obj.GetLabels()[v1alpha1.LabelPlugin]
			if name == "" {
				return nil
			}
			return []reconcile.Request{{NamespacedName: client.ObjectKey{Name: name}}}
		})

	return ctrl.NewControllerManagedBy(mgr).
		For(&v1alpha1.Plugin{}).
		Owns(&corev1.Namespace{}).
		Owns(&rbacv1.ClusterRole{}).
		Watches(&corev1.Namespace{}, enqueueAllPlugins).
		Watches(&rbacv1.Role{}, enqueueByPluginLabel).
		Watches(&rbacv1.RoleBinding{}, enqueueByPluginLabel).
		Watches(&networkingv1.NetworkPolicy{}, enqueueByPluginLabel).
		Watches(&v1alpha1.Service{}, enqueueByPluginLabel).
		Watches(&v1alpha1.ServiceInstance{}, enqueueByPluginLabel).
		Complete(r)
}
