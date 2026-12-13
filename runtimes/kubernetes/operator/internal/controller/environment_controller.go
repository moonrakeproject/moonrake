package controller

import (
	"context"
	"errors"
	"fmt"
	"strings"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/equality"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	corev1ac "k8s.io/client-go/applyconfigurations/core/v1"
	ctrl "sigs.k8s.io/controller-runtime"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/controller/controllerutil"
	"sigs.k8s.io/controller-runtime/pkg/handler"
	"sigs.k8s.io/controller-runtime/pkg/reconcile"

	"github.com/moonrakeproject/moonrake/runtimes/kubernetes/operator/internal/secrets"
	v1alpha1 "github.com/moonrakeproject/moonrake/state/crd/api/v1alpha1"
)

// EnvironmentReconciler gives each Environment the namespace
// <project>-<environment> and a Secret of merged Project and Environment
// variables in it.
//
// The Environment lives in the Project's namespace and its namespace is
// cluster-scoped, so ownership is recorded with labels and the
// moonrake.io/owner-uid annotation instead of an owner reference.
type EnvironmentReconciler struct {
	client.Client
	OperatorNamespace string
}

// +kubebuilder:rbac:groups=moonrake.io,resources=environments,verbs=get;list;watch;update;patch
// +kubebuilder:rbac:groups=moonrake.io,resources=environments/status,verbs=get;update;patch
// +kubebuilder:rbac:groups=moonrake.io,resources=environments/finalizers,verbs=update
// +kubebuilder:rbac:groups=moonrake.io,resources=secretstores,verbs=get;list;watch
// +kubebuilder:rbac:groups="",resources=namespaces,verbs=get;list;watch;create;update;patch;delete
// +kubebuilder:rbac:groups="",resources=secrets,verbs=get;list;watch;create;update;patch;delete

// Reconcile ensures the Environment's namespace and variables Secret, and
// deletes the namespace when the Environment is deleted.
func (r *EnvironmentReconciler) Reconcile(ctx context.Context, req ctrl.Request) (ctrl.Result, error) {
	var env v1alpha1.Environment
	if err := r.Get(ctx, req.NamespacedName, &env); err != nil {
		return ctrl.Result{}, client.IgnoreNotFound(err)
	}
	if !env.DeletionTimestamp.IsZero() {
		return ctrl.Result{}, r.finalize(ctx, &env)
	}

	status := env.Status.DeepCopy()
	status.ObservedGeneration = env.Generation
	err := r.reconcile(ctx, &env, status)
	return ctrl.Result{}, errors.Join(err, applyStatus(ctx, r, &env, status))
}

func (r *EnvironmentReconciler) reconcile(ctx context.Context, env *v1alpha1.Environment, status *v1alpha1.EnvironmentStatus) error {
	notReady := func(reason, message string) {
		status.Phase = v1alpha1.EnvironmentPending
		setReady(&status.Conditions, env.Generation, metav1.ConditionFalse, reason, message)
	}

	projectName := env.Namespace
	var project v1alpha1.Project
	if err := r.Get(ctx, client.ObjectKey{Name: projectName}, &project); err != nil {
		if apierrors.IsNotFound(err) {
			notReady(v1alpha1.ReasonProjectNotFound, fmt.Sprintf("project %q does not exist", projectName))
			return nil
		}
		return err
	}
	if !project.DeletionTimestamp.IsZero() {
		// The Project is deleting its namespaces; do not recreate ours.
		notReady(v1alpha1.ReasonTerminating, fmt.Sprintf("project %q is being deleted", projectName))
		return nil
	}
	if err := r.ensureMetadata(ctx, env, &project); err != nil {
		return err
	}

	name := v1alpha1.EnvironmentNamespace(projectName, env.Name)
	var ns corev1.Namespace
	err := r.Get(ctx, client.ObjectKey{Name: name}, &ns)
	switch {
	case apierrors.IsNotFound(err):
	case err != nil:
		return err
	case !ns.DeletionTimestamp.IsZero():
		notReady(v1alpha1.ReasonNamespaceTerminating, fmt.Sprintf("waiting for the previous namespace %q to finish deleting", name))
		return nil
	case !ownsNamespace(env, &ns):
		notReady(v1alpha1.ReasonNamespaceConflict, fmt.Sprintf("namespace %q exists and does not belong to this environment", name))
		return nil
	}

	labels := environmentLabels(projectName, env.Name)
	nsApply := corev1ac.Namespace(name).
		WithLabels(labels).
		WithAnnotations(map[string]string{v1alpha1.AnnotationOwnerUID: string(env.UID)})
	if err := r.Apply(ctx, nsApply, client.FieldOwner(v1alpha1.FieldManager), client.ForceOwnership); err != nil {
		return fmt.Errorf("apply namespace: %w", err)
	}

	// The Secret is deleted with the namespace.
	secretApply := corev1ac.Secret(v1alpha1.EnvironmentVariablesSecret, name).
		WithLabels(labels).
		WithType(corev1.SecretTypeOpaque).
		WithData(mergeVariables(project.Spec.Variables, env.Spec.Variables))
	if err := r.Apply(ctx, secretApply, client.FieldOwner(v1alpha1.FieldManager), client.ForceOwnership); err != nil {
		return fmt.Errorf("apply variables secret: %w", err)
	}

	if err := r.mirrorProjectSecrets(ctx, projectName, env.Name, name, labels); err != nil {
		return fmt.Errorf("mirror project secrets: %w", err)
	}
	if err := r.mirrorSharedSecretStores(ctx, &project, env, name, labels); err != nil {
		return fmt.Errorf("mirror shared secret stores: %w", err)
	}

	status.Namespace = name
	status.Phase = v1alpha1.EnvironmentActive
	setReady(&status.Conditions, env.Generation, metav1.ConditionTrue, v1alpha1.ReasonReconciled, "")
	return nil
}

