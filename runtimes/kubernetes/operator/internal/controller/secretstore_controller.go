package controller

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"time"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	ctrl "sigs.k8s.io/controller-runtime"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/handler"
	"sigs.k8s.io/controller-runtime/pkg/reconcile"

	"github.com/moonrakeproject/moonrake/packages/core/spec"
	"github.com/moonrakeproject/moonrake/runtimes/kubernetes/operator/internal/secrets"
	v1alpha1 "github.com/moonrakeproject/moonrake/state/crd/api/v1alpha1"
)

// SecretStoreReconciler evaluates each cluster-scoped SecretStore's access
// policy against Projects and publishes non-secret key metadata and health
// status on SecretStore.status.
type SecretStoreReconciler struct {
	client.Client
	APIReader         client.Reader
	OperatorNamespace string
}

// +kubebuilder:rbac:groups=moonrake.io,resources=secretstores,verbs=get;list;watch;update;patch
// +kubebuilder:rbac:groups=moonrake.io,resources=secretstores/status,verbs=get;update;patch

// Reconcile updates SecretStore.status with matched Projects, key metadata,
// and provider availability.
func (r *SecretStoreReconciler) Reconcile(ctx context.Context, req ctrl.Request) (ctrl.Result, error) {
	var store v1alpha1.SecretStore
	if err := r.Get(ctx, req.NamespacedName, &store); err != nil {
		return ctrl.Result{}, client.IgnoreNotFound(err)
	}
	if !store.DeletionTimestamp.IsZero() {
		return ctrl.Result{}, nil
	}

	status := store.Status.DeepCopy()
	status.ObservedGeneration = store.Generation
	err := r.reconcile(ctx, &store, status)
	return ctrl.Result{}, errors.Join(err, applyStatus(ctx, r, &store, status))
}

func (r *SecretStoreReconciler) reconcile(ctx context.Context, store *v1alpha1.SecretStore, status *v1alpha1.SecretStoreStatus) error {
	var projects v1alpha1.ProjectList
	if err := r.List(ctx, &projects); err != nil {
		return fmt.Errorf("list projects: %w", err)
	}

	access := toSpecSecretStoreAccess(store.Spec.Access)
	matched := make([]string, 0)
	for i := range projects.Items {
		p := &projects.Items[i]
		if !p.DeletionTimestamp.IsZero() {
			continue
		}
		if access.MatchesProject(p.Name, p.Labels) {
			matched = append(matched, p.Name)
		}
	}
	sort.Strings(matched)
	status.MatchedProjects = matched

	if store.Spec.Provider != secrets.ProviderKubernetes {
		status.Phase = v1alpha1.SecretStorePhaseDegraded
		status.Keys = nil
		status.KeyCount = 0
		setReady(&status.Conditions, store.Generation, metav1.ConditionFalse, v1alpha1.ReasonProviderUnavailable,
			fmt.Sprintf("secret store provider %q is not installed on this runtime", store.Spec.Provider))
		return nil
	}

	keys, err := r.listStoreSealedKeys(ctx, store.Name)
	if err != nil {
		return err
	}
	status.Keys = keys
	status.KeyCount = int32(len(keys))
	status.Phase = v1alpha1.SecretStorePhaseReady
	setReady(&status.Conditions, store.Generation, metav1.ConditionTrue, v1alpha1.ReasonReconciled, "")
	return nil
}

func (r *SecretStoreReconciler) listStoreSealedKeys(ctx context.Context, storeName string) ([]v1alpha1.SecretKeyMeta, error) {
	if r.OperatorNamespace == "" {
		return nil, nil
	}
	reader := r.APIReader
	if reader == nil {
		reader = r.Client
	}
	var cm corev1.ConfigMap
	err := reader.Get(ctx, client.ObjectKey{
		Namespace: r.OperatorNamespace,
		Name:      v1alpha1.StoreSealedSecretsConfigMap(storeName),
	}, &cm)
	if apierrors.IsNotFound(err) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("get sealed store configmap: %w", err)
	}

	metaMap := parseSecretKeyMetaAnnotation(cm.Annotations)
	out := make([]v1alpha1.SecretKeyMeta, 0, len(cm.Data))
	for k := range cm.Data {
		ts := metaMap[k]
		if ts.IsZero() {
			ts = cm.CreationTimestamp.Time
		}
		out = append(out, v1alpha1.SecretKeyMeta{
			Key:       k,
			UpdatedAt: metav1.NewTime(ts),
		})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Key < out[j].Key })
	return out, nil
}

func parseSecretKeyMetaAnnotation(annotations map[string]string) map[string]time.Time {
	out := map[string]time.Time{}
	raw := annotations[v1alpha1.AnnotationSecretKeyMeta]
	if raw == "" {
		return out
	}
	var encoded map[string]string
	if err := json.Unmarshal([]byte(raw), &encoded); err != nil {
		return out
	}
	for k, ts := range encoded {
		if t, err := time.Parse(time.RFC3339, ts); err == nil {
			out[k] = t
		}
	}
	return out
}

func toSpecSecretStoreAccess(a v1alpha1.SecretStoreAccess) spec.SecretStoreAccess {
	return spec.SecretStoreAccess{
		AllProjects:         a.AllProjects,
		Projects:            a.Projects,
		ProjectSelector:     a.ProjectSelector,
		EnvironmentSelector: a.EnvironmentSelector,
	}
}

func (r *SecretStoreReconciler) enqueueAllStores(ctx context.Context, _ client.Object) []reconcile.Request {
	var list v1alpha1.SecretStoreList
	if err := r.List(ctx, &list); err != nil {
		ctrl.LoggerFrom(ctx).Error(err, "list secret stores")
		return nil
	}
	reqs := make([]reconcile.Request, 0, len(list.Items))
	for i := range list.Items {
		reqs = append(reqs, reconcile.Request{NamespacedName: client.ObjectKey{Name: list.Items[i].Name}})
	}
	return reqs
}

// SetupWithManager registers SecretStoreReconciler to watch SecretStores,
// Projects (for label/existence changes), and sealed store bucket ConfigMaps.
func (r *SecretStoreReconciler) SetupWithManager(mgr ctrl.Manager) error {
	return ctrl.NewControllerManagedBy(mgr).
		For(&v1alpha1.SecretStore{}).
		Watches(&v1alpha1.Project{}, handler.EnqueueRequestsFromMapFunc(r.enqueueAllStores)).
		Watches(&corev1.ConfigMap{}, handler.EnqueueRequestsFromMapFunc(
			func(_ context.Context, obj client.Object) []reconcile.Request {
				if r.OperatorNamespace != "" && obj.GetNamespace() != r.OperatorNamespace {
					return nil
				}
				if obj.GetLabels()[v1alpha1.LabelSecretBucket] != "true" || obj.GetLabels()[v1alpha1.LabelSecretScope] != "store" {
					return nil
				}
				storeName := obj.GetLabels()[v1alpha1.LabelSecretStore]
				if storeName == "" {
					return nil
				}
				return []reconcile.Request{{NamespacedName: client.ObjectKey{Name: storeName}}}
			})).
		Complete(r)
}
