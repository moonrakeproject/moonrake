package controller

import (
	"context"
	"fmt"
	"strings"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	corev1ac "k8s.io/client-go/applyconfigurations/core/v1"
	metav1ac "k8s.io/client-go/applyconfigurations/meta/v1"
	"k8s.io/client-go/tools/events"
	ctrl "sigs.k8s.io/controller-runtime"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/handler"
	"sigs.k8s.io/controller-runtime/pkg/reconcile"

	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/runtimes/kubernetes/operator/internal/secrets"
	v1alpha1 "github.com/moonrakeproject/moonrake/state/crd/api/v1alpha1"
)

// SecretVaultReconciler watches sealed user secret ConfigMaps written by the
// zero-knowledge control plane, verifies each entry's scope-bound AAD, and
// unseals them into operator-managed native Kubernetes Secrets for secretKeyRef.
type SecretVaultReconciler struct {
	client.Client
	KeyManager *secrets.KeyManager
	Recorder   events.EventRecorder
}

// +kubebuilder:rbac:groups="",resources=configmaps,verbs=get;list;watch;create;update;patch;delete
// +kubebuilder:rbac:groups="",resources=secrets,verbs=get;list;watch;create;update;patch;delete

// Reconcile unseals a sealed secret bucket ConfigMap into its operator-managed
// native Kubernetes Secret or cleans up the target Secret on deletion.
func (r *SecretVaultReconciler) Reconcile(ctx context.Context, req ctrl.Request) (ctrl.Result, error) {
	var cm corev1.ConfigMap
	err := r.Get(ctx, req.NamespacedName, &cm)
	if apierrors.IsNotFound(err) {
		return ctrl.Result{}, r.cleanupTargetSecret(ctx, req.Namespace, req.Name)
	}
	if err != nil {
		return ctrl.Result{}, err
	}
	if cm.Labels[v1alpha1.LabelSecretBucket] != "true" {
		return ctrl.Result{}, nil
	}

	targetName, scope, err := resolveSealedBucketTarget(&cm)
	if err != nil {
		ctrl.LoggerFrom(ctx).Error(err, "invalid sealed secret bucket", "configmap", req.NamespacedName)
		return ctrl.Result{}, nil
	}

	if len(cm.Data) == 0 {
		return ctrl.Result{}, r.deleteManagedSecret(ctx, cm.Namespace, targetName)
	}

	unsealer, err := r.KeyManager.Ensure(ctx)
	if err != nil {
		return ctrl.Result{}, err
	}

	plainData := make(map[string][]byte, len(cm.Data))
	for k, ct := range cm.Data {
		plain, err := unsealer.Unseal(scope.AAD(k), ct)
		if err != nil {
			ctrl.LoggerFrom(ctx).Error(err, "failed to unseal secret key",
				"configmap", req.NamespacedName, "key", k, "aad", scope.AAD(k))
			if r.Recorder != nil {
				r.Recorder.Eventf(&cm, nil, corev1.EventTypeWarning, v1alpha1.ReasonSecretUnsealFailed, "Unseal",
					"Failed to decrypt key %q (invalid ciphertext or mismatched scope AAD)", k)
			}
			continue
		}
		plainData[k] = plain
	}

	if len(plainData) == 0 {
		return ctrl.Result{}, r.deleteManagedSecret(ctx, cm.Namespace, targetName)
	}

	labels := map[string]string{
		v1alpha1.LabelManagedBy:   v1alpha1.ManagedByValue,
		v1alpha1.LabelSecretScope: string(scope.Level),
		v1alpha1.LabelSecretStore: scope.EffectiveStore(),
	}
	if scope.Project != "" {
		labels[v1alpha1.LabelProject] = scope.Project
	}
	if scope.Environment != "" {
		labels[v1alpha1.LabelEnvironment] = scope.Environment
	}
	if scope.Instance != "" {
		labels[v1alpha1.LabelInstance] = scope.Instance
	}

	secApply := corev1ac.Secret(targetName, cm.Namespace).
		WithLabels(labels).
		WithType(corev1.SecretTypeOpaque).
		WithData(plainData)

	// Attach Instance OwnerReference for Instance-scoped secrets and SecretStore
	// OwnerReference for Store-scoped secrets so deleting the owner cleans up
	// its unsealed Secret automatically.
	switch scope.Level {
	case driver.ScopeInstance:
		var inst v1alpha1.Instance
		if err := r.Get(ctx, client.ObjectKey{Namespace: cm.Namespace, Name: scope.Instance}, &inst); err == nil {
			secApply.WithOwnerReferences(metav1ac.OwnerReference().
				WithAPIVersion(v1alpha1.GroupVersion.String()).
				WithKind("Instance").
				WithName(inst.Name).
				WithUID(inst.UID).
				WithController(true).
				WithBlockOwnerDeletion(true))
		}
	case driver.ScopeStore:
		var store v1alpha1.SecretStore
		if err := r.Get(ctx, client.ObjectKey{Name: scope.Store}, &store); err == nil {
			secApply.WithOwnerReferences(metav1ac.OwnerReference().
				WithAPIVersion(v1alpha1.GroupVersion.String()).
				WithKind("SecretStore").
				WithName(store.Name).
				WithUID(store.UID).
				WithController(true).
				WithBlockOwnerDeletion(true))
		}
	}

	if err := r.Apply(ctx, secApply, client.FieldOwner(v1alpha1.FieldManager), client.ForceOwnership); err != nil {
		return ctrl.Result{}, fmt.Errorf("apply unsealed secret %s/%s: %w", cm.Namespace, targetName, err)
	}
	return ctrl.Result{}, nil
}