// ownsNamespace reports whether ns was created for this Environment, not for
// an earlier Environment with the same name or by someone else.
func ownsNamespace(env *v1alpha1.Environment, ns *corev1.Namespace) bool {
	key, ok := environmentForNamespace(ns)
	return ok && key.Namespace == env.Namespace && key.Name == env.Name &&
		ns.Annotations[v1alpha1.AnnotationOwnerUID] == string(env.UID)
}

// ensureMetadata adds the namespace finalizer and an owner reference to the
// Project.
func (r *EnvironmentReconciler) ensureMetadata(ctx context.Context, env *v1alpha1.Environment, project *v1alpha1.Project) error {
	base := env.DeepCopy()
	controllerutil.AddFinalizer(env, v1alpha1.FinalizerNamespace)
	if err := controllerutil.SetOwnerReference(project, env, r.Scheme()); err != nil {
		return err
	}
	if equality.Semantic.DeepEqual(base.ObjectMeta, env.ObjectMeta) {
		return nil
	}
	return r.Patch(ctx, env, client.MergeFromWithOptions(base, client.MergeFromWithOptimisticLock{}))
}

// finalize deletes the Environment's namespace and removes the finalizer once
// the namespace is gone. A namespace the Environment does not own is left
// alone.
func (r *EnvironmentReconciler) finalize(ctx context.Context, env *v1alpha1.Environment) error {
	if !controllerutil.ContainsFinalizer(env, v1alpha1.FinalizerNamespace) {
		return nil
	}

	name := v1alpha1.EnvironmentNamespace(env.Namespace, env.Name)
	var ns corev1.Namespace
	err := r.Get(ctx, client.ObjectKey{Name: name}, &ns)
	if client.IgnoreNotFound(err) != nil {
		return err
	}
	if err == nil && ownsNamespace(env, &ns) {
		if ns.DeletionTimestamp.IsZero() {
			if err := r.Delete(ctx, &ns); client.IgnoreNotFound(err) != nil {
				return fmt.Errorf("delete namespace: %w", err)
			}
		}
		// The namespace's delete event requeues this Environment.
		status := env.Status.DeepCopy()
		status.Phase = v1alpha1.EnvironmentTerminating
		setReady(&status.Conditions, env.Generation, metav1.ConditionFalse, v1alpha1.ReasonTerminating,
			fmt.Sprintf("waiting for namespace %q to be deleted", name))
		return applyStatus(ctx, r, env, status)
	}

	base := env.DeepCopy()
	controllerutil.RemoveFinalizer(env, v1alpha1.FinalizerNamespace)
	return r.Patch(ctx, env, client.MergeFromWithOptions(base, client.MergeFromWithOptimisticLock{}))
}

// mergeVariables merges Project variables, then Environment variables, so
// Environment values win.
func mergeVariables(lists ...[]v1alpha1.EnvVar) map[string][]byte {
	data := map[string][]byte{}
	for _, vars := range lists {
		for _, v := range vars {
			if v.Value != nil {
				data[v.Name] = []byte(*v.Value)
			}
		}
	}
	return data
}

