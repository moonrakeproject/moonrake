package controller

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"regexp"
	"strconv"
	"strings"
	"time"

	corev1 "k8s.io/api/core/v1"
	rbacv1 "k8s.io/api/rbac/v1"
	apiextensionsv1 "k8s.io/apiextensions-apiserver/pkg/apis/apiextensions/v1"
	"k8s.io/apimachinery/pkg/api/equality"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	corev1ac "k8s.io/client-go/applyconfigurations/core/v1"
	metav1ac "k8s.io/client-go/applyconfigurations/meta/v1"
	ctrl "sigs.k8s.io/controller-runtime"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/controller/controllerutil"

	"github.com/moonrakeproject/moonrake/packages/core/migrate"
	"github.com/moonrakeproject/moonrake/packages/core/oci"
	"github.com/moonrakeproject/moonrake/packages/core/schema"
	"github.com/moonrakeproject/moonrake/runtimes/kubernetes/operator/internal/k8sbackend"
	"github.com/moonrakeproject/moonrake/runtimes/kubernetes/operator/internal/secrets"
	"github.com/moonrakeproject/moonrake/runtimes/kubernetes/operator/internal/workload"
	v1alpha1 "github.com/moonrakeproject/moonrake/state/crd/api/v1alpha1"
)

const (
	// pluginRetryAfter is how long to wait before retrying a transient plugin
	// resolution or artifact fetch error during Component reconciliation.
	pluginRetryAfter = 2 * time.Second

	// maxInstanceRevisions caps Instance.status.revisions to the last 10 entries.
	maxInstanceRevisions = 10
)

// varRefPattern matches ${{ <targetComponent>.<OUTPUT> }} references in settings
// and environment variable values.
var varRefPattern = regexp.MustCompile(`\$\{\{\s*([a-z](?:[-a-z0-9]*[a-z0-9])?)\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}`)

// exactVarRefPattern matches a string consisting solely of a single
// ${{ <targetComponent>.<OUTPUT> }} expression.
var exactVarRefPattern = regexp.MustCompile(`^\s*\$\{\{\s*([a-z](?:[-a-z0-9]*[a-z0-9])?)\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}\s*$`)

// resolvedPlugin bundles the validated Plugin CR, cached OCI artifact, and
// component type manifest for a plugin-backed Component.
type resolvedPlugin struct {
	plugin        *v1alpha1.Plugin
	artifact      *oci.CachedArtifact
	componentType *oci.ComponentTypeManifest
}

// resolvePluginForComponent verifies that comp's Plugin exists, allows project,
// is Ready, has a cached OCI artifact, and declares comp.Spec.ComponentType.
// When a non-transient precondition fails, it returns a condition reason and
// message with err == nil.
func resolvePluginForComponent(
	ctx context.Context,
	c client.Reader,
	apiReader client.Reader,
	puller PluginPuller,
	operatorNamespace string,
	project string,
	comp *v1alpha1.Component,
) (res *resolvedPlugin, reason, message string, transient bool, err error) {
	var plugin v1alpha1.Plugin
	if err := c.Get(ctx, client.ObjectKey{Name: comp.Spec.Plugin}, &plugin); err != nil {
		if apierrors.IsNotFound(err) {
			return nil, v1alpha1.ReasonPluginNotFound,
				fmt.Sprintf("plugin %q does not exist", comp.Spec.Plugin), false, nil
		}
		return nil, "", "", false, err
	}

	if !pluginScopeAllowsProject(plugin.Spec.Scope, project) {
		return nil, v1alpha1.ReasonPluginNotInScope,
			fmt.Sprintf("plugin %q is not enabled for project %q", plugin.Name, project), false, nil
	}

	if plugin.Status.Phase != v1alpha1.PluginPhaseReady ||
		!meta.IsStatusConditionTrue(plugin.Status.Conditions, v1alpha1.ConditionReady) {
		return nil, v1alpha1.ReasonPluginNotReady,
			fmt.Sprintf("plugin %q is not ready (phase: %s)", plugin.Name, plugin.Status.Phase), true, nil
	}

	if puller == nil {
		return nil, "", "", false, fmt.Errorf("plugin puller is not configured")
	}

	reader := apiReader
	if reader == nil {
		reader = c
	}
	pullSecretBytes, secretReason, secretMsg, err := readPluginPullSecret(ctx, reader, operatorNamespace, &plugin)
	if err != nil {
		return nil, "", "", false, err
	}
	if secretReason != "" {
		return nil, secretReason, secretMsg, true, nil
	}

	fetchRef := plugin.Spec.Ref
	if plugin.Status.ResolvedDigest != "" {
		pinnedRef, pinErr := oci.RefWithDigest(plugin.Spec.Ref, plugin.Status.ResolvedDigest)
		if pinErr != nil {
			return nil, v1alpha1.ReasonFetchFailed, fmt.Sprintf("pin plugin %q digest: %v", plugin.Name, pinErr), true, nil
		}
		fetchRef = pinnedRef
	}
	fetchCtx, cancelFetch := context.WithTimeout(ctx, pluginFetchTimeout)
	defer cancelFetch()
	artifact, err := puller.Fetch(fetchCtx, fetchRef, pullSecretBytes)
	if err != nil {
		return nil, v1alpha1.ReasonFetchFailed, fmt.Sprintf("fetch plugin %q: %v", plugin.Name, err), true, nil
	}

	ctManifest := findComponentTypeManifest(artifact.Manifest, comp.Spec.ComponentType)
	if ctManifest == nil {
		return nil, v1alpha1.ReasonPluginNotFound,
			fmt.Sprintf("plugin %q does not declare component type %q", plugin.Name, comp.Spec.ComponentType), false, nil
	}

	return &resolvedPlugin{
		plugin:        &plugin,
		artifact:      artifact,
		componentType: ctManifest,
	}, "", "", false, nil
}

func findComponentTypeManifest(m *oci.Manifest, id string) *oci.ComponentTypeManifest {
	if m == nil {
		return nil
	}
	for i := range m.ComponentTypes {
		if m.ComponentTypes[i].ID == id {
			return &m.ComponentTypes[i]
		}
	}
	return nil
}

func readPluginPullSecret(
	ctx context.Context,
	reader client.Reader,
	operatorNamespace string,
	plugin *v1alpha1.Plugin,
) (data []byte, reason, message string, err error) {
	if plugin.Spec.PullSecretRef == nil {
		return nil, "", "", nil
	}
	name := plugin.Spec.PullSecretRef.Name
	var secret corev1.Secret
	if err := reader.Get(ctx, client.ObjectKey{Namespace: operatorNamespace, Name: name}, &secret); err != nil {
		if apierrors.IsNotFound(err) {
			return nil, v1alpha1.ReasonPullSecretNotFound,
				fmt.Sprintf("pull secret %q not found in namespace %q", name, operatorNamespace), nil
		}
		return nil, "", "", err
	}
	if secret.Type != corev1.SecretTypeDockerConfigJson {
		return nil, v1alpha1.ReasonPullSecretInvalid,
			fmt.Sprintf("pull secret %s/%s has type %q, want %q", operatorNamespace, name, secret.Type, corev1.SecretTypeDockerConfigJson), nil
	}
	raw := secret.Data[corev1.DockerConfigJsonKey]
	if len(raw) == 0 {
		return nil, v1alpha1.ReasonPullSecretInvalid,
			fmt.Sprintf("pull secret %s/%s is missing key %q", operatorNamespace, name, corev1.DockerConfigJsonKey), nil
	}
	return raw, "", "", nil
}

