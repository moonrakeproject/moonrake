package controller_test

import (
	"context"
	"fmt"
	"slices"
	"testing"

	rbacv1 "k8s.io/api/rbac/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"sigs.k8s.io/controller-runtime/pkg/client"

	v1alpha1 "github.com/moonrakeproject/moonrake/apps/operator/api/v1alpha1"
)

func TestAccessDoesNotBindUIServiceAccount(t *testing.T) {
	newProject(t, "uib", "staging")

	// Wait for the access controller to reconcile this project.
	create(t, userBinding("uib", "marker", v1alpha1.RoleViewer, "oidc:marker@example.com"))
	eventually(t, propagated("uib-staging", "marker", v1alpha1.RoleViewer, "oidc:marker@example.com"))

	for _, ns := range []string{"uib", "uib-staging"} {
		if _, err := roleBinding(ns, v1alpha1.UIRoleBinding); !apierrors.IsNotFound(err) {
			t.Fatalf("%s: unexpected %s rolebinding: %v", ns, v1alpha1.UIRoleBinding, err)
		}
	}

	// Legacy operator-managed moonrake-ui bindings are cleaned up on reconcile.
	legacy := &rbacv1.RoleBinding{
		ObjectMeta: metav1.ObjectMeta{
			Namespace: "uib-staging",
			Name:      v1alpha1.UIRoleBinding,
			Labels:    map[string]string{v1alpha1.LabelManagedBy: v1alpha1.ManagedByValue},
		},
		Subjects: []rbacv1.Subject{{
			Kind:      rbacv1.ServiceAccountKind,
			Name:      testOptions.UIServiceAccount.Name,
			Namespace: testOptions.UIServiceAccount.Namespace,
		}},
		RoleRef: rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "ClusterRole", Name: "moonrake-viewer"},
	}
	create(t, legacy)
	eventually(t, func() error {
		if _, err := roleBinding("uib-staging", v1alpha1.UIRoleBinding); !apierrors.IsNotFound(err) {
			return fmt.Errorf("legacy %s binding still exists: %w", v1alpha1.UIRoleBinding, err)
		}
		return nil
	})

	// Unmanaged bindings with the same name are left alone.
	unmanaged := userBinding("uib", v1alpha1.UIRoleBinding, v1alpha1.RoleViewer, "oidc:keep@example.com")
	create(t, unmanaged)
	create(t, userBinding("uib", "marker2", v1alpha1.RoleViewer, "oidc:marker2@example.com"))
	eventually(t, propagated("uib-staging", "marker2", v1alpha1.RoleViewer, "oidc:marker2@example.com"))
	if _, err := roleBinding("uib", v1alpha1.UIRoleBinding); err != nil {
		t.Fatalf("unmanaged %s binding was removed: %v", v1alpha1.UIRoleBinding, err)
	}
}

