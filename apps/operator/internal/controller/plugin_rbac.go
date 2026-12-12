package controller

import (
	"context"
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
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/controller/controllerutil"

	v1alpha1 "github.com/moonrakeproject/moonrake/apps/operator/api/v1alpha1"
	"github.com/moonrakeproject/moonrake/apps/operator/internal/oci"
)

var (
	pluginActionRoles = []v1alpha1.PluginActionRole{
		v1alpha1.PluginActionRoleViewer,
		v1alpha1.PluginActionRoleDeployer,
		v1alpha1.PluginActionRoleEditor,
		v1alpha1.PluginActionRoleAdmin,
	}

	forbiddenPluginAPIGroups = map[string]bool{
		"rbac.authorization.k8s.io":    true,
		"admissionregistration.k8s.io": true,
		"certificates.k8s.io":          true,
		"authentication.k8s.io":        true,
		"authorization.k8s.io":         true,
		"coordination.k8s.io":          true,
		"apiextensions.k8s.io":         true,
		"apiregistration.k8s.io":       true,
	}

	forbiddenPluginResources = map[string]bool{
		"namespaces":            true,
		"nodes":                 true,
		"serviceaccounts":       true,
		"serviceaccounts/token": true,
		"roles":                 true,
		"rolebindings":          true,
		"clusterroles":          true,
		"clusterrolebindings":   true,
	}

	forbiddenPluginVerbs = map[string]bool{
		"escalate":    true,
		"bind":        true,
		"impersonate": true,
	}
)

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

func pluginRBACObjectName(pluginName string) string {
	return v1alpha1.PluginNamespacePrefix + pluginName
}

func pluginActionClusterRoleName(pluginName string, role v1alpha1.PluginActionRole) string {
	return fmt.Sprintf("%s%s-%s", v1alpha1.PluginNamespacePrefix, pluginName, role)
}

func pluginAggregateRoleLabel(role v1alpha1.PluginActionRole) string {
	return fmt.Sprintf("moonrake.io/aggregate-to-%s", role)
}

func pluginScopeAllowsProject(scope v1alpha1.PluginScope, project string) bool {
	if scope.Type == "" || scope.Type == v1alpha1.PluginScopeCluster {
		return true
	}
	return slices.Contains(scope.Projects, project)
}

// validateGrantablePermissions verifies that every rule stays inside the
// operator's zero-escalate grantable ceiling: no wildcards, no forbidden
// control-plane API groups/resources/verbs, and no core/secrets unless
// allowSecrets is explicitly enabled.
func validateGrantablePermissions(rules []v1alpha1.PluginPolicyRule, allowSecrets bool) error {
	for i, rule := range rules {
		if len(rule.APIGroups) == 0 || len(rule.Resources) == 0 || len(rule.Verbs) == 0 {
			return fmt.Errorf("rule[%d] must specify non-empty apiGroups, resources, and verbs", i)
		}
		for _, g := range rule.APIGroups {
			if strings.Contains(g, "*") {
				return fmt.Errorf("rule[%d] apiGroup %q must not contain wildcard '*'", i, g)
			}
			if forbiddenPluginAPIGroups[g] {
				return fmt.Errorf("rule[%d] apiGroup %q is forbidden for plugin RBAC", i, g)
			}
		}
		for _, res := range rule.Resources {
			if res == "" || strings.Contains(res, "*") {
				return fmt.Errorf("rule[%d] resource %q must not be empty or contain wildcard '*'", i, res)
			}
			if forbiddenPluginResources[res] {
				return fmt.Errorf("rule[%d] resource %q is forbidden for plugin RBAC", i, res)
			}
			if res == "secrets" && slices.Contains(rule.APIGroups, "") && !allowSecrets {
				return fmt.Errorf("rule[%d] core/secrets is not allowed unless explicitly enabled", i)
			}
		}
		for _, v := range rule.Verbs {
			if v == "" || strings.Contains(v, "*") {
				return fmt.Errorf("rule[%d] verb %q must not be empty or contain wildcard '*'", i, v)
			}
			if forbiddenPluginVerbs[v] {
				return fmt.Errorf("rule[%d] verb %q is forbidden for plugin RBAC", i, v)
			}
		}
		for _, rn := range rule.ResourceNames {
			if rn == "" || strings.Contains(rn, "*") {
				return fmt.Errorf("rule[%d] resourceName %q must not be empty or contain wildcard '*'", i, rn)
			}
		}
	}
	return nil
}