// decodeSettingsJSON parses an optional apiextensionsv1.JSON field into a map.
func decodeSettingsJSON(j *apiextensionsv1.JSON) (map[string]any, error) {
	if j == nil {
		return map[string]any{}, nil
	}
	trimmed := bytes.TrimSpace(j.Raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return map[string]any{}, nil
	}
	var m map[string]any
	if err := json.Unmarshal(trimmed, &m); err != nil {
		return nil, fmt.Errorf("settings must be a JSON object: %w", err)
	}
	if m == nil {
		return map[string]any{}, nil
	}
	return m, nil
}

func encodeSettingsJSON(m map[string]any) (*apiextensionsv1.JSON, error) {
	if m == nil {
		m = map[string]any{}
	}
	raw, err := json.Marshal(m)
	if err != nil {
		return nil, err
	}
	return &apiextensionsv1.JSON{Raw: raw}, nil
}

// deepMergeMaps returns a new map with override recursively merged over base.
func deepMergeMaps(base, override map[string]any) map[string]any {
	out := make(map[string]any, max(len(base), len(override)))
	for k, v := range base {
		out[k] = cloneJSONValue(v)
	}
	for k, ov := range override {
		if ovMap, ok := ov.(map[string]any); ok {
			if baseMap, ok := out[k].(map[string]any); ok {
				out[k] = deepMergeMaps(baseMap, ovMap)
				continue
			}
		}
		out[k] = cloneJSONValue(ov)
	}
	return out
}

func cloneJSONValue(v any) any {
	switch val := v.(type) {
	case map[string]any:
		cp := make(map[string]any, len(val))
		for k, elem := range val {
			cp[k] = cloneJSONValue(elem)
		}
		return cp
	case []any:
		cp := make([]any, len(val))
		for i, elem := range val {
			cp[i] = cloneJSONValue(elem)
		}
		return cp
	default:
		return val
	}
}

// stripIntroducedNils removes keys whose value became nil during partial
// override migration unless that key was already explicitly nil in original.
func stripIntroducedNils(original, migrated map[string]any) map[string]any {
	out := make(map[string]any, len(migrated))
	for k, v := range migrated {
		origVal, existed := original[k]
		if v == nil {
			if existed && origVal == nil {
				out[k] = nil
			}
			continue
		}
		if subMap, ok := v.(map[string]any); ok {
			origSub, _ := origVal.(map[string]any)
			cleaned := stripIntroducedNils(origSub, subMap)
			if len(cleaned) == 0 && len(subMap) > 0 && !existed {
				continue
			}
			out[k] = cleaned
			continue
		}
		out[k] = v
	}
	return out
}

func rawSettingsBackup(j *apiextensionsv1.JSON) string {
	if j == nil || len(bytes.TrimSpace(j.Raw)) == 0 {
		return "{}"
	}
	return string(bytes.TrimSpace(j.Raw))
}