func (r *SecretVaultReconciler) cleanupTargetSecret(ctx context.Context, ns, configMapName string) error {
	targetName := unsealedSecretNameForConfigMap(configMapName)
	if targetName == "" {
		return nil
	}
	var sec corev1.Secret
	if err := r.Get(ctx, client.ObjectKey{Namespace: ns, Name: targetName}, &sec); err != nil {
		return client.IgnoreNotFound(err)
	}
	// Never delete EnvironmentReconciler's mirrored Project or Shared Store secrets in <project>-<env>.
	if sec.Labels[v1alpha1.LabelEnvironment] != "" &&
		(configMapName == v1alpha1.ProjectSealedSecretsConfigMap ||
			(strings.HasPrefix(configMapName, v1alpha1.StoreSealedSecretsPrefix) && strings.HasSuffix(configMapName, v1alpha1.StoreSealedSecretsSuffix))) {
		return nil
	}
	return r.deleteManagedSecret(ctx, ns, targetName)
}

func (r *SecretVaultReconciler) deleteManagedSecret(ctx context.Context, ns, name string) error {
	var sec corev1.Secret
	if err := r.Get(ctx, client.ObjectKey{Namespace: ns, Name: name}, &sec); err != nil {
		return client.IgnoreNotFound(err)
	}
	if sec.Labels[v1alpha1.LabelManagedBy] != v1alpha1.ManagedByValue {
		return nil
	}
	return client.IgnoreNotFound(r.Delete(ctx, &sec))
}

func unsealedSecretNameForConfigMap(cmName string) string {
	switch {
	case cmName == v1alpha1.ProjectSealedSecretsConfigMap:
		return v1alpha1.ProjectSecretsSecret
	case cmName == v1alpha1.EnvironmentSealedSecretsConfigMap:
		return v1alpha1.EnvironmentSecretsSecret
	case strings.HasPrefix(cmName, v1alpha1.InstanceSealedSecretsPrefix) && strings.HasSuffix(cmName, v1alpha1.InstanceSealedSecretsSuffix):
		inst := strings.TrimSuffix(strings.TrimPrefix(cmName, v1alpha1.InstanceSealedSecretsPrefix), v1alpha1.InstanceSealedSecretsSuffix)
		if inst != "" {
			return v1alpha1.InstanceSecretsSecret(inst)
		}
	case strings.HasPrefix(cmName, v1alpha1.StoreSealedSecretsPrefix) && strings.HasSuffix(cmName, v1alpha1.StoreSealedSecretsSuffix):
		store := strings.TrimSuffix(strings.TrimPrefix(cmName, v1alpha1.StoreSealedSecretsPrefix), v1alpha1.StoreSealedSecretsSuffix)
		if store != "" {
			return v1alpha1.StoreSecretsSecret(store)
		}
	}
	return ""
}

