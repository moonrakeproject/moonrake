package controller

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"time"

	"k8s.io/apimachinery/pkg/api/equality"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	ctrl "sigs.k8s.io/controller-runtime"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/controller/controllerutil"
	"sigs.k8s.io/controller-runtime/pkg/handler"
	"sigs.k8s.io/controller-runtime/pkg/reconcile"

	v1alpha1 "github.com/moonrakeproject/moonrake/apps/operator/api/v1alpha1"
	"github.com/moonrakeproject/moonrake/apps/operator/internal/schema"
)

// ComponentReconciler gives a Component one Instance in every Environment
// of its Project.
//
// Instances live in Environment namespaces, so they are linked to their
// Component by labels and deleted through the moonrake.io/instances finalizer
// rather than owner references, which cannot cross namespaces.
type ComponentReconciler struct {
	client.Client
	APIReader         client.Reader
	Puller            PluginPuller
	Validator         *schema.Validator
	OperatorNamespace string
	MigrateHTTPClient *http.Client
}

// +kubebuilder:rbac:groups=moonrake.io,resources=components,verbs=get;list;watch;update;patch
// +kubebuilder:rbac:groups=moonrake.io,resources=components/status,verbs=get;update;patch
// +kubebuilder:rbac:groups=moonrake.io,resources=components/finalizers,verbs=update
// +kubebuilder:rbac:groups=moonrake.io,resources=instances,verbs=get;list;watch;create;delete
// +kubebuilder:rbac:groups=moonrake.io,resources=plugins,verbs=get;list;watch

// Reconcile creates missing Instances and reports where the Component
// runs. It never changes an existing instance.
func (r *ComponentReconciler) Reconcile(ctx context.Context, req ctrl.Request) (ctrl.Result, error) {
	var comp v1alpha1.Component
	if err := r.Get(ctx, req.NamespacedName, &comp); err != nil {
		return ctrl.Result{}, client.IgnoreNotFound(err)
	}
	if !comp.DeletionTimestamp.IsZero() {
		return ctrl.Result{}, r.finalize(ctx, &comp)
	}

	status := comp.Status.DeepCopy()
	status.ObservedGeneration = comp.Generation
	result, err := r.reconcile(ctx, &comp, status)
	return result, errors.Join(err, applyStatus(ctx, r, &comp, status))
}

func (r *ComponentReconciler) reconcile(ctx context.Context, comp *v1alpha1.Component, status *v1alpha1.ComponentStatus) (ctrl.Result, error) {
	projectName := comp.Namespace
	var project v1alpha1.Project
	if err := r.Get(ctx, client.ObjectKey{Name: projectName}, &project); err != nil {
		if apierrors.IsNotFound(err) {
			setReady(&status.Conditions, comp.Generation, metav1.ConditionFalse, v1alpha1.ReasonProjectNotFound,
				fmt.Sprintf("project %q does not exist", projectName))
			return ctrl.Result{}, nil
		}
		return ctrl.Result{}, err
	}
	if !project.DeletionTimestamp.IsZero() {
		setReady(&status.Conditions, comp.Generation, metav1.ConditionFalse, v1alpha1.ReasonTerminating,
			fmt.Sprintf("project %q is being deleted", projectName))
		return ctrl.Result{}, nil
	}

	base := comp.DeepCopy()
	controllerutil.AddFinalizer(comp, v1alpha1.FinalizerInstances)
	if comp.Spec.Plugin != "" {
		if comp.Labels == nil {
			comp.Labels = map[string]string{}
		}
		comp.Labels[v1alpha1.LabelPlugin] = comp.Spec.Plugin
	}
	if err := controllerutil.SetOwnerReference(&project, comp, r.Scheme()); err != nil {
		return ctrl.Result{}, err
	}
	if !equality.Semantic.DeepEqual(base.ObjectMeta, comp.ObjectMeta) {
		if err := r.Patch(ctx, comp, client.MergeFromWithOptions(base, client.MergeFromWithOptimisticLock{})); err != nil {
			return ctrl.Result{}, err
		}
	}

	var pluginReason, pluginMessage string
	var requeueAfter time.Duration
	if comp.Spec.Plugin != "" {
		var err error
		pluginReason, pluginMessage, requeueAfter, err = r.reconcilePluginComponent(ctx, comp)
		if err != nil {
			return ctrl.Result{}, err
		}
		status.ObservedGeneration = comp.Generation
	}

	envs, err := environmentsOf(ctx, r, projectName)
	if err != nil {
		return ctrl.Result{}, err
	}
	for _, env := range envs {
		// The namespace exists once the Environment is Active.
		if env.Status.Phase != v1alpha1.EnvironmentActive || !env.DeletionTimestamp.IsZero() {
			continue
		}
		if err := r.ensureInstance(ctx, comp, &env); err != nil {
			return ctrl.Result{}, err
		}
	}

	instances, err := InstancesOf(ctx, r, projectName, comp.Name)
	if err != nil {
		return ctrl.Result{}, err
	}
	names := make([]string, 0, len(instances))
	for _, inst := range instances {
		names = append(names, inst.Labels[v1alpha1.LabelEnvironment])
	}
	slices.Sort(names)
	status.Instances = names
	if pluginReason != "" {
		setReady(&status.Conditions, comp.Generation, metav1.ConditionFalse, pluginReason, pluginMessage)
		return ctrl.Result{RequeueAfter: requeueAfter}, nil
	}
	setReady(&status.Conditions, comp.Generation, metav1.ConditionTrue, v1alpha1.ReasonReconciled, "")
	return ctrl.Result{RequeueAfter: requeueAfter}, nil
}