func TestAccessPropagation(t *testing.T) {
	newProject(t, "acc", "staging")
	editor := userBinding("acc", "alice", v1alpha1.RoleEditor, "oidc:alice@example.com")
	create(t, editor)

	t.Run("project binding is copied into environment namespaces", func(t *testing.T) {
		eventually(t, propagated("acc-staging", "alice", v1alpha1.RoleEditor, "oidc:alice@example.com"))
	})

	t.Run("new environments get the copy", func(t *testing.T) {
		newEnvironment(t, "dev", "acc")
		eventually(t, propagated("acc-dev", "alice", v1alpha1.RoleEditor, "oidc:alice@example.com"))
	})

	t.Run("other roles are not copied", func(t *testing.T) {
		create(t, userBinding("acc", "builtin", "admin", "dave"))
		role := userBinding("acc", "local", "some-role", "erin")
		role.RoleRef.Kind = "Role"
		create(t, role)
		// Trigger a reconcile and wait for it to have run.
		create(t, userBinding("acc", "marker", v1alpha1.RoleViewer, "frank"))
		eventually(t, propagated("acc-staging", "marker", v1alpha1.RoleViewer, "frank"))
		for _, name := range []string{"builtin", "local"} {
			if _, err := roleBinding("acc-staging", "moonrake-project-"+name); !apierrors.IsNotFound(err) {
				t.Errorf("%s was copied: %v", name, err)
			}
		}
	})

	t.Run("environment bindings are left alone", func(t *testing.T) {
		local := userBinding("acc-staging", "bob", v1alpha1.RoleViewer, "oidc:bob@example.com")
		create(t, local)
		touch(t, editor)
		eventually(t, propagated("acc-staging", "alice", v1alpha1.RoleEditor, "oidc:alice@example.com"))
		if _, err := roleBinding("acc-staging", "bob"); err != nil {
			t.Fatalf("environment binding removed: %v", err)
		}
	})

	t.Run("unmanaged binding with the same name is not overwritten", func(t *testing.T) {
		create(t, userBinding("acc-staging", "moonrake-project-carol", v1alpha1.RoleViewer, "mallory"))
		create(t, userBinding("acc", "carol", v1alpha1.RoleAdmin, "oidc:carol@example.com"))
		eventually(t, propagated("acc-dev", "carol", v1alpha1.RoleAdmin, "oidc:carol@example.com"))
		rb, err := roleBinding("acc-staging", "moonrake-project-carol")
		if err != nil {
			t.Fatal(err)
		}
		if rb.RoleRef.Name != v1alpha1.RoleViewer || rb.Subjects[0].Name != "mallory" {
			t.Errorf("unmanaged binding was changed: %+v %+v", rb.RoleRef, rb.Subjects)
		}
	})

	t.Run("role change recreates the copy", func(t *testing.T) {
		if err := k8s.Delete(t.Context(), editor); err != nil {
			t.Fatal(err)
		}
		viewer := userBinding("acc", "alice", v1alpha1.RoleViewer, "oidc:alice@example.com")
		create(t, viewer)
		eventually(t, propagated("acc-staging", "alice", v1alpha1.RoleViewer, "oidc:alice@example.com"))
		editor = viewer
	})

	t.Run("deleting the source removes the copies", func(t *testing.T) {
		if err := k8s.Delete(t.Context(), editor); err != nil {
			t.Fatal(err)
		}
		for _, ns := range []string{"acc-staging", "acc-dev"} {
			eventually(t, func() error {
				if _, err := roleBinding(ns, "moonrake-project-alice"); !apierrors.IsNotFound(err) {
					return fmt.Errorf("copy in %s still exists: %w", ns, err)
				}
				return nil
			})
		}
	})
}

