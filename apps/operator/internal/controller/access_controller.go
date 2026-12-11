package controller

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"maps"
	"slices"

	corev1 "k8s.io/api/core/v1"
	rbacv1 "k8s.io/api/rbac/v1"
	"k8s.io/apimachinery/pkg/api/equality"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/tools/events"
	ctrl "sigs.k8s.io/controller-runtime"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/handler"
	"sigs.k8s.io/controller-runtime/pkg/reconcile"

	v1alpha1 "github.com/moonrakeproject/moonrake/apps/operator/api/v1alpha1"
)

// propagatedPrefix starts the name of every RoleBinding the operator copies
// from a Project's namespace into its Environment namespaces.
const propagatedPrefix = "moonrake-project-"

// AccessReconciler manages RoleBindings in a Project's namespaces:
//
//   - It binds the UI backend's ServiceAccount to the moonrake-ui-namespace
//     ClusterRole in the Project namespace and every Environment namespace,
//     so the backend can manage Secrets, logs and events there and nowhere
//     else.
//   - It copies RoleBindings in the Project's namespace that grant one of the
//     Moonrake access roles into every Environment namespace, so a binding in the
//     Project namespace covers the whole Project.
//
// The operator holds bind on exactly those ClusterRoles, not their
// permissions, so it cannot grant anything else.
type AccessReconciler struct {
	client.Client
	Recorder         events.EventRecorder
	UIServiceAccount types.NamespacedName
}

// +kubebuilder:rbac:groups=rbac.authorization.k8s.io,resources=rolebindings,verbs=get;list;watch;create;update;patch;delete
// +kubebuilder:rbac:groups=rbac.authorization.k8s.io,resources=clusterroles,verbs=bind,resourceNames=moonrake-admin;moonrake-editor;moonrake-deployer;moonrake-viewer;moonrake-ui-namespace
// +kubebuilder:rbac:groups=events.k8s.io,resources=events,verbs=create;patch

// Reconcile brings the RoleBindings of one Project's namespaces up to date.
func (r *AccessReconciler) Reconcile(ctx context.Context, req ctrl.Request) (ctrl.Result, error) {
	var project v1alpha1.Project
	if err := r.Get(ctx, req.NamespacedName, &project); err != nil {
		return ctrl.Result{}, client.IgnoreNotFound(err)
	}
	if !project.DeletionTimestamp.IsZero() {
		// The namespaces, and the RoleBindings in them, are being deleted.
		return ctrl.Result{}, nil
	}

	var namespaces corev1.NamespaceList
	if err := r.List(ctx, &namespaces, client.MatchingLabels{
		v1alpha1.LabelManagedBy: v1alpha1.ManagedByValue,
		v1alpha1.LabelProject:   project.Name,
	}); err != nil {
		return ctrl.Result{}, err
	}
	var projectNS *corev1.Namespace
	var envNamespaces []string
	for i := range namespaces.Items {
		ns := &namespaces.Items[i]
		if !ns.DeletionTimestamp.IsZero() {
			continue
		}
		if _, ok := environmentForNamespace(ns); ok {
			envNamespaces = append(envNamespaces, ns.Name)
		} else if ns.Name == project.Name && metav1.IsControlledBy(ns, &project) {
			projectNS = ns
		}
	}
	if projectNS == nil {
		// The namespace's create event requeues the Project.
		return ctrl.Result{}, nil
	}

	for _, ns := range append([]string{projectNS.Name}, envNamespaces...) {
		if err := r.reconcileUIBinding(ctx, project.Name, ns); err != nil {
			return ctrl.Result{}, err
		}
	}

	sources, err := r.sources(ctx, projectNS.Name)
	if err != nil {
		return ctrl.Result{}, err
	}
	for _, ns := range envNamespaces {
		if err := r.propagate(ctx, project.Name, ns, sources); err != nil {
			return ctrl.Result{}, err
		}
	}
	return ctrl.Result{}, nil
}

// reconcileUIBinding binds the UI backend in namespace, or removes the
// binding when no UI ServiceAccount is configured.
func (r *AccessReconciler) reconcileUIBinding(ctx context.Context, project, namespace string) error {
	if r.UIServiceAccount.Name == "" {
		var rb rbacv1.RoleBinding
		err := r.Get(ctx, client.ObjectKey{Namespace: namespace, Name: v1alpha1.UIRoleBinding}, &rb)
		if err != nil || rb.Labels[v1alpha1.LabelManagedBy] != v1alpha1.ManagedByValue {
			return client.IgnoreNotFound(err)
		}
		return client.IgnoreNotFound(r.Delete(ctx, &rb))
	}
	want := &rbacv1.RoleBinding{
		ObjectMeta: metav1.ObjectMeta{
			Name:      v1alpha1.UIRoleBinding,
			Namespace: namespace,
			Labels:    projectLabels(project),
		},
		Subjects: []rbacv1.Subject{{
			Kind:      rbacv1.ServiceAccountKind,
			Name:      r.UIServiceAccount.Name,
			Namespace: r.UIServiceAccount.Namespace,
		}},
		RoleRef: rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "ClusterRole", Name: v1alpha1.UINamespaceRole},
	}
	_, err := r.ensureBinding(ctx, want, func(got *rbacv1.RoleBinding) bool {
		return got.Labels[v1alpha1.LabelManagedBy] == v1alpha1.ManagedByValue
	})
	return err
}

