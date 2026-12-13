package controller

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"maps"
	"slices"
	"strings"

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

	v1alpha1 "github.com/moonrakeproject/moonrake/state/crd/api/v1alpha1"
)

// propagatedPrefix starts the name of every Role and RoleBinding the operator
// copies from a Project's namespace into its Environment namespaces.
const propagatedPrefix = "moonrake-project-"

// envEditorGrantPrefix starts the name of resourceName-scoped Environment
// update Roles and RoleBindings created in a Project namespace for users bound
// directly as editor/admin in a single Environment namespace.
const envEditorGrantPrefix = "moonrake-env-editor-"

const labelEnvEditorGrant = "moonrake.io/env-editor-grant"

// actionGrantResourcePrefix is the only virtual resource prefix allowed in
// propagated single-action grant Roles.
const actionGrantResourcePrefix = "instances/plugin."

// AccessReconciler manages Role and RoleBinding propagation in a Project's
// namespaces:
//
//   - It copies RoleBindings in the Project's namespace that grant one of the
//     Moonrake built-in access ClusterRoles into every Environment namespace,
//     so a binding in the Project namespace covers the whole Project.
//   - It copies human-created single-action Roles (labelled
//     moonrake.io/action-grant=true, containing only virtual
//     instances/plugin.* execute rules) and their labelled RoleBindings
//     from the Project's namespace into every Environment namespace.
//   - It cleans up any legacy operator-managed moonrake-ui RoleBinding left
//     behind from earlier versions.
//
// The operator holds bind on the four built-in ClusterRoles and execute on
// moonrake.io/* (virtual action subresources only; Kubernetes RBAC does not
// wildcard subresources via instances/*), not escalate, so it cannot grant
// anything else.
type AccessReconciler struct {
	client.Client
	Recorder events.EventRecorder
	// UIServiceAccount is deprecated and unused; kept for backwards compatibility
	// with the --ui-service-account flag.
	UIServiceAccount types.NamespacedName
}

// +kubebuilder:rbac:groups=rbac.authorization.k8s.io,resources=roles,verbs=get;list;watch;create;update;patch;delete
// +kubebuilder:rbac:groups=rbac.authorization.k8s.io,resources=rolebindings,verbs=get;list;watch;create;update;patch;delete
// +kubebuilder:rbac:groups=rbac.authorization.k8s.io,resources=clusterroles,verbs=bind,resourceNames=moonrake-admin;moonrake-editor;moonrake-deployer;moonrake-viewer
// +kubebuilder:rbac:groups=moonrake.io,resources=*,verbs=execute
// +kubebuilder:rbac:groups=events.k8s.io,resources=events,verbs=create;patch

