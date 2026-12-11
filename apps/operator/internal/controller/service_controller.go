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

// ServiceReconciler gives a Service one ServiceInstance in every Environment
// of its Project.
//
// Instances live in Environment namespaces, so they are linked to their
// Service by labels and deleted through the moonrake.io/instances finalizer
// rather than owner references, which cannot cross namespaces.
type ServiceReconciler struct {
	client.Client
	APIReader         client.Reader
	Puller            PluginPuller
	Validator         *schema.Validator
	OperatorNamespace string
	MigrateHTTPClient *http.Client
}

// +kubebuilder:rbac:groups=moonrake.io,resources=services,verbs=get;list;watch;update;patch
// +kubebuilder:rbac:groups=moonrake.io,resources=services/status,verbs=get;update;patch
// +kubebuilder:rbac:groups=moonrake.io,resources=services/finalizers,verbs=update
// +kubebuilder:rbac:groups=moonrake.io,resources=serviceinstances,verbs=get;list;watch;create;delete
// +kubebuilder:rbac:groups=moonrake.io,resources=plugins,verbs=get;list;watch

// Reconcile creates missing ServiceInstances and reports where the Service
// runs. It never changes an existing instance.
func (r *ServiceReconciler) Reconcile(ctx context.Context, req ctrl.Request) (ctrl.Result, error) {
	var svc v1alpha1.Service
	if err := r.Get(ctx, req.NamespacedName, &svc); err != nil {
		return ctrl.Result{}, client.IgnoreNotFound(err)
	}
	if !svc.DeletionTimestamp.IsZero() {
		return ctrl.Result{}, r.finalize(ctx, &svc)
	}

	status := svc.Status.DeepCopy()
	status.ObservedGeneration = svc.Generation
	result, err := r.reconcile(ctx, &svc, status)
	return result, errors.Join(err, applyStatus(ctx, r, &svc, status))
}

func (r *ServiceReconciler) reconcile(ctx context.Context, svc *v1alpha1.Service, status *v1alpha1.ServiceStatus) (ctrl.Result, error) {
	projectName := svc.Namespace
	var project v1alpha1.Project
	if err := r.Get(ctx, client.ObjectKey{Name: projectName}, &project); err != nil {
		if apierrors.IsNotFound(err) {
			setReady(&status.Conditions, svc.Generation, metav1.ConditionFalse, v1alpha1.ReasonProjectNotFound,
				fmt.Sprintf("project %q does not exist", projectName))
			return ctrl.Result{}, nil
		}
		return ctrl.Result{}, err
	}
	if !project.DeletionTimestamp.IsZero() {
		setReady(&status.Conditions, svc.Generation, metav1.ConditionFalse, v1alpha1.ReasonTerminating,
			fmt.Sprintf("project %q is being deleted", projectName))
		return ctrl.Result{}, nil
	}

	base := svc.DeepCopy()
	controllerutil.AddFinalizer(svc, v1alpha1.FinalizerInstances)
	if svc.Spec.Plugin != "" {
		if svc.Labels == nil {
			svc.Labels = map[string]string{}
		}
		svc.Labels[v1alpha1.LabelPlugin] = svc.Spec.Plugin
	}
	if err := controllerutil.SetOwnerReference(&project, svc, r.Scheme()); err != nil {
		return ctrl.Result{}, err
	}
	if !equality.Semantic.DeepEqual(base.ObjectMeta, svc.ObjectMeta) {
		if err := r.Patch(ctx, svc, client.MergeFromWithOptions(base, client.MergeFromWithOptimisticLock{})); err != nil {
			return ctrl.Result{}, err
		}
	}

	var pluginReason, pluginMessage string
	var requeueAfter time.Duration
	if svc.Spec.Plugin != "" {
		var err error
		pluginReason, pluginMessage, requeueAfter, err = r.reconcilePluginService(ctx, svc)
		if err != nil {
			return ctrl.Result{}, err
		}
		status.ObservedGeneration = svc.Generation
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
		if err := r.ensureInstance(ctx, svc, &env); err != nil {
			return ctrl.Result{}, err
		}
	}

	instances, err := InstancesOf(ctx, r, projectName, svc.Name)
	if err != nil {
		return ctrl.Result{}, err
	}
	names := make([]string, 0, len(instances))
	for _, si := range instances {
		names = append(names, si.Labels[v1alpha1.LabelEnvironment])
	}
	slices.Sort(names)
	status.Instances = names
	if pluginReason != "" {
		setReady(&status.Conditions, svc.Generation, metav1.ConditionFalse, pluginReason, pluginMessage)
		return ctrl.Result{RequeueAfter: requeueAfter}, nil
	}
	setReady(&status.Conditions, svc.Generation, metav1.ConditionTrue, v1alpha1.ReasonReconciled, "")
	return ctrl.Result{RequeueAfter: requeueAfter}, nil
}

