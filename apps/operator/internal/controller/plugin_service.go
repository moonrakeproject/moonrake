package controller

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"regexp"
	"strconv"
	"strings"
	"time"

	corev1 "k8s.io/api/core/v1"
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

	v1alpha1 "github.com/moonrakeproject/moonrake/apps/operator/api/v1alpha1"
	"github.com/moonrakeproject/moonrake/apps/operator/internal/helm"
	"github.com/moonrakeproject/moonrake/apps/operator/internal/migrate"
	"github.com/moonrakeproject/moonrake/apps/operator/internal/oci"
	"github.com/moonrakeproject/moonrake/apps/operator/internal/outputs"
	"github.com/moonrakeproject/moonrake/apps/operator/internal/schema"
)

const (
	// outputsRetryAfter is how long to wait before re-checking declared outputs
	// whose backing Secret or Service has not been created by the workload yet.
	outputsRetryAfter = 2 * time.Second
	// migrationRetryAfter is how long to wait before retrying a MigrateSettings
	// RPC when the upgraded plugin backend pod is still starting.
	migrationRetryAfter = 2 * time.Second
)

// varRefPattern matches ${{ <targetService>.<OUTPUT> }} references in settings
// and environment variable values.
var varRefPattern = regexp.MustCompile(`\$\{\{\s*([a-z](?:[-a-z0-9]*[a-z0-9])?)\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}`)

// exactVarRefPattern matches a string consisting solely of a single
// ${{ <targetService>.<OUTPUT> }} expression.
var exactVarRefPattern = regexp.MustCompile(`^\s*\$\{\{\s*([a-z](?:[-a-z0-9]*[a-z0-9])?)\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}\s*$`)

// resolvedPlugin bundles the validated Plugin CR, cached OCI artifact, and
// service type manifest for a plugin-backed Service.
type resolvedPlugin struct {
	plugin      *v1alpha1.Plugin
	artifact    *oci.CachedArtifact
	serviceType *oci.ServiceTypeManifest
}