// reconcilePlugin handles native workload reconciliation for a plugin-backed Instance.
func (r *InstanceReconciler) reconcilePlugin(
	ctx context.Context,
	inst *v1alpha1.Instance,
	comp *v1alpha1.Component,
	env *v1alpha1.Environment,
	st *instanceStatus,
) (ctrl.Result, error) {
	project := comp.Namespace

	// Ensure finalizer so outputs UI RBAC and Secrets are cleaned up cleanly on deletion.
	if err := r.ensureWorkloadFinalizer(ctx, inst); err != nil {
		return ctrl.Result{}, err
	}

	// 1. Verify Plugin exists, is in scope, is Ready, and fetch its artifact.
	resolved, reason, msg, transient, err := resolvePluginForComponent(
		ctx, r.Client, r.APIReader, r.Puller, r.OperatorNamespace, project, comp,
	)
	if err != nil {
		return ctrl.Result{}, err
	}
	if reason != "" {
		if transient {
			st.wait(reason, msg)
			if reason == v1alpha1.ReasonFetchFailed || reason == v1alpha1.ReasonPullSecretNotFound {
				return ctrl.Result{RequeueAfter: retryAfter}, nil
			}
			return ctrl.Result{}, nil
		}
		st.fail(reason, msg)
		return ctrl.Result{}, nil
	}

	// 1.5 Select provisioning option early so per-option settingsSchema can be
	// used for settings validation and provider immutability is enforced first.
	approvedK8sCRDs := resolved.plugin.Spec.ApprovedRuntimePermissions[k8sbackend.RuntimeName]
	selectedProv, selectedID, provReason, provMsg, err := selectProvision(
		resolved.componentType,
		r.RESTMapper(),
		approvedK8sCRDs,
		inst.Spec.Provider,
		comp.Spec.Provider,
		inst.Status.Provider,
	)
	if err != nil {
		return ctrl.Result{}, err
	}
	if provReason != "" {
		st.fail(provReason, provMsg)
		return ctrl.Result{}, nil
	}

	effectiveSchema := resolved.componentType.SettingsSchemaForProvision(selectedProv)
	schemaCacheKey := comp.Spec.ComponentType
	if selectedID != "" {
		schemaCacheKey = comp.Spec.ComponentType + ":" + selectedID
	}

	// 2. Ensure parent Component has migrated to the plugin's target schema version
	// before merging and deploying. Never touch a running workload while a
	// migration or settings validation is failing.
	targetVer := resolved.componentType.SchemaVersion
	if targetVer > 0 && comp.Spec.SchemaVersion > 0 && comp.Spec.SchemaVersion < targetVer {
		if cond := meta.FindStatusCondition(comp.Status.Conditions, v1alpha1.ConditionReady); cond != nil &&
			cond.Status == metav1.ConditionFalse &&
			(cond.Reason == v1alpha1.ReasonMigrationFailed || cond.Reason == v1alpha1.ReasonInvalidSettings) {
			st.fail(cond.Reason, cond.Message)
			return ctrl.Result{}, nil
		}
		st.wait(v1alpha1.ReasonDeploying, fmt.Sprintf("waiting for component %q settings migration to v%d", comp.Name, targetVer))
		return ctrl.Result{}, nil
	}
	if targetVer > 0 && comp.Spec.SchemaVersion > targetVer {
		st.fail(v1alpha1.ReasonMigrationFailed,
			fmt.Sprintf("component %q schemaVersion v%d exceeds plugin target v%d", comp.Name, comp.Spec.SchemaVersion, targetVer))
		return ctrl.Result{}, nil
	}

	validator := r.Validator
	if validator == nil {
		validator = schema.NewValidator()
	}

	compSettings, err := decodeSettingsJSON(comp.Spec.Settings)
	if err != nil {
		st.fail(v1alpha1.ReasonInvalidSettings, fmt.Sprintf("component settings: %v", err))
		return ctrl.Result{}, nil
	}

	// 3. Migrate per-environment Instance.spec.settings overrides when needed.
	instSettings, err := decodeSettingsJSON(inst.Spec.Settings)
	if err != nil {
		st.fail(v1alpha1.ReasonInvalidSettings, fmt.Sprintf("instance settings: %v", err))
		return ctrl.Result{}, nil
	}
	if targetVer > 0 {
		if inst.Spec.SchemaVersion > targetVer {
			st.fail(v1alpha1.ReasonMigrationFailed,
				fmt.Sprintf("instance schemaVersion v%d exceeds plugin target v%d", inst.Spec.SchemaVersion, targetVer))
			return ctrl.Result{}, nil
		}
		if inst.Spec.SchemaVersion > 0 && inst.Spec.SchemaVersion < targetVer {
			if len(instSettings) > 0 {
				migratedOverride, migErr := migrate.Run(ctx, migrate.RunArgs{
					MigrationsDir: resolved.artifact.MigrationsDir(),
					ComponentType: comp.Spec.ComponentType,
					FromVersion:   inst.Spec.SchemaVersion,
					ToVersion:     targetVer,
					Settings:      instSettings,
				})
				if migErr != nil {
					st.fail(v1alpha1.ReasonMigrationFailed, migErr.Error())
					return ctrl.Result{}, nil
				}
				migratedOverride = stripIntroducedNils(instSettings, migratedOverride)
				candidateMerged := deepMergeMaps(compSettings, migratedOverride)
				if valErr := validator.Validate(schema.ValidateArgs{
					Digest:        resolved.artifact.Digest,
					ComponentType: schemaCacheKey,
					Schema:        effectiveSchema,
					Settings:      candidateMerged,
				}); valErr != nil {
					st.fail(v1alpha1.ReasonInvalidSettings, valErr.Error())
					return ctrl.Result{}, nil
				}
				encoded, encErr := encodeSettingsJSON(migratedOverride)
				if encErr != nil {
					return ctrl.Result{}, fmt.Errorf("encode migrated instance settings: %w", encErr)
				}
				base := inst.DeepCopy()
				if inst.Annotations == nil {
					inst.Annotations = map[string]string{}
				}
				backup := rawSettingsBackup(inst.Spec.Settings)
				inst.Annotations[v1alpha1.AnnotationPreMigrationBackup] = backup
				inst.Annotations[v1alpha1.SettingsBackupAnnotation(inst.Spec.SchemaVersion)] = backup
				inst.Spec.Settings = encoded
				inst.Spec.SchemaVersion = targetVer
				if err := r.Patch(ctx, inst, client.MergeFromWithOptions(base, client.MergeFromWithOptimisticLock{})); err != nil {
					return ctrl.Result{}, err
				}
				st.ObservedGeneration = inst.Generation
				st.generation = inst.Generation
				instSettings = migratedOverride
			} else {
				base := inst.DeepCopy()
				inst.Spec.SchemaVersion = targetVer
				if err := r.Patch(ctx, inst, client.MergeFromWithOptions(base, client.MergeFromWithOptimisticLock{})); err != nil {
					return ctrl.Result{}, err
				}
				st.ObservedGeneration = inst.Generation
				st.generation = inst.Generation
			}
		}
	}

	// 4. Deep-merge Component + Instance settings and validate against JSON Schema 2020-12.
	mergedSettings := deepMergeMaps(compSettings, instSettings)
	if err := validator.Validate(schema.ValidateArgs{
		Digest:        resolved.artifact.Digest,
		ComponentType: schemaCacheKey,
		Schema:        effectiveSchema,
		Settings:      mergedSettings,
	}); err != nil {
		st.fail(v1alpha1.ReasonInvalidSettings, err.Error())
		return ctrl.Result{}, nil
	}

	// Stamp initial schemaVersion on instance overrides once validated so future
	// upgrades know which version they were written against.
	if targetVer > 0 && inst.Spec.SchemaVersion == 0 && len(instSettings) > 0 {
		base := inst.DeepCopy()
		inst.Spec.SchemaVersion = targetVer
		if err := r.Patch(ctx, inst, client.MergeFromWithOptions(base, client.MergeFromWithOptimisticLock{})); err != nil {
			return ctrl.Result{}, err
		}
		st.ObservedGeneration = inst.Generation
		st.generation = inst.Generation
	}

	// 5. Resolve ${{ <targetComponent>.<OUTPUT> }} in merged settings (in memory
	// only â€” never written back to CRD specs or status.revisions) and in user env vars.
	resolvedSettings, waiting, err := r.resolveSettingsRefs(ctx, inst.Namespace, mergedSettings)
	if err != nil {
		return ctrl.Result{}, err
	}
	if waiting != "" {
		st.wait(v1alpha1.ReasonDependencyNotReady, waiting)
		return ctrl.Result{}, nil
	}

	extraEnv, secretAtt, waitReason, waiting, err := r.resolvedWorkloadEnv(ctx, inst, comp, project, env.Name)
	if err != nil {
		return ctrl.Result{}, err
	}
	if waiting != "" {
		if waitReason == "" {
			waitReason = v1alpha1.ReasonDependencyNotReady
		} else {
			st.secretsReady(false, waitReason, waiting)
		}
		st.wait(waitReason, waiting)
		return ctrl.Result{}, nil
	}
	st.secretsReady(true, v1alpha1.ReasonReconciled, "")

	effectiveOutputs := resolved.componentType.EffectiveOutputs(selectedProv)

	var varsHash string
	if selectedProv.Workload != nil && selectedProv.Workload.InheritEnvVars {
		varsHash, err = r.variablesHash(ctx, inst.Namespace)
		if err != nil {
			return ctrl.Result{}, err
		}
	}

	// 6. Reconcile using the selected provision option:
	//    - Kubernetes backend (manifests/CRD/Helm) via k8sbackend.Reconcile
	//    - Core semantic resource (database/kv/object-storage) via k8sbackend.ReconcileCoreResource
	//    - Portable container workload via workload.Reconcile
	var (
		reconciledOutputs *workload.OutputsResult
		reconciledRuntime *v1alpha1.InstanceRuntimeStatus
		reconciledURL     string
		reconciledImage   string
		available         bool
		availReason       string
		availMessage      string
		routeReason       string
		routeMessage      string
		requeueAfter      time.Duration
	)

	gwCfg := workload.GatewayConfig{
		Namespace: r.Gateway.Namespace,
		Name:      r.Gateway.Name,
		Listener:  r.Gateway.Listener,
	}

	switch {
	case selectedProv.Runtime == k8sbackend.RuntimeName:
		k8sCfg, cfgErr := k8sbackend.ParseConfig(selectedProv.Config)
		if cfgErr != nil {
			st.fail(v1alpha1.ReasonRolloutFailed, cfgErr.Error())
			return ctrl.Result{}, nil
		}
		kRes, kErr := k8sbackend.Reconcile(ctx, k8sbackend.ReconcileArgs{
			Client:       r.Client,
			APIReader:    r.APIReader,
			Scheme:       r.Scheme(),
			RESTMapper:   r.RESTMapper(),
			Instance:     inst,
			Component:    comp,
			Environment:  env.Name,
			Project:      project,
			Plugin:       comp.Spec.Plugin,
			Artifact:     resolved.artifact,
			Config:       k8sCfg,
			ApprovedCRDs: approvedK8sCRDs,
			Settings:     resolvedSettings,
			Outputs:      effectiveOutputs,
			GatewayAPI:   r.gatewayAPI,
			Gateway:      gwCfg,
		})
		if kErr != nil {
			st.fail(v1alpha1.ReasonRolloutFailed, kErr.Error())
			return ctrl.Result{RequeueAfter: retryAfter}, nil
		}
		reconciledOutputs = kRes.Outputs
		reconciledRuntime = kRes.Runtime
		reconciledURL = kRes.URL
		reconciledImage = kRes.Image
		available = kRes.Available
		availReason = kRes.AvailReason
		availMessage = kRes.AvailMessage
		requeueAfter = kRes.RequeueAfter

	case selectedProv.Resource != nil:
		cRes, cErr := k8sbackend.ReconcileCoreResource(ctx, k8sbackend.ReconcileCoreResourceArgs{
			ReconcileArgs: k8sbackend.ReconcileArgs{
				Client:       r.Client,
				APIReader:    r.APIReader,
				Scheme:       r.Scheme(),
				RESTMapper:   r.RESTMapper(),
				Instance:     inst,
				Component:    comp,
				Environment:  env.Name,
				Project:      project,
				Plugin:       comp.Spec.Plugin,
				Artifact:     resolved.artifact,
				ApprovedCRDs: approvedK8sCRDs,
				Settings:     resolvedSettings,
				Outputs:      effectiveOutputs,
				GatewayAPI:   r.gatewayAPI,
				Gateway:      gwCfg,
			},
			CoreSpec:  *selectedProv.Resource,
			Providers: r.CoreProviders,
		})
		if cErr != nil {
			st.fail(v1alpha1.ReasonRolloutFailed, cErr.Error())
			return ctrl.Result{RequeueAfter: retryAfter}, nil
		}
		reconciledOutputs = cRes.Outputs
		reconciledRuntime = cRes.Runtime
		reconciledURL = cRes.URL
		reconciledImage = cRes.Image
		available = cRes.Available
		availReason = cRes.AvailReason
		availMessage = cRes.AvailMessage
		requeueAfter = cRes.RequeueAfter

	default:
		res, wErr := workload.Reconcile(ctx, workload.ReconcileArgs{
			Client:         r.Client,
			APIReader:      r.APIReader,
			Scheme:         r.Scheme(),
			Instance:       inst,
			Component:      comp,
			Environment:    env.Name,
			Project:        project,
			Plugin:         comp.Spec.Plugin,
			Spec:           *selectedProv.Workload,
			Outputs:        effectiveOutputs,
			Settings:       resolvedSettings,
			ExtraEnv:       extraEnv,
			VariablesHash:  varsHash,
			PodAnnotations: secretAtt.PodAnnotations,
			GatewayAPI:     r.gatewayAPI,
			Gateway:        gwCfg,
		})
		if wErr != nil {
			st.fail(v1alpha1.ReasonRolloutFailed, wErr.Error())
			return ctrl.Result{RequeueAfter: retryAfter}, nil
		}
		reconciledOutputs = res.Outputs
		reconciledRuntime = res.Runtime
		reconciledURL = res.URL
		reconciledImage = res.Rendered.Image
		available = res.Available
		availReason = res.AvailReason
		availMessage = res.AvailMessage
		routeReason = res.RouteReason
		routeMessage = res.RouteMessage
	}

	// 7. Sync sensitive outputs Secret + least-privilege UI SA RBAC.
	labels := workload.Labels(project, env.Name, comp.Name, inst.Name, comp.Spec.Plugin)
	if err := r.syncOutputsSecret(ctx, inst, labels, reconciledOutputs.SecretData); err != nil {
		return ctrl.Result{}, fmt.Errorf("sync outputs secret: %w", err)
	}

	if len(reconciledOutputs.StatusOutputs) > 0 {
		st.ComponentOutputs = reconciledOutputs.StatusOutputs
	} else {
		st.ComponentOutputs = nil
	}
	st.Provider = selectedID
	st.URL = reconciledURL
	st.Image = reconciledImage
	st.ReadyReplicas = reconciledRuntime.ReadyReplicas

	// 8. Record revision snapshot (max 10) whenever image or merged CRD settings change.
	// Snapshot uses un-interpolated mergedSettings so secrets never enter status.revisions.
	snapshotJSON, err := encodeSettingsJSON(mergedSettings)
	if err != nil {
		return ctrl.Result{}, fmt.Errorf("encode revision settings snapshot: %w", err)
	}
	revNum, revChanged := recordRevision(st.InstanceStatus, reconciledImage, snapshotJSON)
	reconciledRuntime.Revision = revNum
	st.Runtime = reconciledRuntime
	if revChanged || st.LastDeployedAt == nil {
		now := metav1.Now()
		st.LastDeployedAt = &now
	}

	// 9. Report readiness.
	st.source(true, v1alpha1.ReasonResolved, fmt.Sprintf("plugin %s/%s (%s)", comp.Spec.Plugin, comp.Spec.ComponentType, resolved.plugin.Status.Version))
	st.available(available, availReason, availMessage)
	if routeReason != "" {
		st.unrouted(routeReason, routeMessage)
	}
	return ctrl.Result{RequeueAfter: requeueAfter}, nil
}