// mirrorProjectSecrets mirrors the Project's unsealed moonrake-project-secrets
// Secret into the Environment's namespace so Pods can bind Project keys via
// native same-namespace secretKeyRef without per-instance duplication.
func (r *EnvironmentReconciler) mirrorProjectSecrets(ctx context.Context, project, envName, envNS string, envLabels map[string]string) error {
	var src corev1.Secret
	err := r.Get(ctx, client.ObjectKey{Namespace: project, Name: v1alpha1.ProjectSecretsSecret}, &src)
	if apierrors.IsNotFound(err) || (err == nil && len(src.Data) == 0) {
		var dst corev1.Secret
		if getErr := r.Get(ctx, client.ObjectKey{Namespace: envNS, Name: v1alpha1.ProjectSecretsSecret}, &dst); getErr == nil {
			if dst.Labels[v1alpha1.LabelManagedBy] == v1alpha1.ManagedByValue {
				return client.IgnoreNotFound(r.Delete(ctx, &dst))
			}
		} else if !apierrors.IsNotFound(getErr) {
			return getErr
		}
		return nil
	}
	if err != nil {
		return err
	}
	if src.Labels[v1alpha1.LabelManagedBy] != v1alpha1.ManagedByValue {
		return nil
	}
	mirrorLabels := make(map[string]string, len(envLabels)+2)
	for k, v := range envLabels {
		mirrorLabels[k] = v
	}
	mirrorLabels[v1alpha1.LabelSecretScope] = "project"
	mirrorLabels[v1alpha1.LabelSecretStore] = "default"
	_ = envName

	mirrorApply := corev1ac.Secret(v1alpha1.ProjectSecretsSecret, envNS).
		WithLabels(mirrorLabels).
		WithType(corev1.SecretTypeOpaque).
		WithData(src.Data)
	return r.Apply(ctx, mirrorApply, client.FieldOwner(v1alpha1.FieldManager), client.ForceOwnership)
}

// mirrorSharedSecretStores mirrors every cluster-scoped SecretStore matching
// (project, env) from OperatorNamespace into envNS and removes any stale
// mirrors whose access was revoked or whose source Secret was deleted.
func (r *EnvironmentReconciler) mirrorSharedSecretStores(
	ctx context.Context,
	project *v1alpha1.Project,
	env *v1alpha1.Environment,
	envNS string,
	envLabels map[string]string,
) error {
	if r.OperatorNamespace == "" {
		return nil
	}
	var stores v1alpha1.SecretStoreList
	if err := r.List(ctx, &stores); err != nil {
		return err
	}

	wantActive := map[string]struct{}{}
	for i := range stores.Items {
		st := &stores.Items[i]
		if !st.DeletionTimestamp.IsZero() || st.Spec.Provider != secrets.ProviderKubernetes {
			continue
		}
		if !toSpecSecretStoreAccess(st.Spec.Access).MatchesEnvironment(project.Name, project.Labels, env.Labels) {
			continue
		}

		secretName := v1alpha1.StoreSecretsSecret(st.Name)
		var src corev1.Secret
		err := r.Get(ctx, client.ObjectKey{Namespace: r.OperatorNamespace, Name: secretName}, &src)
		if apierrors.IsNotFound(err) || (err == nil && len(src.Data) == 0) {
			continue
		}
		if err != nil {
			return err
		}
		if src.Labels[v1alpha1.LabelManagedBy] != v1alpha1.ManagedByValue {
			continue
		}

		mirrorLabels := make(map[string]string, len(envLabels)+2)
		for k, v := range envLabels {
			mirrorLabels[k] = v
		}
		mirrorLabels[v1alpha1.LabelSecretScope] = "store"
		mirrorLabels[v1alpha1.LabelSecretStore] = st.Name

		mirrorApply := corev1ac.Secret(secretName, envNS).
			WithLabels(mirrorLabels).
			WithType(corev1.SecretTypeOpaque).
			WithData(src.Data)
		if err := r.Apply(ctx, mirrorApply, client.FieldOwner(v1alpha1.FieldManager), client.ForceOwnership); err != nil {
			return err
		}
		wantActive[st.Name] = struct{}{}
	}

	var existing corev1.SecretList
	if err := r.List(ctx, &existing, client.InNamespace(envNS), client.MatchingLabels{
		v1alpha1.LabelManagedBy:   v1alpha1.ManagedByValue,
		v1alpha1.LabelSecretScope: "store",
	}); err != nil {
		return err
	}
	for i := range existing.Items {
		sec := &existing.Items[i]
		storeName := sec.Labels[v1alpha1.LabelSecretStore]
		if _, ok := wantActive[storeName]; ok {
			continue
		}
		if err := client.IgnoreNotFound(r.Delete(ctx, sec)); err != nil {
			return err
		}
	}
	return nil
}