// Reconcile brings the propagated Roles and RoleBindings of one Project's
// namespaces up to date.
func (r *AccessReconciler) Reconcile(ctx context.Context, req ctrl.Request) (ctrl.Result, error) {
	var project v1alpha1.Project
	if err := r.Get(ctx, req.NamespacedName, &project); err != nil {
		return ctrl.Result{}, client.IgnoreNotFound(err)
	}
	if !project.DeletionTimestamp.IsZero() {
		// The namespaces, and the RBAC objects in them, are being deleted.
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
	envNameByNS := map[string]string{}
	for i := range namespaces.Items {
		ns := &namespaces.Items[i]
		if !ns.DeletionTimestamp.IsZero() {
			continue
		}
		if key, ok := environmentForNamespace(ns); ok {
			envNamespaces = append(envNamespaces, ns.Name)
			envNameByNS[ns.Name] = key.Name
		} else if ns.Name == project.Name && metav1.IsControlledBy(ns, &project) {
			projectNS = ns
		}
	}
	if projectNS == nil {
		// The namespace's create event requeues the Project.
		return ctrl.Result{}, nil
	}

	for _, ns := range append([]string{projectNS.Name}, envNamespaces...) {
		if err := r.cleanupLegacyUIBinding(ctx, ns); err != nil {
			return ctrl.Result{}, err
		}
	}

	sourceRoles, err := r.sourceRoles(ctx, projectNS.Name)
	if err != nil {
		return ctrl.Result{}, err
	}
	validRoles := make(map[string]bool, len(sourceRoles))
	for i := range sourceRoles {
		validRoles[sourceRoles[i].Name] = true
	}

	sourceBindings, err := r.sourceBindings(ctx, projectNS.Name, validRoles)
	if err != nil {
		return ctrl.Result{}, err
	}
	for _, ns := range envNamespaces {
		if err := r.propagate(ctx, project.Name, ns, sourceRoles, sourceBindings); err != nil {
			return ctrl.Result{}, err
		}
	}
	if err := r.syncEnvEditorGrants(ctx, project.Name, projectNS.Name, envNameByNS); err != nil {
		return ctrl.Result{}, err
	}
	return ctrl.Result{}, nil
}

// syncEnvEditorGrants grants subjects bound directly to moonrake-editor or
// moonrake-admin inside an Environment namespace (<project>-<env>) narrow
// get/update/patch access to ONLY that Environment CR in the Project namespace.
func (r *AccessReconciler) syncEnvEditorGrants(ctx context.Context, project, projectNS string, envNameByNS map[string]string) error {
	desired := map[string]bool{}
	for envNS, envName := range envNameByNS {
		var list rbacv1.RoleBindingList
		if err := r.List(ctx, &list, client.InNamespace(envNS)); err != nil {
			return err
		}
		var subjects []rbacv1.Subject
		for i := range list.Items {
			rb := &list.Items[i]
			if rb.Labels[v1alpha1.LabelManagedBy] == v1alpha1.ManagedByValue || !rb.DeletionTimestamp.IsZero() {
				continue
			}
			if rb.RoleRef.Kind != "ClusterRole" || rb.RoleRef.APIGroup != rbacv1.GroupName {
				continue
			}
			if rb.RoleRef.Name != "moonrake-editor" && rb.RoleRef.Name != "moonrake-admin" {
				continue
			}
			subjects = append(subjects, rb.Subjects...)
		}
		if len(subjects) == 0 {
			continue
		}
		slices.SortFunc(subjects, compareSubjects)
		subjects = slices.Compact(subjects)
		grantName := envEditorGrantPrefix + envName
		desired[grantName] = true
		labels := projectLabels(project)
		labels[labelEnvEditorGrant] = "true"
		wantRole := &rbacv1.Role{
			ObjectMeta: metav1.ObjectMeta{
				Name:      grantName,
				Namespace: projectNS,
				Labels:    labels,
			},
			Rules: []rbacv1.PolicyRule{{
				APIGroups:     []string{v1alpha1.GroupVersion.Group},
				Resources:     []string{"environments"},
				ResourceNames: []string{envName},
				Verbs:         []string{"get", "update", "patch"},
			}},
		}
		if _, err := r.ensureRole(ctx, wantRole, isEnvEditorGrant); err != nil {
			return err
		}
		wantBinding := &rbacv1.RoleBinding{
			ObjectMeta: metav1.ObjectMeta{
				Name:      grantName,
				Namespace: projectNS,
				Labels:    labels,
			},
			Subjects: subjects,
			RoleRef: rbacv1.RoleRef{
				APIGroup: rbacv1.GroupName,
				Kind:     "Role",
				Name:     grantName,
			},
		}
		if _, err := r.ensureBinding(ctx, wantBinding, isEnvEditorGrant); err != nil {
			return err
		}
	}

	var existingBindings rbacv1.RoleBindingList
	if err := r.List(ctx, &existingBindings, client.InNamespace(projectNS), client.MatchingLabels{
		v1alpha1.LabelManagedBy: v1alpha1.ManagedByValue,
		labelEnvEditorGrant:     "true",
	}); err != nil {
		return err
	}
	for i := range existingBindings.Items {
		if !desired[existingBindings.Items[i].Name] {
			if err := r.Delete(ctx, &existingBindings.Items[i]); client.IgnoreNotFound(err) != nil {
				return err
			}
		}
	}

	var existingRoles rbacv1.RoleList
	if err := r.List(ctx, &existingRoles, client.InNamespace(projectNS), client.MatchingLabels{
		v1alpha1.LabelManagedBy: v1alpha1.ManagedByValue,
		labelEnvEditorGrant:     "true",
	}); err != nil {
		return err
	}
	for i := range existingRoles.Items {
		if !desired[existingRoles.Items[i].Name] {
			if err := r.Delete(ctx, &existingRoles.Items[i]); client.IgnoreNotFound(err) != nil {
				return err
			}
		}
	}
	return nil
}

func isEnvEditorGrant(obj client.Object) bool {
	labels := obj.GetLabels()
	return labels[v1alpha1.LabelManagedBy] == v1alpha1.ManagedByValue && labels[labelEnvEditorGrant] == "true"
}

func compareSubjects(a, b rbacv1.Subject) int {
	if c := strings.Compare(a.Kind, b.Kind); c != 0 {
		return c
	}
	if c := strings.Compare(a.Namespace, b.Namespace); c != 0 {
		return c
	}
	if c := strings.Compare(a.Name, b.Name); c != 0 {
		return c
	}
	return strings.Compare(a.APIGroup, b.APIGroup)
}

// cleanupLegacyUIBinding removes any operator-managed moonrake-ui RoleBinding
// left behind in a Project or Environment namespace from before user-attributed
// Kubernetes auth.
func (r *AccessReconciler) cleanupLegacyUIBinding(ctx context.Context, namespace string) error {
	var rb rbacv1.RoleBinding
	err := r.Get(ctx, client.ObjectKey{Namespace: namespace, Name: v1alpha1.UIRoleBinding}, &rb)
	if err != nil || rb.Labels[v1alpha1.LabelManagedBy] != v1alpha1.ManagedByValue {
		return client.IgnoreNotFound(err)
	}
	return client.IgnoreNotFound(r.Delete(ctx, &rb))
}

// sourceRoles lists human-created Roles in the Project namespace labelled as
// single-action grants whose rules are strictly virtual plugin execute actions.
func (r *AccessReconciler) sourceRoles(ctx context.Context, namespace string) ([]rbacv1.Role, error) {
	var list rbacv1.RoleList
	if err := r.List(ctx, &list, client.InNamespace(namespace), client.MatchingLabels{
		v1alpha1.LabelActionGrant: "true",
	}); err != nil {
		return nil, err
	}
	var roles []rbacv1.Role
	for i := range list.Items {
		role := &list.Items[i]
		if role.Labels[v1alpha1.LabelManagedBy] == v1alpha1.ManagedByValue || !role.DeletionTimestamp.IsZero() {
			continue
		}
		if !isActionGrantRole(role) {
			r.Recorder.Eventf(role, nil, corev1.EventTypeWarning, "InvalidActionGrant", "Propagate",
				"role %s/%s has rules outside virtual instances/plugin.* execute actions; not propagating", namespace, role.Name)
			continue
		}
		roles = append(roles, *role)
	}
	return roles, nil
}

// isActionGrantRole reports whether role contains at least one rule and every
// rule is a virtual moonrake.io instances/plugin.<plugin>.<action>
// execute rule without wildcards.
func isActionGrantRole(role *rbacv1.Role) bool {
	if len(role.Rules) == 0 {
		return false
	}
	for _, rule := range role.Rules {
		if !isActionGrantRule(rule) {
			return false
		}
	}
	return true
}

func isActionGrantRule(rule rbacv1.PolicyRule) bool {
	if len(rule.NonResourceURLs) > 0 ||
		len(rule.APIGroups) != 1 || rule.APIGroups[0] != v1alpha1.GroupVersion.Group ||
		len(rule.Verbs) != 1 || rule.Verbs[0] != "execute" ||
		len(rule.Resources) == 0 {
		return false
	}
	for _, res := range rule.Resources {
		suffix, ok := strings.CutPrefix(res, actionGrantResourcePrefix)
		if !ok || suffix == "" || strings.Contains(suffix, "*") {
			return false
		}
	}
	return true
}

// sourceBindings lists human-created RoleBindings in the Project namespace that
// grant either a Moonrake access ClusterRole or a valid single-action grant Role.
func (r *AccessReconciler) sourceBindings(ctx context.Context, namespace string, validActionRoles map[string]bool) ([]rbacv1.RoleBinding, error) {
	var list rbacv1.RoleBindingList
	if err := r.List(ctx, &list, client.InNamespace(namespace)); err != nil {
		return nil, err
	}
	return slices.DeleteFunc(list.Items, func(rb rbacv1.RoleBinding) bool {
		if rb.Labels[v1alpha1.LabelManagedBy] == v1alpha1.ManagedByValue || !rb.DeletionTimestamp.IsZero() {
			return true
		}
		if rb.RoleRef.Kind == "ClusterRole" && rb.RoleRef.APIGroup == rbacv1.GroupName &&
			slices.Contains(v1alpha1.AccessRoles, rb.RoleRef.Name) {
			return false
		}
		if rb.Labels[v1alpha1.LabelActionGrant] == "true" &&
			rb.RoleRef.Kind == "Role" && rb.RoleRef.APIGroup == rbacv1.GroupName &&
			validActionRoles[rb.RoleRef.Name] {
			return false
		}
		return true
	}), nil
}

// propagate makes the propagated Roles and RoleBindings in one Environment
// namespace match sourceRoles and sourceBindings.
func (r *AccessReconciler) propagate(ctx context.Context, project, namespace string, sourceRoles []rbacv1.Role, sourceBindings []rbacv1.RoleBinding) error {
	desiredRoles := map[string]bool{}
	conflictedRoles := map[string]bool{}
	for i := range sourceRoles {
		src := &sourceRoles[i]
		labels := projectLabels(project)
		labels[v1alpha1.LabelPropagated] = "true"
		labels[v1alpha1.LabelActionGrant] = "true"
		want := &rbacv1.Role{
			ObjectMeta: metav1.ObjectMeta{
				Name:        propagatedName(src.Name),
				Namespace:   namespace,
				Labels:      labels,
				Annotations: map[string]string{v1alpha1.AnnotationPropagatedFrom: src.Name},
			},
			Rules: src.Rules,
		}
		desiredRoles[want.Name] = true
		conflict, err := r.ensureRole(ctx, want, isPropagated)
		if err != nil {
			return err
		}
		if conflict {
			conflictedRoles[src.Name] = true
			r.Recorder.Eventf(src, nil, corev1.EventTypeWarning, "PropagationConflict", "Propagate",
				"role %s/%s exists and is not managed by Moonrake; not copying this role there", namespace, want.Name)
		}
	}

	desiredBindings := map[string]bool{}
	for i := range sourceBindings {
		src := &sourceBindings[i]
		if src.RoleRef.Kind == "Role" && conflictedRoles[src.RoleRef.Name] {
			r.Recorder.Eventf(src, nil, corev1.EventTypeWarning, "PropagationConflict", "Propagate",
				"role %s/%s exists and is not managed by Moonrake; not copying binding %s there",
				namespace, propagatedName(src.RoleRef.Name), src.Name)
			continue
		}
		labels := projectLabels(project)
		labels[v1alpha1.LabelPropagated] = "true"
		roleRef := src.RoleRef
		if roleRef.Kind == "Role" {
			labels[v1alpha1.LabelActionGrant] = "true"
			roleRef.Name = propagatedName(roleRef.Name)
		}
		want := &rbacv1.RoleBinding{
			ObjectMeta: metav1.ObjectMeta{
				Name:        propagatedName(src.Name),
				Namespace:   namespace,
				Labels:      labels,
				Annotations: map[string]string{v1alpha1.AnnotationPropagatedFrom: src.Name},
			},
			Subjects: src.Subjects,
			RoleRef:  roleRef,
		}
		desiredBindings[want.Name] = true
		conflict, err := r.ensureBinding(ctx, want, isPropagated)
		if err != nil {
			return err
		}
		if conflict {
			r.Recorder.Eventf(src, nil, corev1.EventTypeWarning, "PropagationConflict", "Propagate",
				"rolebinding %s/%s exists and is not managed by Moonrake; not copying this binding there", namespace, want.Name)
		}
	}

	var bindingCopies rbacv1.RoleBindingList
	if err := r.List(ctx, &bindingCopies, client.InNamespace(namespace), client.MatchingLabels{
		v1alpha1.LabelManagedBy:  v1alpha1.ManagedByValue,
		v1alpha1.LabelPropagated: "true",
	}); err != nil {
		return err
	}
	for i := range bindingCopies.Items {
		if !desiredBindings[bindingCopies.Items[i].Name] {
			if err := r.Delete(ctx, &bindingCopies.Items[i]); client.IgnoreNotFound(err) != nil {
				return fmt.Errorf("delete rolebinding %s/%s: %w", namespace, bindingCopies.Items[i].Name, err)
			}
		}
	}

	var roleCopies rbacv1.RoleList
	if err := r.List(ctx, &roleCopies, client.InNamespace(namespace), client.MatchingLabels{
		v1alpha1.LabelManagedBy:  v1alpha1.ManagedByValue,
		v1alpha1.LabelPropagated: "true",
	}); err != nil {
		return err
	}
	for i := range roleCopies.Items {
		if !desiredRoles[roleCopies.Items[i].Name] {
			if err := r.Delete(ctx, &roleCopies.Items[i]); client.IgnoreNotFound(err) != nil {
				return fmt.Errorf("delete role %s/%s: %w", namespace, roleCopies.Items[i].Name, err)
			}
		}
	}
	return nil
}

// ensureRole creates or updates want. A Role with the same name that managed
// rejects is left alone and reported as a conflict.
func (r *AccessReconciler) ensureRole(ctx context.Context, want *rbacv1.Role, managed func(client.Object) bool) (conflict bool, err error) {
	var got rbacv1.Role
	err = r.Get(ctx, client.ObjectKeyFromObject(want), &got)
	switch {
	case apierrors.IsNotFound(err):
		return false, client.IgnoreAlreadyExists(r.Create(ctx, want))
	case err != nil:
		return false, err
	case !managed(&got):
		return true, nil
	}
	if equality.Semantic.DeepEqual(got.Rules, want.Rules) &&
		maps.Equal(got.Labels, want.Labels) && maps.Equal(got.Annotations, want.Annotations) {
		return false, nil
	}
	got.Rules = want.Rules
	got.Labels = want.Labels
	got.Annotations = want.Annotations
	return false, r.Update(ctx, &got)
}

// ensureBinding creates or updates want. A RoleBinding with the same name that
// managed rejects is left alone and reported as a conflict. The roleRef of a
// RoleBinding cannot change, so a changed roleRef recreates it.
func (r *AccessReconciler) ensureBinding(ctx context.Context, want *rbacv1.RoleBinding, managed func(client.Object) bool) (conflict bool, err error) {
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

func isPropagated(obj client.Object) bool {
	labels := obj.GetLabels()
	return labels[v1alpha1.LabelManagedBy] == v1alpha1.ManagedByValue && labels[v1alpha1.LabelPropagated] == "true"
}

// propagatedName is the name of the copy of the Role or RoleBinding source,
// shortened with a hash when it would exceed the 253-character limit.
func propagatedName(source string) string {
	name := propagatedPrefix + source
	if len(name) <= 253 {
		return name
	}
	sum := sha256.Sum256([]byte(source))
	return name[:253-9] + "-" + hex.EncodeToString(sum[:])[:8]
}

// SetupWithManager registers the reconciler. Changes to Roles, RoleBindings or
// namespaces of a Project requeue the Project.
func (r *AccessReconciler) SetupWithManager(mgr ctrl.Manager) error {
	forNamespace := handler.EnqueueRequestsFromMapFunc(
		func(ctx context.Context, obj client.Object) []reconcile.Request {
			var ns corev1.Namespace
			if err := r.Get(ctx, client.ObjectKey{Name: obj.GetNamespace()}, &ns); err != nil {
				return nil
			}
			return projectRequest(ns.Labels)
		})
	return ctrl.NewControllerManagedBy(mgr).
		Named("access").
		For(&v1alpha1.Project{}).
		Watches(&corev1.Namespace{}, handler.EnqueueRequestsFromMapFunc(
			func(_ context.Context, obj client.Object) []reconcile.Request {
				return projectRequest(obj.GetLabels())
			})).
		Watches(&rbacv1.Role{}, forNamespace).
		Watches(&rbacv1.RoleBinding{}, forNamespace).
		Complete(r)
}

func projectRequest(labels map[string]string) []reconcile.Request {
	if labels[v1alpha1.LabelManagedBy] != v1alpha1.ManagedByValue || labels[v1alpha1.LabelProject] == "" {
		return nil
	}
	return []reconcile.Request{{NamespacedName: client.ObjectKey{Name: labels[v1alpha1.LabelProject]}}}
}