// unapprovedPermissions returns every declared rule that is not completely
// covered by approved, using order-independent tuple matching across apiGroups,
// resources, verbs, and resourceNames.
func unapprovedPermissions(declared, approved []v1alpha1.PluginPolicyRule) []v1alpha1.PluginPolicyRule {
	var unapproved []v1alpha1.PluginPolicyRule
	for _, rule := range declared {
		if !isRuleCovered(rule, approved) {
			unapproved = append(unapproved, rule)
		}
	}
	return unapproved
}

func isRuleCovered(declared v1alpha1.PluginPolicyRule, approved []v1alpha1.PluginPolicyRule) bool {
	if len(declared.APIGroups) == 0 || len(declared.Resources) == 0 || len(declared.Verbs) == 0 {
		return false
	}
	resourceNames := declared.ResourceNames
	if len(resourceNames) == 0 {
		resourceNames = []string{""}
	}
	for _, g := range declared.APIGroups {
		for _, res := range declared.Resources {
			for _, v := range declared.Verbs {
				for _, rn := range resourceNames {
					if !isTupleCovered(g, res, v, rn, approved) {
						return false
					}
				}
			}
		}
	}
	return true
}

func isTupleCovered(apiGroup, resource, verb, resourceName string, approved []v1alpha1.PluginPolicyRule) bool {
	for _, rule := range approved {
		if !slices.Contains(rule.APIGroups, apiGroup) {
			continue
		}
		if !slices.Contains(rule.Resources, resource) {
			continue
		}
		if !slices.Contains(rule.Verbs, verb) {
			continue
		}
		if len(rule.ResourceNames) == 0 {
			return true
		}
		if resourceName != "" && slices.Contains(rule.ResourceNames, resourceName) {
			return true
		}
	}
	return false
}

func formatPolicyRules(rules []v1alpha1.PluginPolicyRule) string {
	parts := make([]string, 0, len(rules))
	for _, r := range rules {
		groups := make([]string, 0, len(r.APIGroups))
		for _, g := range r.APIGroups {
			if g == "" {
				groups = append(groups, "core")
			} else {
				groups = append(groups, g)
			}
		}
		s := fmt.Sprintf("groups=[%s] resources=[%s] verbs=[%s]",
			strings.Join(groups, ","),
			strings.Join(r.Resources, ","),
			strings.Join(r.Verbs, ","))
		if len(r.ResourceNames) > 0 {
			s += fmt.Sprintf(" resourceNames=[%s]", strings.Join(r.ResourceNames, ","))
		}
		parts = append(parts, s)
	}
	return strings.Join(parts, "; ")
}

func toRBACPolicyRules(rules []v1alpha1.PluginPolicyRule) []rbacv1.PolicyRule {
	out := make([]rbacv1.PolicyRule, 0, len(rules))
	for _, r := range rules {
		out = append(out, rbacv1.PolicyRule{
			APIGroups:     slices.Clone(r.APIGroups),
			Resources:     slices.Clone(r.Resources),
			Verbs:         slices.Clone(r.Verbs),
			ResourceNames: slices.Clone(r.ResourceNames),
		})
	}
	return out
}

