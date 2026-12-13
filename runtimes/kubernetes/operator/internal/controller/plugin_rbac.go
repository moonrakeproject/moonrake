package controller

import (
	"context"
	"fmt"
	"maps"
	"slices"
	"strings"

	rbacv1 "k8s.io/api/rbac/v1"
	"k8s.io/apimachinery/pkg/api/equality"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/controller/controllerutil"

	"github.com/moonrakeproject/moonrake/packages/core/oci"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
	v1alpha1 "github.com/moonrakeproject/moonrake/state/crd/api/v1alpha1"
)

var pluginActionRoles = []v1alpha1.PluginActionRole{
	v1alpha1.PluginActionRoleViewer,
	v1alpha1.PluginActionRoleDeployer,
	v1alpha1.PluginActionRoleEditor,
	v1alpha1.PluginActionRoleAdmin,
}

const (
	// PluginUITokenRBACName is the Role and RoleBinding name in
	// moonrake-plugin-<name> granting the UI ServiceAccount get-only access to
	// the moonrake-plugin-token Secret.
	PluginUITokenRBACName = "moonrake-ui-plugin-token"
	// OutputsUIRBACPrefix prefixes the Role and RoleBinding name in an
	// Environment namespace granting the UI ServiceAccount get-only access to
	// a component's <instance>-outputs Secret.
	OutputsUIRBACPrefix = "moonrake-ui-outputs-"

	defaultUIServiceAccountName = "moonrake-ui"
)

// OutputsUIRBACName returns the Role and RoleBinding name granting the UI
// ServiceAccount get-only access to <instanceName>-outputs.
func OutputsUIRBACName(instanceName string) string {
	return OutputsUIRBACPrefix + instanceName
}

func effectiveUIServiceAccount(sa types.NamespacedName, operatorNamespace string) types.NamespacedName {
	opNS := operatorNamespace
	if opNS == "" {
		opNS = "moonrake"
	}
	ns := sa.Namespace
	if ns == "" {
		ns = opNS
	}
	name := sa.Name
	if name == "" {
		name = defaultUIServiceAccountName
	}
	return types.NamespacedName{Namespace: ns, Name: name}
}

func pluginLabels(pluginName string) map[string]string {
	return map[string]string{
		v1alpha1.LabelManagedBy: v1alpha1.ManagedByValue,
		v1alpha1.LabelPlugin:    pluginName,
	}
}

func pluginServiceAccountName(pluginName string) string {
	return "plugin-" + pluginName
}

func pluginActionClusterRoleName(pluginName string, role v1alpha1.PluginActionRole) string {
	return fmt.Sprintf("%s%s-%s", v1alpha1.PluginNamespacePrefix, pluginName, role)
}

func pluginAggregateRoleLabel(role v1alpha1.PluginActionRole) string {
	return fmt.Sprintf("moonrake.io/aggregate-to-%s", role)
}

func pluginScopeAllowsProject(scope v1alpha1.PluginScope, project string) bool {
	switch scope.Type {
	case "", v1alpha1.PluginScopeCluster:
		return true
	case v1alpha1.PluginScopeProjects:
		return slices.Contains(scope.Projects, project)
	default:
		return false
	}
}

// validateCapabilities checks that every capability is a known Moonrake
// platform capability.
func validateCapabilities(caps []v1alpha1.PluginCapability) error {
	for i, c := range caps {
		if !oci.IsValidCapability(spec.PluginCapability(c)) {
			return fmt.Errorf("approvedCapabilities[%d] %q is not a supported plugin capability", i, c)
		}
	}
	return nil
}

// unapprovedCapabilities returns every declared capability not present in
// approved (order-independent).
func unapprovedCapabilities(declared, approved []v1alpha1.PluginCapability) []v1alpha1.PluginCapability {
	var unapproved []v1alpha1.PluginCapability
	for _, c := range declared {
		if !slices.Contains(approved, c) {
			unapproved = append(unapproved, c)
		}
	}
	return unapproved
}

func formatCapabilities(caps []v1alpha1.PluginCapability) string {
	parts := make([]string, 0, len(caps))
	for _, c := range caps {
		parts = append(parts, string(c))
	}
	slices.Sort(parts)
	return strings.Join(parts, ", ")
}