// recordRevision appends a new InstanceRevisionSummary when image or settings
// differ from the latest revision, capping the history to maxInstanceRevisions.
func recordRevision(status *v1alpha1.InstanceStatus, image string, settings *apiextensionsv1.JSON) (int32, bool) {
	if len(status.Revisions) > 0 {
		last := status.Revisions[len(status.Revisions)-1]
		if last.Image == image && jsonEqual(last.Settings, settings) {
			return last.Revision, false
		}
	}
	var nextRev int32 = 1
	if len(status.Revisions) > 0 {
		nextRev = status.Revisions[len(status.Revisions)-1].Revision + 1
	}
	status.Revisions = append(status.Revisions, v1alpha1.InstanceRevisionSummary{
		Revision:  nextRev,
		Image:     image,
		Settings:  settings,
		CreatedAt: metav1.Now(),
	})
	if len(status.Revisions) > maxInstanceRevisions {
		status.Revisions = status.Revisions[len(status.Revisions)-maxInstanceRevisions:]
	}
	return nextRev, true
}

func jsonEqual(a, b *apiextensionsv1.JSON) bool {
	var rawA, rawB []byte
	if a != nil {
		rawA = bytes.TrimSpace(a.Raw)
	}
	if b != nil {
		rawB = bytes.TrimSpace(b.Raw)
	}
	return bytes.Equal(rawA, rawB)
}