func (r *PluginReconciler) reconcileActionClusterRoles(
	ctx context.Context,
	plugin *v1alpha1.Plugin,
	actions []oci.ActionManifest,
) error {
	byRole := make(map[v1alpha1.PluginActionRole][]string, len(pluginActionRoles))
	for _, a := range actions {
		role := a.Role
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

func (r *PluginReconciler) reconcileEnvironmentRBAC(ctx context.Context, plugin *v1alpha1.Plugin) error {
	desiredNamespaces := map[string]bool{}
	if len(plugin.Spec.ApprovedPermissions) > 0 {
		var namespaces corev1.NamespaceList
		if err := r.List(ctx, &namespaces, client.MatchingLabels{
			v1alpha1.LabelManagedBy: v1alpha1.ManagedByValue,
		}); err != nil {
			return fmt.Errorf("list namespaces: %w", err)
		}

		rules := toRBACPolicyRules(plugin.Spec.ApprovedPermissions)
		rbacName := pluginRBACObjectName(plugin.Name)
		labels := pluginLabels(plugin.Name)
		pluginNS := v1alpha1.PluginNamespace(plugin.Name)
		saName := pluginServiceAccountName(plugin.Name)

		for i := range namespaces.Items {
			ns := &namespaces.Items[i]
			if !ns.DeletionTimestamp.IsZero() {
				continue
			}
			envKey, ok := environmentForNamespace(ns)
			if !ok {
				continue
			}
			if !pluginScopeAllowsProject(plugin.Spec.Scope, envKey.Namespace) {
				continue
			}

			desiredNamespaces[ns.Name] = true
			role := &rbacv1.Role{
				ObjectMeta: metav1.ObjectMeta{
					Name:      rbacName,
					Namespace: ns.Name,
					Labels:    maps.Clone(labels),
				},
				Rules: rules,
			}
			if err := r.ensurePluginRole(ctx, role, plugin.Name); err != nil {
				return fmt.Errorf("reconcile role %s/%s: %w", ns.Name, rbacName, err)
			}

			rb := &rbacv1.RoleBinding{
				ObjectMeta: metav1.ObjectMeta{
					Name:      rbacName,
					Namespace: ns.Name,
					Labels:    maps.Clone(labels),
				},
				RoleRef: rbacv1.RoleRef{
					APIGroup: rbacv1.GroupName,
					Kind:     "Role",
					Name:     rbacName,
				},
				Subjects: []rbacv1.Subject{{
					Kind:      rbacv1.ServiceAccountKind,
					Name:      saName,
					Namespace: pluginNS,
				}},
			}
			if err := r.ensurePluginRoleBinding(ctx, rb, plugin.Name); err != nil {
				return fmt.Errorf("reconcile rolebinding %s/%s: %w", ns.Name, rbacName, err)
			}
		}
	}

	return r.cleanupStaleEnvironmentRBAC(ctx, plugin.Name, desiredNamespaces)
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

func (r *PluginReconciler) cleanupStaleEnvironmentRBAC(
	ctx context.Context,
	pluginName string,
	desiredNamespaces map[string]bool,
) error {
	selector := client.MatchingLabels(pluginLabels(pluginName))
	pluginNS := v1alpha1.PluginNamespace(pluginName)
	envRBACName := pluginRBACObjectName(pluginName)

	var bindings rbacv1.RoleBindingList
	if err := r.List(ctx, &bindings, selector); err != nil {
		return fmt.Errorf("list plugin rolebindings: %w", err)
	}
	for i := range bindings.Items {
		rb := &bindings.Items[i]
		if rb.Namespace == pluginNS || rb.Name != envRBACName {
			continue
		}
		if !desiredNamespaces[rb.Namespace] {
			if err := r.Delete(ctx, rb); client.IgnoreNotFound(err) != nil {
				return fmt.Errorf("delete rolebinding %s/%s: %w", rb.Namespace, rb.Name, err)
			}
		}
	}

	var roles rbacv1.RoleList
	if err := r.List(ctx, &roles, selector); err != nil {
		return fmt.Errorf("list plugin roles: %w", err)
	}
	for i := range roles.Items {
		role := &roles.Items[i]
		if role.Namespace == pluginNS || role.Name != envRBACName {
			continue
		}
		if !desiredNamespaces[role.Namespace] {
			if err := r.Delete(ctx, role); client.IgnoreNotFound(err) != nil {
				return fmt.Errorf("delete role %s/%s: %w", role.Namespace, role.Name, err)
			}
		}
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