func (r *PluginReconciler) reconcileActionClusterRoles(
	ctx context.Context,
	plugin *v1alpha1.Plugin,
	actions []oci.ActionManifest,
) error {
	byRole := make(map[v1alpha1.PluginActionRole][]string, len(pluginActionRoles))
	for _, a := range actions {
		role := v1alpha1.PluginActionRole(a.Role)
		if role == "" {
			role = v1alpha1.PluginActionRoleAdmin
		}
		res := fmt.Sprintf("instances/plugin.%s.%s", plugin.Name, a.ID)
		byRole[role] = append(byRole[role], res)
	}

	for _, role := range pluginActionRoles {
		name := pluginActionClusterRoleName(plugin.Name, role)
		resources := byRole[role]
		if len(resources) == 0 {
			if err := r.deleteManagedClusterRole(ctx, name, plugin.Name); err != nil {
				return err
			}
			continue
		}
		slices.Sort(resources)
		resources = slices.Compact(resources)

		labels := pluginLabels(plugin.Name)
		labels[pluginAggregateRoleLabel(role)] = "true"
		want := &rbacv1.ClusterRole{
			ObjectMeta: metav1.ObjectMeta{
				Name:   name,
				Labels: labels,
			},
			Rules: []rbacv1.PolicyRule{{
				APIGroups: []string{v1alpha1.GroupVersion.Group},
				Resources: resources,
				Verbs:     []string{"execute"},
			}},
		}
		if err := controllerutil.SetControllerReference(plugin, want, r.Scheme()); err != nil {
			return fmt.Errorf("set owner reference on clusterrole %q: %w", name, err)
		}
		if err := r.ensureClusterRole(ctx, want, plugin.Name); err != nil {
			return err
		}
	}
	return nil
}

func (r *PluginReconciler) ensureClusterRole(ctx context.Context, want *rbacv1.ClusterRole, pluginName string) error {
	var got rbacv1.ClusterRole
	err := r.Get(ctx, client.ObjectKeyFromObject(want), &got)
	switch {
	case apierrors.IsNotFound(err):
		return client.IgnoreAlreadyExists(r.Create(ctx, want))
	case err != nil:
		return err
	case !isPluginManaged(&got, pluginName):
		return fmt.Errorf("clusterrole %q exists and is not managed by plugin %q", want.Name, pluginName)
	}
	if equality.Semantic.DeepEqual(got.Rules, want.Rules) &&
		maps.Equal(got.Labels, want.Labels) &&
		equality.Semantic.DeepEqual(got.OwnerReferences, want.OwnerReferences) {
		return nil
	}
	got.Rules = want.Rules
	got.Labels = want.Labels
	got.OwnerReferences = want.OwnerReferences
	return r.Update(ctx, &got)
}

func (r *PluginReconciler) deleteManagedClusterRole(ctx context.Context, name, pluginName string) error {
	var got rbacv1.ClusterRole
	err := r.Get(ctx, client.ObjectKey{Name: name}, &got)
	if err != nil {
		return client.IgnoreNotFound(err)
	}
	if !isPluginManaged(&got, pluginName) {
		return nil
	}
	return client.IgnoreNotFound(r.Delete(ctx, &got))
}

func (r *PluginReconciler) deleteActionClusterRoles(ctx context.Context, pluginName string) error {
	var list rbacv1.ClusterRoleList
	if err := r.List(ctx, &list, client.MatchingLabels(pluginLabels(pluginName))); err != nil {
		return fmt.Errorf("list plugin clusterroles: %w", err)
	}
	for i := range list.Items {
		if err := r.Delete(ctx, &list.Items[i]); client.IgnoreNotFound(err) != nil {
			return fmt.Errorf("delete clusterrole %q: %w", list.Items[i].Name, err)
		}
	}
	return nil
}

func (r *PluginReconciler) reconcilePluginUITokenRBAC(ctx context.Context, pluginName, pluginNS string) error {
	uiSA := effectiveUIServiceAccount(r.UIServiceAccount, r.OperatorNamespace)
	labels := pluginLabels(pluginName)

	role := &rbacv1.Role{
		ObjectMeta: metav1.ObjectMeta{
			Name:      PluginUITokenRBACName,
			Namespace: pluginNS,
			Labels:    maps.Clone(labels),
		},
		Rules: []rbacv1.PolicyRule{{
			APIGroups:     []string{""},
			Resources:     []string{"secrets"},
			ResourceNames: []string{PluginTokenSecretName},
			Verbs:         []string{"get"},
		}},
	}
	if err := r.ensurePluginRole(ctx, role, pluginName); err != nil {
		return fmt.Errorf("reconcile ui token role %s/%s: %w", pluginNS, PluginUITokenRBACName, err)
	}

	rb := &rbacv1.RoleBinding{
		ObjectMeta: metav1.ObjectMeta{
			Name:      PluginUITokenRBACName,
			Namespace: pluginNS,
			Labels:    maps.Clone(labels),
		},
		RoleRef: rbacv1.RoleRef{
			APIGroup: rbacv1.GroupName,
			Kind:     "Role",
			Name:     PluginUITokenRBACName,
		},
		Subjects: []rbacv1.Subject{{
			Kind:      rbacv1.ServiceAccountKind,
			Name:      uiSA.Name,
			Namespace: uiSA.Namespace,
		}},
	}
	if err := r.ensurePluginRoleBinding(ctx, rb, pluginName); err != nil {
		return fmt.Errorf("reconcile ui token rolebinding %s/%s: %w", pluginNS, PluginUITokenRBACName, err)
	}
	return nil
}