func (r *InstanceReconciler) ensureWorkloadFinalizer(ctx context.Context, inst *v1alpha1.Instance) error {
	base := inst.DeepCopy()
	controllerutil.AddFinalizer(inst, v1alpha1.FinalizerWorkload)
	if equality.Semantic.DeepEqual(base.ObjectMeta, inst.ObjectMeta) {
		return nil
	}
	return r.Patch(ctx, inst, client.MergeFromWithOptions(base, client.MergeFromWithOptimisticLock{}))
}

func (r *InstanceReconciler) finalize(ctx context.Context, inst *v1alpha1.Instance) error {
	if !controllerutil.ContainsFinalizer(inst, v1alpha1.FinalizerWorkload) {
		return nil
	}
	// Clean up owned outputs Secret and its UI RBAC explicitly (envtest has no GC controller).
	if err := r.deleteOutputsUIRBAC(ctx, inst); err != nil {
		return err
	}
	var sec corev1.Secret
	secKey := client.ObjectKey{Namespace: inst.Namespace, Name: workload.OutputsSecretName(inst.Name)}
	if err := r.Get(ctx, secKey, &sec); err != nil {
		if !apierrors.IsNotFound(err) {
			return fmt.Errorf("get outputs secret %s: %w", secKey, err)
		}
	} else if metav1.IsControlledBy(&sec, inst) {
		if err := r.Delete(ctx, &sec); client.IgnoreNotFound(err) != nil {
			return fmt.Errorf("delete outputs secret %s: %w", secKey, err)
		}
	}

	base := inst.DeepCopy()
	controllerutil.RemoveFinalizer(inst, v1alpha1.FinalizerWorkload)
	return r.Patch(ctx, inst, client.MergeFromWithOptions(base, client.MergeFromWithOptimisticLock{}))
}

func (r *InstanceReconciler) syncOutputsSecret(
	ctx context.Context,
	inst *v1alpha1.Instance,
	labels map[string]string,
	secretData map[string][]byte,
) error {
	secretName := workload.OutputsSecretName(inst.Name)
	if len(secretData) == 0 {
		if err := r.deleteOutputsUIRBAC(ctx, inst); err != nil {
			return err
		}
		var existing corev1.Secret
		err := r.Get(ctx, client.ObjectKey{Namespace: inst.Namespace, Name: secretName}, &existing)
		if err != nil {
			return client.IgnoreNotFound(err)
		}
		if metav1.IsControlledBy(&existing, inst) {
			return client.IgnoreNotFound(r.Delete(ctx, &existing))
		}
		return nil
	}

	owner := metav1ac.OwnerReference().
		WithAPIVersion(v1alpha1.GroupVersion.String()).
		WithKind("Instance").
		WithName(inst.Name).
		WithUID(inst.UID).
		WithController(true).
		WithBlockOwnerDeletion(true)

	secApply := corev1ac.Secret(secretName, inst.Namespace).
		WithLabels(labels).
		WithOwnerReferences(owner).
		WithType(corev1.SecretTypeOpaque).
		WithData(secretData)
	if err := r.apply(ctx, secApply); err != nil {
		return err
	}
	return r.reconcileOutputsUIRBAC(ctx, inst, labels, secretName)
}

func (r *InstanceReconciler) reconcileOutputsUIRBAC(
	ctx context.Context,
	inst *v1alpha1.Instance,
	labels map[string]string,
	secretName string,
) error {
	uiSA := effectiveUIServiceAccount(r.UIServiceAccount, r.OperatorNamespace)
	rbacName := OutputsUIRBACName(inst.Name)
	rbacLabels := map[string]string{
		v1alpha1.LabelManagedBy:   v1alpha1.ManagedByValue,
		v1alpha1.LabelProject:     labels[v1alpha1.LabelProject],
		v1alpha1.LabelEnvironment: labels[v1alpha1.LabelEnvironment],
		v1alpha1.LabelComponent:   labels[v1alpha1.LabelComponent],
		v1alpha1.LabelInstance:    inst.Name,
	}

	wantRole := &rbacv1.Role{
		ObjectMeta: metav1.ObjectMeta{
			Name:      rbacName,
			Namespace: inst.Namespace,
			Labels:    maps.Clone(rbacLabels),
		},
		Rules: []rbacv1.PolicyRule{{
			APIGroups:     []string{""},
			Resources:     []string{"secrets"},
			ResourceNames: []string{secretName},
			Verbs:         []string{"get"},
		}},
	}
	if err := controllerutil.SetControllerReference(inst, wantRole, r.Scheme()); err != nil {
		return fmt.Errorf("set owner reference on outputs role %s/%s: %w", inst.Namespace, rbacName, err)
	}
	if err := r.ensureOwnedRole(ctx, inst, wantRole); err != nil {
		return fmt.Errorf("reconcile outputs role %s/%s: %w", inst.Namespace, rbacName, err)
	}

	wantRB := &rbacv1.RoleBinding{
		ObjectMeta: metav1.ObjectMeta{
			Name:      rbacName,
			Namespace: inst.Namespace,
			Labels:    maps.Clone(rbacLabels),
		},
		RoleRef: rbacv1.RoleRef{
			APIGroup: rbacv1.GroupName,
			Kind:     "Role",
			Name:     rbacName,
		},
		Subjects: []rbacv1.Subject{{
			Kind:      rbacv1.ServiceAccountKind,
			Name:      uiSA.Name,
			Namespace: uiSA.Namespace,
		}},
	}
	if err := controllerutil.SetControllerReference(inst, wantRB, r.Scheme()); err != nil {
		return fmt.Errorf("set owner reference on outputs rolebinding %s/%s: %w", inst.Namespace, rbacName, err)
	}
	if err := r.ensureOwnedRoleBinding(ctx, inst, wantRB); err != nil {
		return fmt.Errorf("reconcile outputs rolebinding %s/%s: %w", inst.Namespace, rbacName, err)
	}
	return nil
}

func (r *InstanceReconciler) ensureOwnedRole(ctx context.Context, inst *v1alpha1.Instance, want *rbacv1.Role) error {
	var got rbacv1.Role
	err := r.Get(ctx, client.ObjectKeyFromObject(want), &got)
	switch {
	case apierrors.IsNotFound(err):
		return client.IgnoreAlreadyExists(r.Create(ctx, want))
	case err != nil:
		return err
	case !metav1.IsControlledBy(&got, inst):
		return fmt.Errorf("role %s/%s exists and is not owned by instance %q", want.Namespace, want.Name, inst.Name)
	}
	if equality.Semantic.DeepEqual(got.Rules, want.Rules) &&
		maps.Equal(got.Labels, want.Labels) &&
		equality.Semantic.DeepEqual(got.OwnerReferences, want.OwnerReferences) {
		return nil
	}
	got.Rules = want.Rules
	got.Labels = want.Labels
	got.OwnerReferences = want.OwnerReferences
	return r.Update(ctx, &got)
}