// ensureInstance creates the Component's instance in the Environment's
// namespace if it is missing. New legacy app instances track the Component's tag;
// plugin-backed instances omit release and carry moonrake.io/plugin.
func (r *ComponentReconciler) ensureInstance(ctx context.Context, comp *v1alpha1.Component, env *v1alpha1.Environment) error {
	labels := instanceLabels(comp.Namespace, env.Name, comp.Name)
	spec := v1alpha1.InstanceSpec{
		Component: comp.Name,
	}
	if comp.Spec.Plugin != "" {
		labels[v1alpha1.LabelPlugin] = comp.Spec.Plugin
	} else {
		spec.Release = v1alpha1.Release{Type: v1alpha1.ReleaseTrack}
	}
	inst := &v1alpha1.Instance{
		ObjectMeta: metav1.ObjectMeta{
			Name:      comp.Name,
			Namespace: env.Status.Namespace,
			Labels:    labels,
		},
		Spec: spec,
	}
	if err := r.Create(ctx, inst); err != nil && !apierrors.IsAlreadyExists(err) {
		return fmt.Errorf("create instance in %s: %w", env.Status.Namespace, err)
	}
	return nil
}

// finalize deletes the Component's instances and removes the finalizer once
// they are gone.
func (r *ComponentReconciler) finalize(ctx context.Context, comp *v1alpha1.Component) error {
	if !controllerutil.ContainsFinalizer(comp, v1alpha1.FinalizerInstances) {
		return nil
	}
	instances, err := InstancesOf(ctx, r, comp.Namespace, comp.Name)
	if err != nil {
		return err
	}
	for i := range instances {
		if !instances[i].DeletionTimestamp.IsZero() {
			continue
		}
		if err := r.Delete(ctx, &instances[i]); client.IgnoreNotFound(err) != nil {
			return fmt.Errorf("delete instance %s/%s: %w", instances[i].Namespace, instances[i].Name, err)
		}
	}
	if len(instances) > 0 {
		// Instance delete events requeue this Component.
		return nil
	}

	base := comp.DeepCopy()
	controllerutil.RemoveFinalizer(comp, v1alpha1.FinalizerInstances)
	return r.Patch(ctx, comp, client.MergeFromWithOptions(base, client.MergeFromWithOptimisticLock{}))
}

// instanceLabels link an Instance to its Project, Environment and Component.
func instanceLabels(project, environment, component string) map[string]string {
	labels := environmentLabels(project, environment)
	labels[v1alpha1.LabelComponent] = component
	return labels
}

// SetupWithManager registers the reconciler. New or changed Environments
// requeue their project's Components; instance changes requeue their Component.
func (r *ComponentReconciler) SetupWithManager(mgr ctrl.Manager) error {
	return ctrl.NewControllerManagedBy(mgr).
		For(&v1alpha1.Component{}).
		Watches(&v1alpha1.Environment{}, handler.EnqueueRequestsFromMapFunc(
			func(ctx context.Context, obj client.Object) []reconcile.Request {
				comps, err := componentsOf(ctx, r, obj.GetNamespace())
				if err != nil {
					ctrl.LoggerFrom(ctx).Error(err, "list components", "project", obj.GetNamespace())
					return nil
				}
				reqs := make([]reconcile.Request, 0, len(comps))
				for _, comp := range comps {
					reqs = append(reqs, reconcile.Request{NamespacedName: client.ObjectKeyFromObject(&comp)})
				}
				return reqs
			})).
		Watches(&v1alpha1.Instance{}, handler.EnqueueRequestsFromMapFunc(
			func(_ context.Context, obj client.Object) []reconcile.Request {
				inst, ok := obj.(*v1alpha1.Instance)
				if !ok || inst.Labels[v1alpha1.LabelProject] == "" {
					return nil
				}
				return []reconcile.Request{{NamespacedName: client.ObjectKey{
					Namespace: inst.Labels[v1alpha1.LabelProject],
					Name:      inst.Spec.Component,
				}}}
			})).
		Watches(&v1alpha1.Plugin{}, handler.EnqueueRequestsFromMapFunc(
			func(ctx context.Context, obj client.Object) []reconcile.Request {
				return enqueueComponentsForPlugin(ctx, r, obj.GetName())
			})).
		Complete(r)
}