func (r *PluginReconciler) deletePluginUITokenRBAC(ctx context.Context, pluginName, pluginNS string) error {
	var rb rbacv1.RoleBinding
	if err := r.Get(ctx, client.ObjectKey{Namespace: pluginNS, Name: PluginUITokenRBACName}, &rb); err == nil {
		if isPluginManaged(&rb, pluginName) {
			if err := client.IgnoreNotFound(r.Delete(ctx, &rb)); err != nil {
				return fmt.Errorf("delete ui token rolebinding %s/%s: %w", pluginNS, PluginUITokenRBACName, err)
			}
		}
	} else if !apierrors.IsNotFound(err) {
		return fmt.Errorf("get ui token rolebinding %s/%s: %w", pluginNS, PluginUITokenRBACName, err)
	}

	var role rbacv1.Role
	if err := r.Get(ctx, client.ObjectKey{Namespace: pluginNS, Name: PluginUITokenRBACName}, &role); err == nil {
		if isPluginManaged(&role, pluginName) {
			if err := client.IgnoreNotFound(r.Delete(ctx, &role)); err != nil {
				return fmt.Errorf("delete ui token role %s/%s: %w", pluginNS, PluginUITokenRBACName, err)
			}
		}
	} else if !apierrors.IsNotFound(err) {
		return fmt.Errorf("get ui token role %s/%s: %w", pluginNS, PluginUITokenRBACName, err)
	}
	return nil
}

func (r *PluginReconciler) ensurePluginRole(ctx context.Context, want *rbacv1.Role, pluginName string) error {
	var got rbacv1.Role
	err := r.Get(ctx, client.ObjectKeyFromObject(want), &got)
	switch {
	case apierrors.IsNotFound(err):
		return client.IgnoreAlreadyExists(r.Create(ctx, want))
	case err != nil:
		return err
	case !isPluginManaged(&got, pluginName):
		return fmt.Errorf("role %s/%s exists and is not managed by plugin %q", want.Namespace, want.Name, pluginName)
	}
	if equality.Semantic.DeepEqual(got.Rules, want.Rules) && maps.Equal(got.Labels, want.Labels) {
		return nil
	}
	got.Rules = want.Rules
	got.Labels = want.Labels
	return r.Update(ctx, &got)
}

func (r *PluginReconciler) ensurePluginRoleBinding(ctx context.Context, want *rbacv1.RoleBinding, pluginName string) error {
	var got rbacv1.RoleBinding
	err := r.Get(ctx, client.ObjectKeyFromObject(want), &got)
	switch {
	case apierrors.IsNotFound(err):
		return client.IgnoreAlreadyExists(r.Create(ctx, want))
	case err != nil:
		return err
	case !isPluginManaged(&got, pluginName):
		return fmt.Errorf("rolebinding %s/%s exists and is not managed by plugin %q", want.Namespace, want.Name, pluginName)
	case got.RoleRef != want.RoleRef:
		if err := r.Delete(ctx, &got); client.IgnoreNotFound(err) != nil {
			return err
		}
		return client.IgnoreAlreadyExists(r.Create(ctx, want))
	}
	if equality.Semantic.DeepEqual(got.Subjects, want.Subjects) && maps.Equal(got.Labels, want.Labels) {
		return nil
	}
	got.Subjects = want.Subjects
	got.Labels = want.Labels
	return r.Update(ctx, &got)
}

func isPluginManaged(obj client.Object, pluginName string) bool {
	l := obj.GetLabels()
	return l[v1alpha1.LabelManagedBy] == v1alpha1.ManagedByValue && l[v1alpha1.LabelPlugin] == pluginName
}
