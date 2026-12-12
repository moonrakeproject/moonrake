package controller

import (
	"context"
	"errors"
	"fmt"
	"slices"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/equality"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	corev1ac "k8s.io/client-go/applyconfigurations/core/v1"
	metav1ac "k8s.io/client-go/applyconfigurations/meta/v1"
	ctrl "sigs.k8s.io/controller-runtime"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/controller/controllerutil"
	"sigs.k8s.io/controller-runtime/pkg/handler"
	"sigs.k8s.io/controller-runtime/pkg/reconcile"

	v1alpha1 "github.com/moonrakeproject/moonrake/apps/operator/api/v1alpha1"
)

// ProjectReconciler gives each Project a namespace of the same name, where its
// Environments and Components live, and deletes the Project's namespaces when
// the Project is deleted.
type ProjectReconciler struct {
	client.Client
}

// +kubebuilder:rbac:groups=moonrake.io,resources=projects,verbs=get;list;watch;update;patch
// +kubebuilder:rbac:groups=moonrake.io,resources=projects/status,verbs=get;update;patch
// +kubebuilder:rbac:groups=moonrake.io,resources=projects/finalizers,verbs=update
// +kubebuilder:rbac:groups="",resources=namespaces,verbs=get;list;watch;create;update;patch;delete

// Reconcile ensures the Project's namespace and lists its Environments into
// status.environments.
func (r *ProjectReconciler) Reconcile(ctx context.Context, req ctrl.Request) (ctrl.Result, error) {
	var project v1alpha1.Project
	if err := r.Get(ctx, req.NamespacedName, &project); err != nil {
		return ctrl.Result{}, client.IgnoreNotFound(err)
	}
	if !project.DeletionTimestamp.IsZero() {
		return ctrl.Result{}, r.finalize(ctx, &project)
	}
	if err := r.ensureFinalizer(ctx, &project); err != nil {
		return ctrl.Result{}, err
	}

	status := project.Status.DeepCopy()
	status.ObservedGeneration = project.Generation
	err := r.reconcile(ctx, &project, status)
	return ctrl.Result{}, errors.Join(err, applyStatus(ctx, r, &project, status))
}

func (r *ProjectReconciler) reconcile(ctx context.Context, project *v1alpha1.Project, status *v1alpha1.ProjectStatus) error {
	notReady := func(reason, message string) {
		status.Phase = v1alpha1.ProjectPending
		setReady(&status.Conditions, project.Generation, metav1.ConditionFalse, reason, message)
	}

	var ns corev1.Namespace
	err := r.Get(ctx, client.ObjectKey{Name: project.Name}, &ns)
	switch {
	case apierrors.IsNotFound(err):
	case err != nil:
		return err
	case !ns.DeletionTimestamp.IsZero():
		notReady(v1alpha1.ReasonNamespaceTerminating, fmt.Sprintf("waiting for the previous namespace %q to finish deleting", project.Name))
		return nil
	case !metav1.IsControlledBy(&ns, project):
		notReady(v1alpha1.ReasonNamespaceConflict, fmt.Sprintf("namespace %q exists and does not belong to this project", project.Name))
		return nil
	}

	nsApply := corev1ac.Namespace(project.Name).
		WithLabels(projectLabels(project.Name)).
		WithOwnerReferences(metav1ac.OwnerReference().
			WithAPIVersion(v1alpha1.GroupVersion.String()).
			WithKind("Project").
			WithName(project.Name).
			WithUID(project.UID).
			WithController(true).
			WithBlockOwnerDeletion(true))
	if err := r.Apply(ctx, nsApply, client.FieldOwner(v1alpha1.FieldManager), client.ForceOwnership); err != nil {
		return fmt.Errorf("apply namespace: %w", err)
	}

	envs, err := environmentsOf(ctx, r, project.Name)
	if err != nil {
		return err
	}
	names := make([]string, 0, len(envs))
	for _, env := range envs {
		names = append(names, env.Name)
	}
	slices.Sort(names)

	status.Namespace = project.Name
	status.Phase = v1alpha1.ProjectActive
	status.Environments = names
	setReady(&status.Conditions, project.Generation, metav1.ConditionTrue, v1alpha1.ReasonReconciled, "")
	return nil
}