func sealedConfigMapNameForSecret(secretName string) string {
	switch {
	case secretName == v1alpha1.ProjectSecretsSecret:
		return v1alpha1.ProjectSealedSecretsConfigMap
	case secretName == v1alpha1.EnvironmentSecretsSecret:
		return v1alpha1.EnvironmentSealedSecretsConfigMap
	case strings.HasPrefix(secretName, v1alpha1.InstanceSecretsPrefix) && strings.HasSuffix(secretName, v1alpha1.InstanceSecretsSuffix):
		inst := strings.TrimSuffix(strings.TrimPrefix(secretName, v1alpha1.InstanceSecretsPrefix), v1alpha1.InstanceSecretsSuffix)
		if inst != "" {
			return v1alpha1.InstanceSealedSecretsConfigMap(inst)
		}
	case strings.HasPrefix(secretName, v1alpha1.StoreSecretsPrefix) && strings.HasSuffix(secretName, v1alpha1.StoreSecretsSuffix):
		store := strings.TrimSuffix(strings.TrimPrefix(secretName, v1alpha1.StoreSecretsPrefix), v1alpha1.StoreSecretsSuffix)
		if store != "" {
			return v1alpha1.StoreSealedSecretsConfigMap(store)
		}
	}
	return ""
}

func resolveSealedBucketTarget(cm *corev1.ConfigMap) (string, driver.SecretScope, error) {
	targetName := unsealedSecretNameForConfigMap(cm.Name)
	if targetName == "" {
		return "", driver.SecretScope{}, fmt.Errorf("unrecognized sealed bucket configmap name %q", cm.Name)
	}
	level := driver.ScopeLevel(cm.Labels[v1alpha1.LabelSecretScope])
	store := cm.Labels[v1alpha1.LabelSecretStore]
	if store == driver.DefaultSecretStoreName {
		store = ""
	}
	var scope driver.SecretScope
	switch level {
	case driver.ScopeProject:
		proj := cm.Labels[v1alpha1.LabelProject]
		if proj == "" {
			proj = cm.Namespace
		}
		scope = driver.SecretScope{Level: driver.ScopeProject, Store: store, Project: proj}
	case driver.ScopeEnvironment:
		scope = driver.SecretScope{
			Level:       driver.ScopeEnvironment,
			Store:       store,
			Project:     cm.Labels[v1alpha1.LabelProject],
			Environment: cm.Labels[v1alpha1.LabelEnvironment],
		}
	case driver.ScopeInstance:
		scope = driver.SecretScope{
			Level:       driver.ScopeInstance,
			Store:       store,
			Project:     cm.Labels[v1alpha1.LabelProject],
			Environment: cm.Labels[v1alpha1.LabelEnvironment],
			Instance:    cm.Labels[v1alpha1.LabelInstance],
		}
	case driver.ScopeStore:
		scope = driver.StoreSecretScope(cm.Labels[v1alpha1.LabelSecretStore])
	default:
		return "", driver.SecretScope{}, fmt.Errorf("invalid secret scope label %q", level)
	}
	if err := scope.Validate(); err != nil {
		return "", driver.SecretScope{}, err
	}
	return targetName, scope, nil
}

// SetupWithManager registers SecretVaultReconciler to watch sealed ConfigMaps
// and operator-managed unsealed Secrets (for drift healing).
func (r *SecretVaultReconciler) SetupWithManager(mgr ctrl.Manager) error {
	return ctrl.NewControllerManagedBy(mgr).
		For(&corev1.ConfigMap{}).
		Watches(&corev1.Secret{}, handler.EnqueueRequestsFromMapFunc(
			func(_ context.Context, obj client.Object) []reconcile.Request {
				// Ignore mirrored Project and Shared Store secrets inside Environment namespaces;
				// those are managed by EnvironmentReconciler rather than a local sealed ConfigMap.
				if obj.GetLabels()[v1alpha1.LabelEnvironment] != "" &&
					(obj.GetName() == v1alpha1.ProjectSecretsSecret ||
						(strings.HasPrefix(obj.GetName(), v1alpha1.StoreSecretsPrefix) && strings.HasSuffix(obj.GetName(), v1alpha1.StoreSecretsSuffix))) {
					return nil
				}
				cmName := sealedConfigMapNameForSecret(obj.GetName())
				if cmName == "" {
					return nil
				}
				return []reconcile.Request{{NamespacedName: client.ObjectKey{
					Namespace: obj.GetNamespace(),
					Name:      cmName,
				}}}
			})).
		Complete(r)
}