// resolvePluginForService verifies that svc's Plugin exists, allows project,
// is Ready, has a cached OCI artifact, and declares svc.Spec.ServiceType.
// When a non-transient precondition fails, it returns a condition reason and
// message with err == nil.
func resolvePluginForService(
	ctx context.Context,
	c client.Reader,
	apiReader client.Reader,
	puller PluginPuller,
	operatorNamespace string,
	project string,
	svc *v1alpha1.Service,
) (res *resolvedPlugin, reason, message string, transient bool, err error) {
	var plugin v1alpha1.Plugin
	if err := c.Get(ctx, client.ObjectKey{Name: svc.Spec.Plugin}, &plugin); err != nil {
		if apierrors.IsNotFound(err) {
			return nil, v1alpha1.ReasonPluginNotFound,
				fmt.Sprintf("plugin %q does not exist", svc.Spec.Plugin), false, nil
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

	artifact, err := puller.Fetch(ctx, plugin.Spec.Ref, pullSecretBytes)
	if err != nil {
		return nil, v1alpha1.ReasonFetchFailed, fmt.Sprintf("fetch plugin %q: %v", plugin.Name, err), true, nil
	}

	stManifest := findServiceTypeManifest(artifact.Manifest, svc.Spec.ServiceType)
	if stManifest == nil {
		return nil, v1alpha1.ReasonPluginNotFound,
			fmt.Sprintf("plugin %q does not declare service type %q", plugin.Name, svc.Spec.ServiceType), false, nil
	}

	return &resolvedPlugin{
		plugin:      &plugin,
		artifact:    artifact,
		serviceType: stManifest,
	}, "", "", false, nil
}

func findServiceTypeManifest(m *oci.Manifest, id string) *oci.ServiceTypeManifest {
	if m == nil {
		return nil
	}
	for i := range m.ServiceTypes {
		if m.ServiceTypes[i].ID == id {
			return &m.ServiceTypes[i]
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
	out := make(map[string]any, len(base)+len(override))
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

func rawSettingsBackup(j *apiextensionsv1.JSON) string {
	if j == nil || len(bytes.TrimSpace(j.Raw)) == 0 {
		return "{}"
	}
	return string(bytes.TrimSpace(j.Raw))
}

// reconcilePlugin handles reconciliation for a plugin-backed ServiceInstance.
func (r *ServiceInstanceReconciler) reconcilePlugin(
	ctx context.Context,
	si *v1alpha1.ServiceInstance,
	svc *v1alpha1.Service,
	env *v1alpha1.Environment,
	st *instanceStatus,
) (ctrl.Result, error) {
	project := svc.Namespace

	// Ensure finalizer so Helm releases are uninstalled cleanly on deletion.
	if err := r.ensureHelmFinalizer(ctx, si); err != nil {
		return ctrl.Result{}, err
	}

	// 1. Verify Plugin exists, is in scope, is Ready, and fetch its artifact.
	resolved, reason, msg, transient, err := resolvePluginForService(
		ctx, r.Client, r.APIReader, r.Puller, r.OperatorNamespace, project, svc,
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

	chartPath := resolved.artifact.ServiceChartPath(svc.Spec.ServiceType)
	if chartPath == "" {
		st.fail(v1alpha1.ReasonPluginNotFound,
			fmt.Sprintf("plugin %q artifact is missing Helm chart for service type %q", svc.Spec.Plugin, svc.Spec.ServiceType))
		return ctrl.Result{}, nil
	}

	// 2. Ensure parent Service has migrated to the plugin's target schema version
	// before merging and deploying. Never touch a running Helm release while a
	// migration or settings validation is failing.
	targetVer := resolved.serviceType.SchemaVersion
	if targetVer > 0 && svc.Spec.SchemaVersion > 0 && svc.Spec.SchemaVersion < targetVer {
		if cond := meta.FindStatusCondition(svc.Status.Conditions, v1alpha1.ConditionReady); cond != nil &&
			cond.Status == metav1.ConditionFalse &&
			(cond.Reason == v1alpha1.ReasonMigrationFailed || cond.Reason == v1alpha1.ReasonInvalidSettings) {
			st.fail(cond.Reason, cond.Message)
			return ctrl.Result{}, nil
		}
		st.wait(v1alpha1.ReasonDeploying, fmt.Sprintf("waiting for service %q settings migration to v%d", svc.Name, targetVer))
		return ctrl.Result{}, nil
	}
	if targetVer > 0 && svc.Spec.SchemaVersion > targetVer {
		st.fail(v1alpha1.ReasonMigrationFailed,
			fmt.Sprintf("service %q schemaVersion v%d exceeds plugin target v%d", svc.Name, svc.Spec.SchemaVersion, targetVer))
		return ctrl.Result{}, nil
	}

	validator := r.Validator
	if validator == nil {
		validator = schema.NewValidator()
	}

	svcSettings, err := decodeSettingsJSON(svc.Spec.Settings)
	if err != nil {
		st.fail(v1alpha1.ReasonInvalidSettings, fmt.Sprintf("service settings: %v", err))
		return ctrl.Result{}, nil
	}

	// 3. Migrate per-environment ServiceInstance.spec.settings overrides when needed.
	siSettings, err := decodeSettingsJSON(si.Spec.Settings)
	if err != nil {
		st.fail(v1alpha1.ReasonInvalidSettings, fmt.Sprintf("instance settings: %v", err))
		return ctrl.Result{}, nil
	}
	if targetVer > 0 {
		if si.Spec.SchemaVersion > targetVer {
			st.fail(v1alpha1.ReasonMigrationFailed,
				fmt.Sprintf("instance schemaVersion v%d exceeds plugin target v%d", si.Spec.SchemaVersion, targetVer))
			return ctrl.Result{}, nil
		}
		if si.Spec.SchemaVersion > 0 && si.Spec.SchemaVersion < targetVer {
			if si.Spec.Settings != nil && len(bytes.TrimSpace(si.Spec.Settings.Raw)) > 0 {
				token, tokErr := readPluginBackendToken(ctx, r.APIReader, r.Client, resolved.plugin)
				if tokErr != nil {
					return ctrl.Result{}, tokErr
				}
				migratedOverride, migErr := migrate.Run(ctx, migrate.RunArgs{
					Endpoint:    resolved.plugin.Status.BackendEndpoint,
					Token:       token,
					ServiceType: svc.Spec.ServiceType,
					FromVersion: si.Spec.SchemaVersion,
					ToVersion:   targetVer,
					Settings:    siSettings,
					HTTPClient:  r.MigrateHTTPClient,
				})
				if migErr != nil {
					if errors.Is(migErr, migrate.ErrBackendUnavailable) {
						st.wait(v1alpha1.ReasonMigrationFailed, migErr.Error())
						return ctrl.Result{RequeueAfter: migrationRetryAfter}, nil
					}
					st.fail(v1alpha1.ReasonMigrationFailed, migErr.Error())
					return ctrl.Result{}, nil
				}
				candidateMerged := deepMergeMaps(svcSettings, migratedOverride)
				if valErr := validator.Validate(schema.ValidateArgs{
					Digest:      resolved.artifact.Digest,
					ServiceType: svc.Spec.ServiceType,
					Schema:      resolved.serviceType.SettingsSchema,
					Settings:    candidateMerged,
				}); valErr != nil {
					st.fail(v1alpha1.ReasonInvalidSettings, valErr.Error())
					return ctrl.Result{}, nil
				}
				encoded, encErr := encodeSettingsJSON(migratedOverride)
				if encErr != nil {
					return ctrl.Result{}, fmt.Errorf("encode migrated instance settings: %w", encErr)
				}
				base := si.DeepCopy()
				if si.Annotations == nil {
					si.Annotations = map[string]string{}
				}
				si.Annotations[v1alpha1.AnnotationPreMigrationBackup] = rawSettingsBackup(si.Spec.Settings)
				si.Spec.Settings = encoded
				si.Spec.SchemaVersion = targetVer
				if err := r.Patch(ctx, si, client.MergeFromWithOptions(base, client.MergeFromWithOptimisticLock{})); err != nil {
					return ctrl.Result{}, err
				}
				st.ObservedGeneration = si.Generation
				st.generation = si.Generation
				siSettings = migratedOverride
			} else {
				base := si.DeepCopy()
				si.Spec.SchemaVersion = targetVer
				if err := r.Patch(ctx, si, client.MergeFromWithOptions(base, client.MergeFromWithOptimisticLock{})); err != nil {
					return ctrl.Result{}, err
				}
				st.ObservedGeneration = si.Generation
				st.generation = si.Generation
			}
		}
	}

	// 4. Deep-merge Service + ServiceInstance settings and validate against JSON Schema 2020-12.
	mergedSettings := deepMergeMaps(svcSettings, siSettings)
	if err := validator.Validate(schema.ValidateArgs{
		Digest:      resolved.artifact.Digest,
		ServiceType: svc.Spec.ServiceType,
		Schema:      resolved.serviceType.SettingsSchema,
		Settings:    mergedSettings,
	}); err != nil {
		st.fail(v1alpha1.ReasonInvalidSettings, err.Error())
		return ctrl.Result{}, nil
	}

	// Stamp initial schemaVersion on instance overrides once validated so future
	// upgrades know which version they were written against.
	if targetVer > 0 && si.Spec.SchemaVersion == 0 && si.Spec.Settings != nil && len(bytes.TrimSpace(si.Spec.Settings.Raw)) > 0 {
		base := si.DeepCopy()
		si.Spec.SchemaVersion = targetVer
		if err := r.Patch(ctx, si, client.MergeFromWithOptions(base, client.MergeFromWithOptimisticLock{})); err != nil {
			return ctrl.Result{}, err
		}
		st.ObservedGeneration = si.Generation
		st.generation = si.Generation
	}

	// 5. Resolve ${{ <targetService>.<OUTPUT> }} in merged settings (in memory
	// only — never written back to CRD specs) and in merged env vars.
	resolvedSettings, waiting, err := r.resolveSettingsRefs(ctx, si.Namespace, mergedSettings)
	if err != nil {
		return ctrl.Result{}, err
	}
	if waiting != "" {
		st.wait(v1alpha1.ReasonDependencyNotReady, waiting)
		return ctrl.Result{}, nil
	}

	helmEnv, waiting, err := r.helmEnv(ctx, si, svc)
	if err != nil {
		return ctrl.Result{}, err
	}
	if waiting != "" {
		st.wait(v1alpha1.ReasonDependencyNotReady, waiting)
		return ctrl.Result{}, nil
	}

	// 6. Build standard moonrake.* + settings Helm values and deploy.
	if r.Helm == nil {
		return ctrl.Result{}, fmt.Errorf("helm runner is not configured")
	}

	labels := pluginServiceLabels(project, env.Name, si.Name, svc.Spec.Plugin, si.Namespace)
	values := r.buildPluginHelmValues(project, env.Name, si, svc, helmEnv, labels, resolvedSettings)
	inputHash, err := computeHelmInputHash(resolved.artifact.Digest, chartPath, values, labels)
	if err != nil {
		return ctrl.Result{}, fmt.Errorf("hash helm release inputs: %w", err)
	}

	if st.HelmRelease == nil || st.HelmRelease.InputHash != inputHash {
		info, deployErr := r.Helm.InstallOrUpgrade(ctx, helm.ReleaseArgs{
			Namespace:   si.Namespace,
			ReleaseName: si.Name,
			ChartPath:   chartPath,
			Values:      values,
			Labels:      labels,
		})
		if deployErr != nil {
			st.fail(v1alpha1.ReasonRolloutFailed, deployErr.Error())
			return ctrl.Result{RequeueAfter: retryAfter}, nil
		}
		prevRev := 0
		if st.HelmRelease != nil {
			prevRev = st.HelmRelease.Revision
		}
		st.HelmRelease = &v1alpha1.HelmReleaseStatus{
			ReleaseName:  info.Name,
			Revision:     info.Version,
			ChartVersion: info.ChartVersion,
			InputHash:    inputHash,
		}
		if info.Version != prevRev || st.LastDeployedAt == nil {
			now := metav1.Now()
			st.LastDeployedAt = &now
		}
	}

	// 7. Extract declared outputs and sync <instance>-outputs Secret.
	reader := r.APIReader
	if reader == nil {
		reader = r.Client
	}
	extracted, err := outputs.Extract(ctx, outputs.ExtractArgs{
		Reader:       reader,
		Namespace:    si.Namespace,
		InstanceName: si.Name,
		Declared:     resolved.serviceType.Outputs,
	})
	if err != nil {
		st.fail(v1alpha1.ReasonRolloutFailed, fmt.Sprintf("extract outputs: %v", err))
		return ctrl.Result{}, nil
	}

	if err := r.syncOutputsSecret(ctx, si, labels, extracted.SecretData); err != nil {
		return ctrl.Result{}, fmt.Errorf("sync outputs secret: %w", err)
	}

	if len(extracted.StatusOutputs) > 0 {
		st.ServiceOutputs = extracted.StatusOutputs
	} else {
		st.ServiceOutputs = nil
	}
	if len(si.Spec.Domains) > 0 {
		st.URL = "http://" + si.Spec.Domains[0]
	} else {
		st.URL = ""
	}

	// 8. Report readiness.
	st.source(true, v1alpha1.ReasonResolved, fmt.Sprintf("plugin %s/%s (%s)", svc.Spec.Plugin, svc.Spec.ServiceType, resolved.plugin.Status.Version))
	if len(extracted.Missing) > 0 {
		st.available(false, v1alpha1.ReasonDeploying, fmt.Sprintf("waiting for outputs: %s", strings.Join(extracted.Missing, ", ")))
		return ctrl.Result{RequeueAfter: outputsRetryAfter}, nil
	}
	st.available(true, v1alpha1.ReasonAvailable, fmt.Sprintf("helm release %s revision %d deployed", st.HelmRelease.ReleaseName, st.HelmRelease.Revision))
	return ctrl.Result{}, nil
}

func (r *ServiceInstanceReconciler) ensureHelmFinalizer(ctx context.Context, si *v1alpha1.ServiceInstance) error {
	base := si.DeepCopy()
	controllerutil.AddFinalizer(si, v1alpha1.FinalizerHelmRelease)
	if equality.Semantic.DeepEqual(base.ObjectMeta, si.ObjectMeta) {
		return nil
	}
	return r.Patch(ctx, si, client.MergeFromWithOptions(base, client.MergeFromWithOptimisticLock{}))
}

func (r *ServiceInstanceReconciler) finalize(ctx context.Context, si *v1alpha1.ServiceInstance) error {
	if !controllerutil.ContainsFinalizer(si, v1alpha1.FinalizerHelmRelease) {
		return nil
	}
	if r.Helm != nil {
		if err := r.Helm.Uninstall(ctx, si.Namespace, si.Name); err != nil {
			return fmt.Errorf("uninstall helm release %s/%s: %w", si.Namespace, si.Name, err)
		}
	}
	// Clean up owned outputs Secret explicitly (envtest has no GC controller).
	var sec corev1.Secret
	secKey := client.ObjectKey{Namespace: si.Namespace, Name: outputs.SecretName(si.Name)}
	if err := r.Get(ctx, secKey, &sec); err == nil && metav1.IsControlledBy(&sec, si) {
		if err := r.Delete(ctx, &sec); client.IgnoreNotFound(err) != nil {
			return fmt.Errorf("delete outputs secret %s: %w", secKey, err)
		}
	}

	base := si.DeepCopy()
	controllerutil.RemoveFinalizer(si, v1alpha1.FinalizerHelmRelease)
	return r.Patch(ctx, si, client.MergeFromWithOptions(base, client.MergeFromWithOptimisticLock{}))
}

func (r *ServiceInstanceReconciler) syncOutputsSecret(
	ctx context.Context,
	si *v1alpha1.ServiceInstance,
	labels map[string]string,
	secretData map[string][]byte,
) error {
	secretName := outputs.SecretName(si.Name)
	if len(secretData) == 0 {
		var existing corev1.Secret
		err := r.Get(ctx, client.ObjectKey{Namespace: si.Namespace, Name: secretName}, &existing)
		if err != nil {
			return client.IgnoreNotFound(err)
		}
		if metav1.IsControlledBy(&existing, si) {
			return client.IgnoreNotFound(r.Delete(ctx, &existing))
		}
		return nil
	}

	owner := metav1ac.OwnerReference().
		WithAPIVersion(v1alpha1.GroupVersion.String()).
		WithKind("ServiceInstance").
		WithName(si.Name).
		WithUID(si.UID).
		WithController(true).
		WithBlockOwnerDeletion(true)

	secApply := corev1ac.Secret(secretName, si.Namespace).
		WithLabels(labels).
		WithOwnerReferences(owner).
		WithType(corev1.SecretTypeOpaque).
		WithData(secretData)
	return r.apply(ctx, secApply)
}

func pluginServiceLabels(project, environment, service, plugin, namespace string) map[string]string {
	return map[string]string{
		v1alpha1.LabelManagedBy:      v1alpha1.ManagedByValue,
		v1alpha1.LabelProject:        project,
		v1alpha1.LabelEnvironment:    environment,
		v1alpha1.LabelService:        service,
		v1alpha1.LabelPlugin:         plugin,
		"app.kubernetes.io/name":     service,
		"app.kubernetes.io/instance": namespace,
	}
}

func (r *ServiceInstanceReconciler) buildPluginHelmValues(
	project, environment string,
	si *v1alpha1.ServiceInstance,
	svc *v1alpha1.Service,
	helmEnv []map[string]any,
	labels map[string]string,
	resolvedSettings map[string]any,
) map[string]any {
	gatewayVal := map[string]any{}
	if r.Gateway.Name != "" {
		gatewayVal["namespace"] = r.Gateway.Namespace
		gatewayVal["name"] = r.Gateway.Name
		if r.Gateway.Listener != "" {
			gatewayVal["listener"] = r.Gateway.Listener
		}
	}

	domains := make([]string, len(si.Spec.Domains))
	copy(domains, si.Spec.Domains)

	moonrake := map[string]any{
		"project":     project,
		"environment": environment,
		"namespace":   si.Namespace,
		"service":     si.Name,
		"serviceType": svc.Spec.ServiceType,
		"domains":     domains,
		"gateway":     gatewayVal,
		"env":         helmEnv,
		"labels":      maps.Clone(labels),
	}

	values := map[string]any{
		"moonrake": moonrake,
		"settings": resolvedSettings,
	}
	for k, v := range resolvedSettings {
		if k == "moonrake" || k == "settings" {
			continue
		}
		values[k] = v
	}
	return values
}

func computeHelmInputHash(digest, chartPath string, values map[string]any, labels map[string]string) (string, error) {
	payload := struct {
		Digest    string            `json:"digest"`
		ChartPath string            `json:"chartPath"`
		Values    map[string]any    `json:"values"`
		Labels    map[string]string `json:"labels"`
	}{
		Digest:    digest,
		ChartPath: chartPath,
		Values:    values,
		Labels:    labels,
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])[:16], nil
}

// resolvedOutput describes a single output looked up from a sibling
// ServiceInstance in the same Environment namespace.
type resolvedOutput struct {
	found      bool
	sensitive  bool
	value      string
	secretName string
	secretKey  string
}

// lookupServiceOutput resolves outputName from targetService in namespace,
// checking status.serviceOutputs (and <targetService>-outputs Secret for
// sensitive outputs) first, then falling back to legacy status.outputs.
func (r *ServiceInstanceReconciler) lookupServiceOutput(
	ctx context.Context,
	namespace, targetService, outputName string,
) (resolvedOutput, error) {
	var other v1alpha1.ServiceInstance
	if err := r.Get(ctx, client.ObjectKey{Namespace: namespace, Name: targetService}, &other); err != nil {
		if apierrors.IsNotFound(err) {
			return resolvedOutput{}, nil
		}
		return resolvedOutput{}, err
	}

	// 1. Plugin-backed serviceOutputs map.
	if entry, ok := other.Status.ServiceOutputs[outputName]; ok {
		if entry.Sensitive {
			secName := outputs.SecretName(targetService)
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
		switch v1alpha1.ServiceOutput(outputName) {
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
// ${{ <targetService>.<OUTPUT> }} tokens in memory.
func (r *ServiceInstanceReconciler) resolveSettingsRefs(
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

func (r *ServiceInstanceReconciler) resolveValueRefs(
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

func (r *ServiceInstanceReconciler) resolveStringRefs(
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
		targetSvc := s[m[2]:m[3]]
		outputName := s[m[4]:m[5]]
		out, err := r.lookupServiceOutput(ctx, namespace, targetSvc, outputName)
		if err != nil {
			return "", "", err
		}
		if !out.found {
			return "", fmt.Sprintf("waiting for output %s of service %q", outputName, targetSvc), nil
		}
		b.WriteString(out.value)
		last = m[1]
	}
	b.WriteString(s[last:])
	return b.String(), "", nil
}

// helmEnv resolves merged env vars into Kubernetes container-env-shaped maps
// for Helm values, using secretKeyRef for sensitive service outputs so secrets
// are never passed in plaintext env lists.
func (r *ServiceInstanceReconciler) helmEnv(
	ctx context.Context,
	si *v1alpha1.ServiceInstance,
	svc *v1alpha1.Service,
) (vars []map[string]any, waiting string, err error) {
	merged := mergeEnv(svc.Spec.Env, si.Spec.Env)
	vars = make([]map[string]any, 0, len(merged))
	for _, v := range merged {
		switch {
		case v.Value != nil:
			if m := exactVarRefPattern.FindStringSubmatch(*v.Value); m != nil {
				out, err := r.lookupServiceOutput(ctx, si.Namespace, m[1], m[2])
				if err != nil {
					return nil, "", err
				}
				if !out.found {
					return nil, fmt.Sprintf("waiting for output %s of service %q for %s", m[2], m[1], v.Name), nil
				}
				if out.sensitive {
					vars = append(vars, map[string]any{
						"name": v.Name,
						"valueFrom": map[string]any{
							"secretKeyRef": map[string]any{
								"name": out.secretName,
								"key":  out.secretKey,
							},
						},
					})
					continue
				}
				vars = append(vars, map[string]any{"name": v.Name, "value": out.value})
				continue
			}
			resolved, waitMsg, err := r.resolveStringRefs(ctx, si.Namespace, *v.Value)
			if err != nil {
				return nil, "", err
			}
			if waitMsg != "" {
				return nil, fmt.Sprintf("%s for %s", waitMsg, v.Name), nil
			}
			vars = append(vars, map[string]any{"name": v.Name, "value": resolved})

		case v.ValueFrom != nil && v.ValueFrom.SecretRef != nil:
			vars = append(vars, map[string]any{
				"name": v.Name,
				"valueFrom": map[string]any{
					"secretKeyRef": map[string]any{
						"name": v.ValueFrom.SecretRef.Name,
						"key":  v.ValueFrom.SecretRef.Key,
					},
				},
			})

		case v.ValueFrom != nil && v.ValueFrom.ServiceRef != nil:
			ref := v.ValueFrom.ServiceRef
			out, err := r.lookupServiceOutput(ctx, si.Namespace, ref.Name, string(ref.Output))
			if err != nil {
				return nil, "", err
			}
			if !out.found {
				return nil, fmt.Sprintf("waiting for output %s of service %q for %s", ref.Output, ref.Name, v.Name), nil
			}
			if out.sensitive {
				vars = append(vars, map[string]any{
					"name": v.Name,
					"valueFrom": map[string]any{
						"secretKeyRef": map[string]any{
							"name": out.secretName,
							"key":  out.secretKey,
						},
					},
				})
				continue
			}
			vars = append(vars, map[string]any{"name": v.Name, "value": out.value})
		}
	}
	return vars, "", nil
}

// reconcilePluginService validates and migrates a plugin-backed Service's
// settings. It returns (reason, message, requeueAfter, err); when reason is
// non-empty, callers set Ready=False with that reason.
func (r *ServiceReconciler) reconcilePluginService(
	ctx context.Context,
	svc *v1alpha1.Service,
) (reason, message string, requeueAfter time.Duration, err error) {
	resolved, reason, msg, transient, err := resolvePluginForService(
		ctx, r.Client, r.APIReader, r.Puller, r.OperatorNamespace, svc.Namespace, svc,
	)
	if err != nil || reason != "" {
		if transient {
			return reason, msg, migrationRetryAfter, err
		}
		return reason, msg, 0, err
	}

	validator := r.Validator
	if validator == nil {
		validator = schema.NewValidator()
	}

	curSettings, err := decodeSettingsJSON(svc.Spec.Settings)
	if err != nil {
		return v1alpha1.ReasonInvalidSettings, err.Error(), 0, nil
	}

	targetVer := resolved.serviceType.SchemaVersion
	if targetVer > 0 {
		switch {
		case svc.Spec.SchemaVersion > targetVer:
			return v1alpha1.ReasonMigrationFailed,
				fmt.Sprintf("service schemaVersion v%d exceeds plugin target v%d", svc.Spec.SchemaVersion, targetVer), 0, nil

		case svc.Spec.SchemaVersion > 0 && svc.Spec.SchemaVersion < targetVer:
			token, tokErr := readPluginBackendToken(ctx, r.APIReader, r.Client, resolved.plugin)
			if tokErr != nil {
				return "", "", 0, tokErr
			}
			migrated, migErr := migrate.Run(ctx, migrate.RunArgs{
				Endpoint:     resolved.plugin.Status.BackendEndpoint,
				Token:        token,
				ServiceType:  svc.Spec.ServiceType,
				FromVersion:  svc.Spec.SchemaVersion,
				ToVersion:    targetVer,
				Settings:     curSettings,
				TargetSchema: resolved.serviceType.SettingsSchema,
				Digest:       resolved.artifact.Digest,
				Validator:    validator,
				HTTPClient:   r.MigrateHTTPClient,
			})
			if migErr != nil {
				if errors.Is(migErr, migrate.ErrBackendUnavailable) {
					return v1alpha1.ReasonMigrationFailed, migErr.Error(), migrationRetryAfter, nil
				}
				if errors.Is(migErr, migrate.ErrValidationFailed) {
					return v1alpha1.ReasonInvalidSettings, migErr.Error(), 0, nil
				}
				return v1alpha1.ReasonMigrationFailed, migErr.Error(), 0, nil
			}
			encoded, encErr := encodeSettingsJSON(migrated)
			if encErr != nil {
				return "", "", 0, fmt.Errorf("encode migrated service settings: %w", encErr)
			}
			base := svc.DeepCopy()
			if svc.Annotations == nil {
				svc.Annotations = map[string]string{}
			}
			svc.Annotations[v1alpha1.AnnotationPreMigrationBackup] = rawSettingsBackup(svc.Spec.Settings)
			svc.Spec.Settings = encoded
			svc.Spec.SchemaVersion = targetVer
			if err := r.Patch(ctx, svc, client.MergeFromWithOptions(base, client.MergeFromWithOptimisticLock{})); err != nil {
				return "", "", 0, err
			}
			return "", "", 0, nil

		default:
			if valErr := validator.Validate(schema.ValidateArgs{
				Digest:      resolved.artifact.Digest,
				ServiceType: svc.Spec.ServiceType,
				Schema:      resolved.serviceType.SettingsSchema,
				Settings:    curSettings,
			}); valErr != nil {
				return v1alpha1.ReasonInvalidSettings, valErr.Error(), 0, nil
			}
			if svc.Spec.SchemaVersion == 0 {
				base := svc.DeepCopy()
				svc.Spec.SchemaVersion = targetVer
				if err := r.Patch(ctx, svc, client.MergeFromWithOptions(base, client.MergeFromWithOptimisticLock{})); err != nil {
					return "", "", 0, err
				}
			}
			return "", "", 0, nil
		}
	}

	if valErr := validator.Validate(schema.ValidateArgs{
		Digest:      resolved.artifact.Digest,
		ServiceType: svc.Spec.ServiceType,
		Schema:      resolved.serviceType.SettingsSchema,
		Settings:    curSettings,
	}); valErr != nil {
		return v1alpha1.ReasonInvalidSettings, valErr.Error(), 0, nil
	}
	return "", "", 0, nil
}

func readPluginBackendToken(ctx context.Context, apiReader, fallback client.Reader, plugin *v1alpha1.Plugin) (string, error) {
	reader := apiReader
	if reader == nil {
		reader = fallback
	}
	ns := v1alpha1.PluginNamespacePrefix + plugin.Name
	var sec corev1.Secret
	if err := reader.Get(ctx, client.ObjectKey{Namespace: ns, Name: PluginTokenSecretName}, &sec); err != nil {
		if apierrors.IsNotFound(err) {
			return "", nil
		}
		return "", fmt.Errorf("read plugin token secret %s/%s: %w", ns, PluginTokenSecretName, err)
	}
	return string(sec.Data[PluginTokenSecretKey]), nil
}

// enqueueServicesForPlugin returns reconcile requests for every Service
// referencing pluginName via label moonrake.io/plugin.
func enqueueServicesForPlugin(ctx context.Context, c client.Reader, pluginName string) []ctrl.Request {
	var list v1alpha1.ServiceList
	if err := c.List(ctx, &list, client.MatchingLabels{v1alpha1.LabelPlugin: pluginName}); err != nil {
		ctrl.LoggerFrom(ctx).Error(err, "list services for plugin", "plugin", pluginName)
		return nil
	}
	reqs := make([]ctrl.Request, 0, len(list.Items))
	for i := range list.Items {
		reqs = append(reqs, ctrl.Request{NamespacedName: client.ObjectKeyFromObject(&list.Items[i])})
	}
	return reqs
}

// enqueueInstancesForPlugin returns reconcile requests for every
// ServiceInstance referencing pluginName via label moonrake.io/plugin.
func enqueueInstancesForPlugin(ctx context.Context, c client.Reader, pluginName string) []ctrl.Request {
	var list v1alpha1.ServiceInstanceList
	if err := c.List(ctx, &list, client.MatchingLabels{v1alpha1.LabelPlugin: pluginName}); err != nil {
		ctrl.LoggerFrom(ctx).Error(err, "list instances for plugin", "plugin", pluginName)
		return nil
	}
	return requests(list.Items)
}