func (r *EnvironmentReconciler) enqueueAllEnvironments(ctx context.Context, _ client.Object) []reconcile.Request {
	var list v1alpha1.EnvironmentList
	if err := r.List(ctx, &list); err != nil {
		ctrl.LoggerFrom(ctx).Error(err, "list environments for shared secret store update")
		return nil
	}
	reqs := make([]reconcile.Request, 0, len(list.Items))
	for i := range list.Items {
		reqs = append(reqs, reconcile.Request{NamespacedName: client.ObjectKeyFromObject(&list.Items[i])})
	}
	return reqs
}

// SetupWithManager registers the reconciler. Changes to an Environment's
// namespace, variables Secret, mirrored Project secrets, or matching shared
// SecretStores requeue it, and Project / Project secret changes requeue all
// the Project's Environments.
func (r *EnvironmentReconciler) SetupWithManager(mgr ctrl.Manager) error {
	byLabels := handler.EnqueueRequestsFromMapFunc(func(ctx context.Context, obj client.Object) []reconcile.Request {
		if secret, ok := obj.(*corev1.Secret); ok {
			// Source Project secrets live in <project> (no environment label) and
			// must fan out to every Environment of that Project.
			if secret.Name == v1alpha1.ProjectSecretsSecret && secret.Labels[v1alpha1.LabelEnvironment] == "" {
				envs, err := environmentsOf(ctx, r, secret.Namespace)
				if err != nil {
					ctrl.LoggerFrom(ctx).Error(err, "list environments for project secrets", "project", secret.Namespace)
					return nil
				}
				reqs := make([]reconcile.Request, 0, len(envs))
				for _, env := range envs {
					reqs = append(reqs, reconcile.Request{NamespacedName: client.ObjectKeyFromObject(&env)})
				}
				return reqs
			}
			// Source shared SecretStore unsealed Secrets live in OperatorNamespace
			// (no environment label) and fan out to all Environments.
			if r.OperatorNamespace != "" && secret.Namespace == r.OperatorNamespace &&
				secret.Labels[v1alpha1.LabelEnvironment] == "" &&
				strings.HasPrefix(secret.Name, v1alpha1.StoreSecretsPrefix) &&
				strings.HasSuffix(secret.Name, v1alpha1.StoreSecretsSuffix) {
				return r.enqueueAllEnvironments(ctx, obj)
			}
			isStoreMirror := strings.HasPrefix(secret.Name, v1alpha1.StoreSecretsPrefix) &&
				strings.HasSuffix(secret.Name, v1alpha1.StoreSecretsSuffix)
			if secret.Name != v1alpha1.EnvironmentVariablesSecret &&
				secret.Name != v1alpha1.ProjectSecretsSecret &&
				!isStoreMirror {
				return nil
			}
		}
		ns := &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Labels: obj.GetLabels()}}
		key, ok := environmentForNamespace(ns)
		if !ok {
			return nil
		}
		return []reconcile.Request{{NamespacedName: key}}
	})
	return ctrl.NewControllerManagedBy(mgr).
		For(&v1alpha1.Environment{}).
		Watches(&corev1.Namespace{}, byLabels).
		Watches(&corev1.Secret{}, byLabels).
		Watches(&v1alpha1.SecretStore{}, handler.EnqueueRequestsFromMapFunc(r.enqueueAllEnvironments)).
		Watches(&v1alpha1.Project{}, handler.EnqueueRequestsFromMapFunc(
			func(ctx context.Context, obj client.Object) []reconcile.Request {
				envs, err := environmentsOf(ctx, r, obj.GetName())
				if err != nil {
					ctrl.LoggerFrom(ctx).Error(err, "list environments", "project", obj.GetName())
					return nil
				}
				reqs := make([]reconcile.Request, 0, len(envs))
				for _, env := range envs {
					reqs = append(reqs, reconcile.Request{NamespacedName: client.ObjectKeyFromObject(&env)})
				}
				return reqs
			})).
		Complete(r)
}