func TestAccessActionGrantPropagation(t *testing.T) {
	newProject(t, "act", "staging")

	grantRole := actionGrantRole("act", "grant-backup", "serviceinstances/plugin.postgres.backup")
	create(t, grantRole)
	grantBinding := actionGrantBinding("act", "grant-backup-alice", "grant-backup", "oidc:alice@example.com")
	create(t, grantBinding)

	t.Run("action-grant role and binding are copied into environment namespaces", func(t *testing.T) {
		eventually(t, propagatedRole("act-staging", "grant-backup", "serviceinstances/plugin.postgres.backup"))
		eventually(t, propagatedActionBinding("act-staging", "grant-backup-alice", "grant-backup", "oidc:alice@example.com"))
	})

	t.Run("new environments receive action-grant copies", func(t *testing.T) {
		newEnvironment(t, "dev", "act")
		eventually(t, propagatedRole("act-dev", "grant-backup", "serviceinstances/plugin.postgres.backup"))
		eventually(t, propagatedActionBinding("act-dev", "grant-backup-alice", "grant-backup", "oidc:alice@example.com"))
	})

	t.Run("updating the source action-grant role updates copies", func(t *testing.T) {
		var latest rbacv1.Role
		if err := k8s.Get(t.Context(), client.ObjectKeyFromObject(grantRole), &latest); err != nil {
			t.Fatal(err)
		}
		latest.Rules = []rbacv1.PolicyRule{{
			APIGroups: []string{v1alpha1.GroupVersion.Group},
			Resources: []string{"serviceinstances/plugin.postgres.backup", "serviceinstances/plugin.postgres.restore"},
			Verbs:     []string{"execute"},
		}}
		if err := k8s.Update(t.Context(), &latest); err != nil {
			t.Fatal(err)
		}
		for _, ns := range []string{"act-staging", "act-dev"} {
			eventually(t, propagatedRole(ns, "grant-backup",
				"serviceinstances/plugin.postgres.backup", "serviceinstances/plugin.postgres.restore"))
		}
	})

	t.Run("disallowed rules and unlabelled objects are not copied", func(t *testing.T) {
		// Role granting secrets access, even with action-grant label.
		secretRole := &rbacv1.Role{
			ObjectMeta: metav1.ObjectMeta{
				Namespace: "act",
				Name:      "bad-secrets",
				Labels:    map[string]string{v1alpha1.LabelActionGrant: "true"},
			},
			Rules: []rbacv1.PolicyRule{{APIGroups: []string{""}, Resources: []string{"secrets"}, Verbs: []string{"get"}}},
		}
		create(t, secretRole)
		create(t, actionGrantBinding("act", "bad-secrets-rb", "bad-secrets", "oidc:mallory@example.com"))

		// Role with wildcard plugin resource.
		wildcardRole := actionGrantRole("act", "bad-wildcard", "serviceinstances/plugin.*")
		create(t, wildcardRole)
		create(t, actionGrantBinding("act", "bad-wildcard-rb", "bad-wildcard", "oidc:mallory@example.com"))

		// Role with non-execute verb.
		verbRole := &rbacv1.Role{
			ObjectMeta: metav1.ObjectMeta{
				Namespace: "act",
				Name:      "bad-verb",
				Labels:    map[string]string{v1alpha1.LabelActionGrant: "true"},
			},
			Rules: []rbacv1.PolicyRule{{
				APIGroups: []string{v1alpha1.GroupVersion.Group},
				Resources: []string{"serviceinstances/plugin.postgres.backup"},
				Verbs:     []string{"update"},
			}},
		}
		create(t, verbRole)
		create(t, actionGrantBinding("act", "bad-verb-rb", "bad-verb", "oidc:mallory@example.com"))

		// Unlabelled Role with valid rule.
		unlabelledRole := actionGrantRole("act", "no-label-role", "serviceinstances/plugin.postgres.backup")
		unlabelledRole.Labels = nil
		create(t, unlabelledRole)
		create(t, actionGrantBinding("act", "no-label-role-rb", "no-label-role", "oidc:erin@example.com"))

		// Unlabelled RoleBinding pointing at a valid action-grant Role.
		unlabelledBinding := actionGrantBinding("act", "no-label-rb", "grant-backup", "oidc:erin@example.com")
		unlabelledBinding.Labels = nil
		create(t, unlabelledBinding)

		// Trigger reconcile and wait for a marker binding to propagate.
		create(t, userBinding("act", "marker", v1alpha1.RoleViewer, "oidc:marker@example.com"))
		eventually(t, propagated("act-staging", "marker", v1alpha1.RoleViewer, "oidc:marker@example.com"))

		for _, name := range []string{"bad-secrets", "bad-wildcard", "bad-verb", "no-label-role"} {
			if _, err := role("act-staging", "moonrake-project-"+name); !apierrors.IsNotFound(err) {
				t.Errorf("role %s was copied: %v", name, err)
			}
		}
		for _, name := range []string{"bad-secrets-rb", "bad-wildcard-rb", "bad-verb-rb", "no-label-role-rb", "no-label-rb"} {
			if _, err := roleBinding("act-staging", "moonrake-project-"+name); !apierrors.IsNotFound(err) {
				t.Errorf("rolebinding %s was copied: %v", name, err)
			}
		}
	})

	t.Run("unmanaged role blocks overwriting and binding propagation", func(t *testing.T) {
		unmanaged := &rbacv1.Role{
			ObjectMeta: metav1.ObjectMeta{Namespace: "act-staging", Name: "moonrake-project-grant-conflict"},
			Rules:      []rbacv1.PolicyRule{{APIGroups: []string{""}, Resources: []string{"configmaps"}, Verbs: []string{"get"}}},
		}
		create(t, unmanaged)

		create(t, actionGrantRole("act", "grant-conflict", "serviceinstances/plugin.redis.flush"))
		create(t, actionGrantBinding("act", "grant-conflict-bob", "grant-conflict", "oidc:bob@example.com"))

		// Wait until the non-conflicting environment receives both copies.
		eventually(t, propagatedRole("act-dev", "grant-conflict", "serviceinstances/plugin.redis.flush"))
		eventually(t, propagatedActionBinding("act-dev", "grant-conflict-bob", "grant-conflict", "oidc:bob@example.com"))

		got, err := role("act-staging", "moonrake-project-grant-conflict")
		if err != nil {
			t.Fatal(err)
		}
		if len(got.Rules) != 1 || !slices.Equal(got.Rules[0].Resources, []string{"configmaps"}) {
			t.Errorf("unmanaged role was modified: %+v", got.Rules)
		}
		if _, err := roleBinding("act-staging", "moonrake-project-grant-conflict-bob"); !apierrors.IsNotFound(err) {
			t.Errorf("binding was propagated against a conflicted role: %v", err)
		}
	})

	t.Run("environment action-grants are left alone", func(t *testing.T) {
		create(t, actionGrantRole("act-staging", "local-grant", "serviceinstances/plugin.postgres.backup"))
		create(t, actionGrantBinding("act-staging", "local-grant-dave", "local-grant", "oidc:dave@example.com"))
		touch(t, grantBinding)
		eventually(t, propagatedActionBinding("act-staging", "grant-backup-alice", "grant-backup", "oidc:alice@example.com"))
		if _, err := role("act-staging", "local-grant"); err != nil {
			t.Fatalf("environment action-grant role removed: %v", err)
		}
		if _, err := roleBinding("act-staging", "local-grant-dave"); err != nil {
			t.Fatalf("environment action-grant binding removed: %v", err)
		}
	})

	t.Run("deleting sources cleans up propagated copies", func(t *testing.T) {
		if err := k8s.Delete(t.Context(), grantBinding); err != nil {
			t.Fatal(err)
		}
		for _, ns := range []string{"act-staging", "act-dev"} {
			eventually(t, func() error {
				if _, err := roleBinding(ns, "moonrake-project-grant-backup-alice"); !apierrors.IsNotFound(err) {
					return fmt.Errorf("binding copy in %s still exists: %w", ns, err)
				}
				return nil
			})
			if _, err := role(ns, "moonrake-project-grant-backup"); err != nil {
				t.Errorf("role copy in %s was deleted prematurely: %v", ns, err)
			}
		}

		if err := k8s.Delete(t.Context(), grantRole); err != nil {
			t.Fatal(err)
		}
		for _, ns := range []string{"act-staging", "act-dev"} {
			eventually(t, func() error {
				if _, err := role(ns, "moonrake-project-grant-backup"); !apierrors.IsNotFound(err) {
					return fmt.Errorf("role copy in %s still exists: %w", ns, err)
				}
				return nil
			})
		}
	})
}