func (r *InstanceReconciler) ensureOwnedRoleBinding(ctx context.Context, inst *v1alpha1.Instance, want *rbacv1.RoleBinding) error {
	var got rbacv1.RoleBinding
	err := r.Get(ctx, client.ObjectKeyFromObject(want), &got)
	switch {
	case apierrors.IsNotFound(err):
		return client.IgnoreAlreadyExists(r.Create(ctx, want))
	case err != nil:
		return err
	case !metav1.IsControlledBy(&got, inst):
		return fmt.Errorf("rolebinding %s/%s exists and is not owned by instance %q", want.Namespace, want.Name, inst.Name)
	case got.RoleRef != want.RoleRef:
		if err := r.Delete(ctx, &got); client.IgnoreNotFound(err) != nil {
			return err
		}
		return client.IgnoreAlreadyExists(r.Create(ctx, want))
	}
	if equality.Semantic.DeepEqual(got.Subjects, want.Subjects) &&
		maps.Equal(got.Labels, want.Labels) &&
		equality.Semantic.DeepEqual(got.OwnerReferences, want.OwnerReferences) {
		return nil
	}
	got.Subjects = want.Subjects
	got.Labels = want.Labels
	got.OwnerReferences = want.OwnerReferences
	return r.Update(ctx, &got)
}

func (r *InstanceReconciler) deleteOutputsUIRBAC(ctx context.Context, inst *v1alpha1.Instance) error {
	rbacName := OutputsUIRBACName(inst.Name)
	var rb rbacv1.RoleBinding
	if err := r.Get(ctx, client.ObjectKey{Namespace: inst.Namespace, Name: rbacName}, &rb); err == nil {
		if metav1.IsControlledBy(&rb, inst) {
			if err := client.IgnoreNotFound(r.Delete(ctx, &rb)); err != nil {
				return fmt.Errorf("delete outputs rolebinding %s/%s: %w", inst.Namespace, rbacName, err)
			}
		}
	} else if !apierrors.IsNotFound(err) {
		return fmt.Errorf("get outputs rolebinding %s/%s: %w", inst.Namespace, rbacName, err)
	}

	var role rbacv1.Role
	if err := r.Get(ctx, client.ObjectKey{Namespace: inst.Namespace, Name: rbacName}, &role); err == nil {
		if metav1.IsControlledBy(&role, inst) {
			if err := client.IgnoreNotFound(r.Delete(ctx, &role)); err != nil {
				return fmt.Errorf("delete outputs role %s/%s: %w", inst.Namespace, rbacName, err)
			}
		}
	} else if !apierrors.IsNotFound(err) {
		return fmt.Errorf("get outputs role %s/%s: %w", inst.Namespace, rbacName, err)
	}
	return nil
}

// resolvedOutput describes a single output looked up from a sibling
// Instance in the same Environment namespace.
type resolvedOutput struct {
	found      bool
	sensitive  bool
	value      string
	secretName string
	secretKey  string
}

// lookupComponentOutput resolves outputName from targetComponent in namespace,
// checking status.componentOutputs (and <targetComponent>-outputs Secret for
// sensitive outputs) first, then falling back to legacy status.outputs.
func (r *InstanceReconciler) lookupComponentOutput(
	ctx context.Context,
	namespace, targetComponent, outputName string,
) (resolvedOutput, error) {
	var other v1alpha1.Instance
	if err := r.Get(ctx, client.ObjectKey{Namespace: namespace, Name: targetComponent}, &other); err != nil {
		if apierrors.IsNotFound(err) {
			return resolvedOutput{}, nil
		}
		return resolvedOutput{}, err
	}

	// 1. Plugin-backed componentOutputs map.
	if entry, ok := other.Status.ComponentOutputs[outputName]; ok {
		if entry.Sensitive {
			secName := workload.OutputsSecretName(targetComponent)
			reader := r.APIReader
			if reader == nil {
				reader = r.Client
			}
			var sec corev1.Secret
			if err := reader.Get(ctx, client.ObjectKey{Namespace: namespace, Name: secName}, &sec); err != nil {
				if apierrors.IsNotFound(err) {
					return resolvedOutput{}, nil
				}
				return resolvedOutput{}, err
			}
			data, exists := sec.Data[outputName]
			if !exists {
				return resolvedOutput{}, nil
			}
			return resolvedOutput{
				found:      true,
				sensitive:  true,
				value:      string(data),
				secretName: secName,
				secretKey:  outputName,
			}, nil
		}
		if entry.Value == "" {
			return resolvedOutput{}, nil
		}
		return resolvedOutput{
			found: true,
			value: entry.Value,
		}, nil
	}

	// 2. Legacy status.outputs fallback.
	if out := other.Status.Outputs; out != nil {
		var val string
		switch v1alpha1.ComponentOutput(outputName) {
		case v1alpha1.OutputHost:
			val = out.Host
		case v1alpha1.OutputPort:
			if out.Port != 0 {
				val = strconv.Itoa(int(out.Port))
			}
		case v1alpha1.OutputInternalURL:
			val = out.InternalURL
		case v1alpha1.OutputURL:
			val = out.URL
		}
		if val != "" {
			return resolvedOutput{found: true, value: val}, nil
		}
	}

	return resolvedOutput{}, nil
}

// resolveSettingsRefs walks settings recursively and replaces all
// ${{ <targetComponent>.<OUTPUT> }} tokens in memory.
func (r *InstanceReconciler) resolveSettingsRefs(
	ctx context.Context,
	namespace string,
	settings map[string]any,
) (resolved map[string]any, waiting string, err error) {
	out, waitMsg, err := r.resolveValueRefs(ctx, namespace, settings)
	if err != nil || waitMsg != "" {
		return nil, waitMsg, err
	}
	resMap, ok := out.(map[string]any)
	if !ok {
		return map[string]any{}, "", nil
	}
	return resMap, "", nil
}

func (r *InstanceReconciler) resolveValueRefs(
	ctx context.Context,
	namespace string,
	v any,
) (any, string, error) {
	switch val := v.(type) {
	case string:
		return r.resolveStringRefs(ctx, namespace, val)
	case map[string]any:
		out := make(map[string]any, len(val))
		for k, elem := range val {
			res, waitMsg, err := r.resolveValueRefs(ctx, namespace, elem)
			if err != nil || waitMsg != "" {
				return nil, waitMsg, err
			}
			out[k] = res
		}
		return out, "", nil
	case []any:
		out := make([]any, len(val))
		for i, elem := range val {
			res, waitMsg, err := r.resolveValueRefs(ctx, namespace, elem)
			if err != nil || waitMsg != "" {
				return nil, waitMsg, err
			}
			out[i] = res
		}
		return out, "", nil
	default:
		return val, "", nil
	}
}

func (r *InstanceReconciler) resolveStringRefs(
	ctx context.Context,
	namespace string,
	s string,
) (string, string, error) {
	if !strings.Contains(s, "${{") {
		return s, "", nil
	}
	matches := varRefPattern.FindAllStringSubmatchIndex(s, -1)
	if len(matches) == 0 {
		return s, "", nil
	}

	var b strings.Builder
	last := 0
	for _, m := range matches {
		b.WriteString(s[last:m[0]])
		targetComp := s[m[2]:m[3]]
		outputName := s[m[4]:m[5]]
		out, err := r.lookupComponentOutput(ctx, namespace, targetComp, outputName)
		if err != nil {
			return "", "", err
		}
		if !out.found {
			return "", fmt.Sprintf("waiting for output %s of component %q", outputName, targetComp), nil
		}
		b.WriteString(out.value)
		last = m[1]
	}
	b.WriteString(s[last:])
	return b.String(), "", nil
}