func (r *ProjectReconciler) ensureFinalizer(ctx context.Context, project *v1alpha1.Project) error {
	base := project.DeepCopy()
	controllerutil.AddFinalizer(project, v1alpha1.FinalizerNamespace)
	if equality.Semantic.DeepEqual(base.ObjectMeta, project.ObjectMeta) {
		return nil
	}
	return r.Patch(ctx, project, client.MergeFromWithOptions(base, client.MergeFromWithOptimisticLock{}))
}

// finalize deletes the Project's namespace, which deletes its Environments
// and Components, then any Environment namespace still labelled with the
// Project, and removes the finalizer once they are all gone.
func (r *ProjectReconciler) finalize(ctx context.Context, project *v1alpha1.Project) error {
	if !controllerutil.ContainsFinalizer(project, v1alpha1.FinalizerNamespace) {
		return nil
	}

	var namespaces corev1.NamespaceList
	if err := r.List(ctx, &namespaces, client.MatchingLabels{
		v1alpha1.LabelManagedBy: v1alpha1.ManagedByValue,
		v1alpha1.LabelProject:   project.Name,
	}); err != nil {
		return err
	}

	var remaining []string
	for i := range namespaces.Items {
		ns := &namespaces.Items[i]
		_, isEnvironment := environmentForNamespace(ns)
		ownProject := ns.Name == project.Name && metav1.IsControlledBy(ns, project)
		if !isEnvironment && !ownProject {
			continue
		}
		remaining = append(remaining, ns.Name)
		if ns.DeletionTimestamp.IsZero() {
			if err := r.Delete(ctx, ns); client.IgnoreNotFound(err) != nil {
				return fmt.Errorf("delete namespace %s: %w", ns.Name, err)
			}
		}
	}

	if len(remaining) > 0 {
		// Namespace delete events requeue this Project.
		slices.Sort(remaining)
		status := project.Status.DeepCopy()
		status.Phase = v1alpha1.ProjectTerminating
		setReady(&status.Conditions, project.Generation, metav1.ConditionFalse, v1alpha1.ReasonTerminating,
			fmt.Sprintf("waiting for namespaces %v to be deleted", remaining))
		return applyStatus(ctx, r, project, status)
	}

	base := project.DeepCopy()
	controllerutil.RemoveFinalizer(project, v1alpha1.FinalizerNamespace)
	return r.Patch(ctx, project, client.MergeFromWithOptions(base, client.MergeFromWithOptimisticLock{}))
}

// SetupWithManager registers the reconciler. Environment changes and changes
// to the Project's namespaces requeue the Project.
func (r *ProjectReconciler) SetupWithManager(mgr ctrl.Manager) error {
	return ctrl.NewControllerManagedBy(mgr).
		For(&v1alpha1.Project{}).
		Watches(&v1alpha1.Environment{}, handler.EnqueueRequestsFromMapFunc(
			func(_ context.Context, obj client.Object) []reconcile.Request {
				return []reconcile.Request{{NamespacedName: client.ObjectKey{Name: obj.GetNamespace()}}}
			})).
		Watches(&corev1.Namespace{}, handler.EnqueueRequestsFromMapFunc(
			func(_ context.Context, obj client.Object) []reconcile.Request {
				labels := obj.GetLabels()
				if labels[v1alpha1.LabelManagedBy] != v1alpha1.ManagedByValue || labels[v1alpha1.LabelProject] == "" {
					return nil
				}
				return []reconcile.Request{{NamespacedName: client.ObjectKey{Name: labels[v1alpha1.LabelProject]}}}
			})).
		Complete(r)
}