func userBinding(namespace, name, clusterRole, user string) *rbacv1.RoleBinding {
	return &rbacv1.RoleBinding{
		ObjectMeta: metav1.ObjectMeta{Namespace: namespace, Name: name},
		Subjects:   []rbacv1.Subject{{Kind: rbacv1.UserKind, APIGroup: rbacv1.GroupName, Name: user}},
		RoleRef:    rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "ClusterRole", Name: clusterRole},
	}
}

func actionGrantRole(namespace, name string, resources ...string) *rbacv1.Role {
	return &rbacv1.Role{
		ObjectMeta: metav1.ObjectMeta{
			Namespace: namespace,
			Name:      name,
			Labels:    map[string]string{v1alpha1.LabelActionGrant: "true"},
		},
		Rules: []rbacv1.PolicyRule{{
			APIGroups: []string{v1alpha1.GroupVersion.Group},
			Resources: resources,
			Verbs:     []string{"execute"},
		}},
	}
}

func actionGrantBinding(namespace, name, roleName, user string) *rbacv1.RoleBinding {
	return &rbacv1.RoleBinding{
		ObjectMeta: metav1.ObjectMeta{
			Namespace: namespace,
			Name:      name,
			Labels:    map[string]string{v1alpha1.LabelActionGrant: "true"},
		},
		Subjects: []rbacv1.Subject{{Kind: rbacv1.UserKind, APIGroup: rbacv1.GroupName, Name: user}},
		RoleRef:  rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "Role", Name: roleName},
	}
}