// resolveEnvStringRefs resolves ${{ <targetComponent>.<OUTPUT> }} references in
// a container env var value. Sensitive outputs are never inlined into Pod specs;
// instead, a secretKeyRef-backed helper env var is returned (to be placed before
// the composed env var) and referenced via Kubernetes $(VAR) substitution.
func (r *InstanceReconciler) resolveEnvStringRefs(
	ctx context.Context,
	namespace, envName, raw string,
	usedNames map[string]bool,
) (helperVars []corev1.EnvVar, value, waiting string, err error) {
	if !strings.Contains(raw, "${{") {
		return nil, raw, "", nil
	}
	matches := varRefPattern.FindAllStringSubmatchIndex(raw, -1)
	if len(matches) == 0 {
		return nil, raw, "", nil
	}

	var b strings.Builder
	last := 0
	safeEnvName := sanitizeEnvIdent(envName)
	for idx, m := range matches {
		b.WriteString(strings.ReplaceAll(raw[last:m[0]], "$", "$$"))
		targetComp := raw[m[2]:m[3]]
		outputName := raw[m[4]:m[5]]
		out, err := r.lookupComponentOutput(ctx, namespace, targetComp, outputName)
		if err != nil {
			return nil, "", "", err
		}
		if !out.found {
			return nil, "", fmt.Sprintf("waiting for output %s of component %q", outputName, targetComp), nil
		}
		if out.sensitive {
			refVar := nextHelperEnvName(safeEnvName, idx, usedNames)
			helperVars = append(helperVars, corev1.EnvVar{
				Name: refVar,
				ValueFrom: &corev1.EnvVarSource{
					SecretKeyRef: &corev1.SecretKeySelector{
						LocalObjectReference: corev1.LocalObjectReference{Name: out.secretName},
						Key:                  out.secretKey,
					},
				},
			})
			b.WriteString("$(" + refVar + ")")
		} else {
			b.WriteString(strings.ReplaceAll(out.value, "$", "$$"))
		}
		last = m[1]
	}
	b.WriteString(strings.ReplaceAll(raw[last:], "$", "$$"))
	return helperVars, b.String(), "", nil
}

func sanitizeEnvIdent(name string) string {
	var b strings.Builder
	b.Grow(len(name))
	for i := range len(name) {
		c := name[i]
		if (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_' {
			b.WriteByte(c)
		} else {
			b.WriteByte('_')
		}
	}
	return b.String()
}

func nextHelperEnvName(safeEnvName string, idx int, usedNames map[string]bool) string {
	base := fmt.Sprintf("__MOONRAKE_REF_%s_%d", safeEnvName, idx)
	if usedNames == nil {
		return base
	}
	name := base
	for n := 1; usedNames[name]; n++ {
		name = fmt.Sprintf("%s_%d", base, n)
	}
	usedNames[name] = true
	return name
}

// resolvedWorkloadEnv resolves merged Component + Instance env vars into
// corev1.EnvVar entries, using secretKeyRef for sensitive component outputs so
// secrets are never passed in plaintext Pod specs.
func (r *InstanceReconciler) resolvedWorkloadEnv(
	ctx context.Context,
	inst *v1alpha1.Instance,
	comp *v1alpha1.Component,
	project, envName string,
) (vars []corev1.EnvVar, att secrets.PodAttachment, waitReason string, waiting string, err error) {
	merged := mergeEnv(comp.Spec.Env, inst.Spec.Env)
	target := instanceSecretTarget(inst, project, envName)
	sharedStores, err := r.matchingSharedStores(ctx, project, envName)
	if err != nil {
		return nil, secrets.PodAttachment{}, "", "", err
	}
	bindings, err := secrets.ResolveBindings(ctx, r.Client, target, merged, sharedStores...)
	if err != nil {
		if reason := secretErrorReason(err); reason != "" {
			return nil, secrets.PodAttachment{}, reason, err.Error(), nil
		}
		return nil, secrets.PodAttachment{}, "", "", err
	}
	att, err = r.secretsBinder().Bind(ctx, secrets.DefaultStoreConfig(), target, bindings)
	if err != nil {
		return nil, secrets.PodAttachment{}, "", "", err
	}
	secretEnvByName := make(map[string]corev1.EnvVar, len(att.CoreEnv))
	for _, ev := range att.CoreEnv {
		secretEnvByName[ev.Name] = ev
	}
	usedNames := make(map[string]bool, len(merged)+len(att.CoreEnv))
	for _, v := range merged {
		usedNames[v.Name] = true
	}
	for _, ev := range att.CoreEnv {
		usedNames[ev.Name] = true
	}
	emitted := make(map[string]struct{}, len(merged))

	vars = make([]corev1.EnvVar, 0, len(merged)+len(att.CoreEnv))
	for _, v := range merged {
		switch {
		case v.Value != nil:
			if m := exactVarRefPattern.FindStringSubmatch(*v.Value); m != nil {
				out, err := r.lookupComponentOutput(ctx, inst.Namespace, m[1], m[2])
				if err != nil {
					return nil, secrets.PodAttachment{}, "", "", err
				}
				if !out.found {
					return nil, secrets.PodAttachment{}, "", fmt.Sprintf("waiting for output %s of component %q for %s", m[2], m[1], v.Name), nil
				}
				if out.sensitive {
					vars = append(vars, corev1.EnvVar{
						Name: v.Name,
						ValueFrom: &corev1.EnvVarSource{
							SecretKeyRef: &corev1.SecretKeySelector{
								LocalObjectReference: corev1.LocalObjectReference{Name: out.secretName},
								Key:                  out.secretKey,
							},
						},
					})
					emitted[v.Name] = struct{}{}
					continue
				}
				vars = append(vars, corev1.EnvVar{Name: v.Name, Value: out.value})
				emitted[v.Name] = struct{}{}
				continue
			}
			helperVars, resolved, waitMsg, err := r.resolveEnvStringRefs(ctx, inst.Namespace, v.Name, *v.Value, usedNames)
			if err != nil {
				return nil, secrets.PodAttachment{}, "", "", err
			}
			if waitMsg != "" {
				return nil, secrets.PodAttachment{}, "", fmt.Sprintf("%s for %s", waitMsg, v.Name), nil
			}
			vars = append(vars, helperVars...)
			vars = append(vars, corev1.EnvVar{Name: v.Name, Value: resolved})
			emitted[v.Name] = struct{}{}

		case v.ValueFrom != nil && v.ValueFrom.SecretRef != nil:
			if bound, ok := secretEnvByName[v.Name]; ok {
				vars = append(vars, bound)
				emitted[v.Name] = struct{}{}
			}

		case v.ValueFrom != nil && v.ValueFrom.ComponentRef != nil:
			ref := v.ValueFrom.ComponentRef
			out, err := r.lookupComponentOutput(ctx, inst.Namespace, ref.Name, string(ref.Output))
			if err != nil {
				return nil, secrets.PodAttachment{}, "", "", err
			}
			if !out.found {
				return nil, secrets.PodAttachment{}, "", fmt.Sprintf("waiting for output %s of component %q for %s", ref.Output, ref.Name, v.Name), nil
			}
			if out.sensitive {
				vars = append(vars, corev1.EnvVar{
					Name: v.Name,
					ValueFrom: &corev1.EnvVarSource{
						SecretKeyRef: &corev1.SecretKeySelector{
							LocalObjectReference: corev1.LocalObjectReference{Name: out.secretName},
							Key:                  out.secretKey,
						},
					},
				})
				emitted[v.Name] = struct{}{}
				continue
			}
			vars = append(vars, corev1.EnvVar{Name: v.Name, Value: out.value})
			emitted[v.Name] = struct{}{}
		}
	}
	for _, ev := range att.CoreEnv {
		if _, already := emitted[ev.Name]; already {
			continue
		}
		vars = append(vars, ev)
	}
	return vars, att, "", "", nil
}