// sources lists the RoleBindings in the Project namespace that grant a Moonrake
// access role and were made by people, not by the operator.
func (r *AccessReconciler) sources(ctx context.Context, namespace string) ([]rbacv1.RoleBinding, error) {
	var list rbacv1.RoleBindingList
	if err := r.List(ctx, &list, client.InNamespace(namespace)); err != nil {
		return nil, err
	}
	return slices.DeleteFunc(list.Items, func(rb rbacv1.RoleBinding) bool {
		return rb.Labels[v1alpha1.LabelManagedBy] == v1alpha1.ManagedByValue ||
			!rb.DeletionTimestamp.IsZero() ||
			rb.RoleRef.Kind != "ClusterRole" ||
			!slices.Contains(v1alpha1.AccessRoles, rb.RoleRef.Name)
	}), nil
}

// propagate makes the copies in one Environment namespace match sources.
func (r *AccessReconciler) propagate(ctx context.Context, project, namespace string, sources []rbacv1.RoleBinding) error {
	desired := map[string]bool{}
	for i := range sources {
		src := &sources[i]
		labels := projectLabels(project)
		labels[v1alpha1.LabelPropagated] = "true"
		want := &rbacv1.RoleBinding{
			ObjectMeta: metav1.ObjectMeta{
				Name:        propagatedName(src.Name),
				Namespace:   namespace,
				Labels:      labels,
				Annotations: map[string]string{v1alpha1.AnnotationPropagatedFrom: src.Name},
			},
			Subjects: src.Subjects,
			RoleRef:  src.RoleRef,
		}
		desired[want.Name] = true
		conflict, err := r.ensureBinding(ctx, want, isPropagated)
		if err != nil {
			return err
		}
		if conflict {
			r.Recorder.Eventf(src, nil, corev1.EventTypeWarning, "PropagationConflict", "Propagate",
				"rolebinding %s/%s exists and is not managed by Moonrake; not copying this binding there", namespace, want.Name)
		}
	}

	var copies rbacv1.RoleBindingList
	if err := r.List(ctx, &copies, client.InNamespace(namespace), client.MatchingLabels{
		v1alpha1.LabelManagedBy:  v1alpha1.ManagedByValue,
		v1alpha1.LabelPropagated: "true",
	}); err != nil {
		return err
	}
	for i := range copies.Items {
		if !desired[copies.Items[i].Name] {
			if err := r.Delete(ctx, &copies.Items[i]); client.IgnoreNotFound(err) != nil {
				return fmt.Errorf("delete rolebinding %s/%s: %w", namespace, copies.Items[i].Name, err)
			}
		}
	}
	return nil
}

// ensureBinding creates or updates want. A RoleBinding with the same name that
// managed rejects is left alone and reported as a conflict. The roleRef of a
// RoleBinding cannot change, so a changed roleRef recreates it.
func (r *AccessReconciler) ensureBinding(ctx context.Context, want *rbacv1.RoleBinding, managed func(*rbacv1.RoleBinding) bool) (conflict bool, err error) {
	var got rbacv1.RoleBinding
	err = r.Get(ctx, client.ObjectKeyFromObject(want), &got)
	switch {
	case apierrors.IsNotFound(err):
		return false, client.IgnoreAlreadyExists(r.Create(ctx, want))
	case err != nil:
		return false, err
	case !managed(&got):
		return true, nil
	case got.RoleRef != want.RoleRef:
		if err := r.Delete(ctx, &got); client.IgnoreNotFound(err) != nil {
			return false, err
		}
		return false, client.IgnoreAlreadyExists(r.Create(ctx, want))
	}
	if equality.Semantic.DeepEqual(got.Subjects, want.Subjects) &&
		maps.Equal(got.Labels, want.Labels) && maps.Equal(got.Annotations, want.Annotations) {
		return false, nil
	}
	got.Subjects = want.Subjects
	got.Labels = want.Labels
	got.Annotations = want.Annotations
	return false, r.Update(ctx, &got)
}

func isPropagated(rb *rbacv1.RoleBinding) bool {
	return rb.Labels[v1alpha1.LabelManagedBy] == v1alpha1.ManagedByValue && rb.Labels[v1alpha1.LabelPropagated] == "true"
}

// propagatedName is the name of the copy of the RoleBinding source, shortened
// with a hash when it would exceed the 253-character limit.
func propagatedName(source string) string {
	name := propagatedPrefix + source
	if len(name) <= 253 {
		return name
	}
	sum := sha256.Sum256([]byte(source))
	return name[:253-9] + "-" + hex.EncodeToString(sum[:])[:8]
}

// SetupWithManager registers the reconciler. Changes to RoleBindings or
// namespaces of a Project requeue the Project.
func (r *AccessReconciler) SetupWithManager(mgr ctrl.Manager) error {
	return ctrl.NewControllerManagedBy(mgr).
		Named("access").
		For(&v1alpha1.Project{}).
		Watches(&corev1.Namespace{}, handler.EnqueueRequestsFromMapFunc(
			func(_ context.Context, obj client.Object) []reconcile.Request {
				return projectRequest(obj.GetLabels())
			})).
		Watches(&rbacv1.RoleBinding{}, handler.EnqueueRequestsFromMapFunc(
			func(ctx context.Context, obj client.Object) []reconcile.Request {
				var ns corev1.Namespace
				if err := r.Get(ctx, client.ObjectKey{Name: obj.GetNamespace()}, &ns); err != nil {
					return nil
				}
				return projectRequest(ns.Labels)
			})).
		Complete(r)
}

func projectRequest(labels map[string]string) []reconcile.Request {
	if labels[v1alpha1.LabelManagedBy] != v1alpha1.ManagedByValue || labels[v1alpha1.LabelProject] == "" {
		return nil
	}
	return []reconcile.Request{{NamespacedName: client.ObjectKey{Name: labels[v1alpha1.LabelProject]}}}
}
