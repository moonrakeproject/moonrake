package controller_test

import (
	"context"
	"fmt"
	"testing"

	rbacv1 "k8s.io/api/rbac/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"sigs.k8s.io/controller-runtime/pkg/client"

	v1alpha1 "github.com/moonrakeproject/moonrake/apps/operator/api/v1alpha1"
)

func TestAccessBindsUIServiceAccount(t *testing.T) {
	newProject(t, "uib", "staging")
	sa := testOptions.UIServiceAccount
	for _, ns := range []string{"uib", "uib-staging"} {
		eventually(t, func() error {
			rb, err := roleBinding(ns, v1alpha1.UIRoleBinding)
			if err != nil {
				return err
			}
			if rb.RoleRef.Name != v1alpha1.UINamespaceRole || rb.RoleRef.Kind != "ClusterRole" {
				return fmt.Errorf("%s: roleRef = %+v", ns, rb.RoleRef)
			}
			if len(rb.Subjects) != 1 || rb.Subjects[0].Name != sa.Name || rb.Subjects[0].Namespace != sa.Namespace {
				return fmt.Errorf("%s: subjects = %+v", ns, rb.Subjects)
			}
			return nil
		})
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

func userBinding(namespace, name, clusterRole, user string) *rbacv1.RoleBinding {
	return &rbacv1.RoleBinding{
		ObjectMeta: metav1.ObjectMeta{Namespace: namespace, Name: name},
		Subjects:   []rbacv1.Subject{{Kind: rbacv1.UserKind, APIGroup: rbacv1.GroupName, Name: user}},
		RoleRef:    rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "ClusterRole", Name: clusterRole},
	}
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
