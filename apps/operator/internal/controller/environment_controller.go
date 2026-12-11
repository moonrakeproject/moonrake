package controller

import (
	"context"
	"errors"
	"fmt"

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

	v1alpha1 "github.com/moonrakeproject/moonrake/apps/operator/api/v1alpha1"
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
}

// +kubebuilder:rbac:groups=moonrake.io,resources=environments,verbs=get;list;watch;update;patch
// +kubebuilder:rbac:groups=moonrake.io,resources=environments/status,verbs=get;update;patch
// +kubebuilder:rbac:groups=moonrake.io,resources=environments/finalizers,verbs=update
// +kubebuilder:rbac:groups="",resources=namespaces,verbs=get;list;watch;create;update;patch;delete
// +kubebuilder:rbac:groups="",resources=secrets,verbs=get;list;watch;create;update;patch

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

// SetupWithManager registers the reconciler. Changes to an Environment's
// namespace or variables Secret requeue it, and Project changes requeue all
// the Project's Environments so variables stay current.
func (r *EnvironmentReconciler) SetupWithManager(mgr ctrl.Manager) error {
	byLabels := handler.EnqueueRequestsFromMapFunc(func(_ context.Context, obj client.Object) []reconcile.Request {
		if secret, ok := obj.(*corev1.Secret); ok && secret.Name != v1alpha1.EnvironmentVariablesSecret {
			return nil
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