// reconcilePluginComponent validates and migrates a plugin-backed Component's
// settings. It returns (reason, message, requeueAfter, err); when reason is
// non-empty, callers set Ready=False with that reason.
func (r *ComponentReconciler) reconcilePluginComponent(
	ctx context.Context,
	comp *v1alpha1.Component,
) (reason, message string, requeueAfter time.Duration, err error) {
	resolved, reason, msg, transient, err := resolvePluginForComponent(
		ctx, r.Client, r.APIReader, r.Puller, r.OperatorNamespace, comp.Namespace, comp,
	)
	if err != nil || reason != "" {
		if transient {
			return reason, msg, pluginRetryAfter, err
		}
		return reason, msg, 0, err
	}

	validator := r.Validator
	if validator == nil {
		validator = schema.NewValidator()
	}

	curSettings, err := decodeSettingsJSON(comp.Spec.Settings)
	if err != nil {
		return v1alpha1.ReasonInvalidSettings, err.Error(), 0, nil
	}

	effectiveCompSchema := resolved.componentType.EffectiveSettingsSchema(comp.Spec.Provider)
	compSchemaKey := comp.Spec.ComponentType
	if strings.TrimSpace(comp.Spec.Provider) != "" {
		compSchemaKey = comp.Spec.ComponentType + ":" + strings.TrimSpace(comp.Spec.Provider)
	}

	targetVer := resolved.componentType.SchemaVersion
	if targetVer > 0 {
		switch {
		case comp.Spec.SchemaVersion > targetVer:
			return v1alpha1.ReasonMigrationFailed,
				fmt.Sprintf("component schemaVersion v%d exceeds plugin target v%d", comp.Spec.SchemaVersion, targetVer), 0, nil

		case comp.Spec.SchemaVersion > 0 && comp.Spec.SchemaVersion < targetVer:
			migrated, migErr := migrate.Run(ctx, migrate.RunArgs{
				MigrationsDir: resolved.artifact.MigrationsDir(),
				ComponentType: comp.Spec.ComponentType,
				FromVersion:   comp.Spec.SchemaVersion,
				ToVersion:     targetVer,
				Settings:      curSettings,
				TargetSchema:  effectiveCompSchema,
				Digest:        resolved.artifact.Digest,
				Validator:     validator,
			})
			if migErr != nil {
				if errors.Is(migErr, migrate.ErrValidationFailed) {
					return v1alpha1.ReasonInvalidSettings, migErr.Error(), 0, nil
				}
				return v1alpha1.ReasonMigrationFailed, migErr.Error(), 0, nil
			}
			encoded, encErr := encodeSettingsJSON(migrated)
			if encErr != nil {
				return "", "", 0, fmt.Errorf("encode migrated component settings: %w", encErr)
			}
			base := comp.DeepCopy()
			if comp.Annotations == nil {
				comp.Annotations = map[string]string{}
			}
			backup := rawSettingsBackup(comp.Spec.Settings)
			comp.Annotations[v1alpha1.AnnotationPreMigrationBackup] = backup
			comp.Annotations[v1alpha1.SettingsBackupAnnotation(comp.Spec.SchemaVersion)] = backup
			comp.Spec.Settings = encoded
			comp.Spec.SchemaVersion = targetVer
			if err := r.Patch(ctx, comp, client.MergeFromWithOptions(base, client.MergeFromWithOptimisticLock{})); err != nil {
				return "", "", 0, err
			}
			return "", "", 0, nil

		default:
			if valErr := validator.Validate(schema.ValidateArgs{
				Digest:        resolved.artifact.Digest,
				ComponentType: compSchemaKey,
				Schema:        effectiveCompSchema,
				Settings:      curSettings,
			}); valErr != nil {
				return v1alpha1.ReasonInvalidSettings, valErr.Error(), 0, nil
			}
			if comp.Spec.SchemaVersion == 0 {
				base := comp.DeepCopy()
				comp.Spec.SchemaVersion = targetVer
				if err := r.Patch(ctx, comp, client.MergeFromWithOptions(base, client.MergeFromWithOptimisticLock{})); err != nil {
					return "", "", 0, err
				}
			}
			return "", "", 0, nil
		}
	}

	if valErr := validator.Validate(schema.ValidateArgs{
		Digest:        resolved.artifact.Digest,
		ComponentType: compSchemaKey,
		Schema:        effectiveCompSchema,
		Settings:      curSettings,
	}); valErr != nil {
		return v1alpha1.ReasonInvalidSettings, valErr.Error(), 0, nil
	}
	return "", "", 0, nil
}

// enqueueComponentsForPlugin returns reconcile requests for every Component
// referencing pluginName via label moonrake.io/plugin.
func enqueueComponentsForPlugin(ctx context.Context, c client.Reader, pluginName string) []ctrl.Request {
	var list v1alpha1.ComponentList
	if err := c.List(ctx, &list, client.MatchingLabels{v1alpha1.LabelPlugin: pluginName}); err != nil {
		ctrl.LoggerFrom(ctx).Error(err, "list components for plugin", "plugin", pluginName)
		return nil
	}
	reqs := make([]ctrl.Request, 0, len(list.Items))
	for i := range list.Items {
		reqs = append(reqs, ctrl.Request{NamespacedName: client.ObjectKeyFromObject(&list.Items[i])})
	}
	return reqs
}

// enqueueInstancesForPlugin returns reconcile requests for every
// Instance referencing pluginName via label moonrake.io/plugin.
func enqueueInstancesForPlugin(ctx context.Context, c client.Reader, pluginName string) []ctrl.Request {
	var list v1alpha1.InstanceList
	if err := c.List(ctx, &list, client.MatchingLabels{v1alpha1.LabelPlugin: pluginName}); err != nil {
		ctrl.LoggerFrom(ctx).Error(err, "list instances for plugin", "plugin", pluginName)
		return nil
	}
	return requests(list.Items)
}