func role(namespace, name string) (*rbacv1.Role, error) {
	var r rbacv1.Role
	err := k8s.Get(context.Background(), client.ObjectKey{Namespace: namespace, Name: name}, &r)
	return &r, err
}

func roleBinding(namespace, name string) (*rbacv1.RoleBinding, error) {
	var rb rbacv1.RoleBinding
	err := k8s.Get(context.Background(), client.ObjectKey{Namespace: namespace, Name: name}, &rb)
	return &rb, err
}

func propagated(namespace, source, clusterRole, user string) func() error {
	return func() error {
		rb, err := roleBinding(namespace, "moonrake-project-"+source)
		if err != nil {
			return err
		}
		if rb.RoleRef.Name != clusterRole || len(rb.Subjects) != 1 || rb.Subjects[0].Name != user {
			return fmt.Errorf("copy of %s in %s: roleRef %+v subjects %+v", source, namespace, rb.RoleRef, rb.Subjects)
		}
		if rb.Labels[v1alpha1.LabelPropagated] != "true" || rb.Annotations[v1alpha1.AnnotationPropagatedFrom] != source {
			return fmt.Errorf("copy of %s in %s: labels %v annotations %v", source, namespace, rb.Labels, rb.Annotations)
		}
		return nil
	}
}

func propagatedRole(namespace, source string, wantResources ...string) func() error {
	return func() error {
		r, err := role(namespace, "moonrake-project-"+source)
		if err != nil {
			return err
		}
		if r.Labels[v1alpha1.LabelPropagated] != "true" ||
			r.Labels[v1alpha1.LabelActionGrant] != "true" ||
			r.Annotations[v1alpha1.AnnotationPropagatedFrom] != source {
			return fmt.Errorf("copy of role %s in %s: labels %v annotations %v", source, namespace, r.Labels, r.Annotations)
		}
		if len(r.Rules) != 1 || !slices.Equal(r.Rules[0].Resources, wantResources) || !slices.Equal(r.Rules[0].Verbs, []string{"execute"}) {
			return fmt.Errorf("copy of role %s in %s: rules %+v", source, namespace, r.Rules)
		}
		return nil
	}
}

func propagatedActionBinding(namespace, source, sourceRole, user string) func() error {
	return func() error {
		rb, err := roleBinding(namespace, "moonrake-project-"+source)
		if err != nil {
			return err
		}
		wantRef := rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "Role", Name: "moonrake-project-" + sourceRole}
		if rb.RoleRef != wantRef || len(rb.Subjects) != 1 || rb.Subjects[0].Name != user {
			return fmt.Errorf("copy of %s in %s: roleRef %+v subjects %+v", source, namespace, rb.RoleRef, rb.Subjects)
		}
		if rb.Labels[v1alpha1.LabelPropagated] != "true" ||
			rb.Labels[v1alpha1.LabelActionGrant] != "true" ||
			rb.Annotations[v1alpha1.AnnotationPropagatedFrom] != source {
			return fmt.Errorf("copy of %s in %s: labels %v annotations %v", source, namespace, rb.Labels, rb.Annotations)
		}
		return nil
	}
}