// ensureInstance creates the Service's instance in the Environment's
// namespace if it is missing. New legacy app instances track the Service's tag;
// plugin-backed instances omit release and carry moonrake.io/plugin.
func (r *ServiceReconciler) ensureInstance(ctx context.Context, svc *v1alpha1.Service, env *v1alpha1.Environment) error {
	labels := instanceLabels(svc.Namespace, env.Name, svc.Name)
	spec := v1alpha1.ServiceInstanceSpec{
		Service: svc.Name,
	}
	if svc.Spec.Plugin != "" {
		labels[v1alpha1.LabelPlugin] = svc.Spec.Plugin
	} else {
		spec.Release = v1alpha1.Release{Type: v1alpha1.ReleaseTrack}
	}
	si := &v1alpha1.ServiceInstance{
		ObjectMeta: metav1.ObjectMeta{
			Name:      svc.Name,
			Namespace: env.Status.Namespace,
			Labels:    labels,
		},
		Spec: spec,
	}
	if err := r.Create(ctx, si); err != nil && !apierrors.IsAlreadyExists(err) {
		return fmt.Errorf("create instance in %s: %w", env.Status.Namespace, err)
	}
	return nil
}

// finalize deletes the Service's instances and removes the finalizer once
// they are gone.
func (r *ServiceReconciler) finalize(ctx context.Context, svc *v1alpha1.Service) error {
	if !controllerutil.ContainsFinalizer(svc, v1alpha1.FinalizerInstances) {
		return nil
	}
	instances, err := InstancesOf(ctx, r, svc.Namespace, svc.Name)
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
		// Instance delete events requeue this Service.
		return nil
	}

	base := svc.DeepCopy()
	controllerutil.RemoveFinalizer(svc, v1alpha1.FinalizerInstances)
	return r.Patch(ctx, svc, client.MergeFromWithOptions(base, client.MergeFromWithOptimisticLock{}))
}

// instanceLabels link a ServiceInstance to its Project, Environment and
// Service.
func instanceLabels(project, environment, service string) map[string]string {
	labels := environmentLabels(project, environment)
	labels[v1alpha1.LabelService] = service
	return labels
}

// SetupWithManager registers the reconciler. New or changed Environments
// requeue their project's Services; instance changes requeue their Service.
func (r *ServiceReconciler) SetupWithManager(mgr ctrl.Manager) error {
	return ctrl.NewControllerManagedBy(mgr).
		For(&v1alpha1.Service{}).
		Watches(&v1alpha1.Environment{}, handler.EnqueueRequestsFromMapFunc(
			func(ctx context.Context, obj client.Object) []reconcile.Request {
				svcs, err := servicesOf(ctx, r, obj.GetNamespace())
				if err != nil {
					ctrl.LoggerFrom(ctx).Error(err, "list services", "project", obj.GetNamespace())
					return nil
				}
				reqs := make([]reconcile.Request, 0, len(svcs))
				for _, svc := range svcs {
					reqs = append(reqs, reconcile.Request{NamespacedName: client.ObjectKeyFromObject(&svc)})
				}
				return reqs
			})).
		Watches(&v1alpha1.ServiceInstance{}, handler.EnqueueRequestsFromMapFunc(
			func(_ context.Context, obj client.Object) []reconcile.Request {
				si, ok := obj.(*v1alpha1.ServiceInstance)
				if !ok || si.Labels[v1alpha1.LabelProject] == "" {
					return nil
				}
				return []reconcile.Request{{NamespacedName: client.ObjectKey{
					Namespace: si.Labels[v1alpha1.LabelProject],
					Name:      si.Spec.Service,
				}}}
			})).
		Watches(&v1alpha1.Plugin{}, handler.EnqueueRequestsFromMapFunc(
			func(ctx context.Context, obj client.Object) []reconcile.Request {
				return enqueueServicesForPlugin(ctx, r, obj.GetName())
			})).
		Complete(r)
}
