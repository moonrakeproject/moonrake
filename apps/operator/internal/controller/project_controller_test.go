package controller_test

import (
	"errors"
	"fmt"
	"testing"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/controller/controllerutil"

	v1alpha1 "github.com/moonrakeproject/moonrake/apps/operator/api/v1alpha1"
)

func TestProjectNamespace(t *testing.T) {
	project := newProject(t, "pns")

	var ns corev1.Namespace
	if err := k8s.Get(t.Context(), client.ObjectKey{Name: "pns"}, &ns); err != nil {
		t.Fatal(err)
	}
	if ns.Labels[v1alpha1.LabelProject] != "pns" || ns.Labels[v1alpha1.LabelManagedBy] != v1alpha1.ManagedByValue {
		t.Errorf("labels = %v", ns.Labels)
	}
	if _, ok := ns.Labels[v1alpha1.LabelEnvironment]; ok {
		t.Errorf("project namespace has an environment label: %v", ns.Labels)
	}
	if !metav1.IsControlledBy(&ns, project) {
		t.Errorf("namespace not controlled by the project: %v", ns.OwnerReferences)
	}
	if project.Status.Namespace != "pns" {
		t.Errorf("status.namespace = %q", project.Status.Namespace)
	}
	if err := readyIs(project.Status.Conditions, metav1.ConditionTrue, v1alpha1.ReasonReconciled); err != nil {
		t.Error(err)
	}
	if !controllerutil.ContainsFinalizer(project, v1alpha1.FinalizerNamespace) {
		t.Error("finalizer not set")
	}
}

func TestProjectNamespaceConflict(t *testing.T) {
	create(t, &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "foreign"}})
	project := &v1alpha1.Project{ObjectMeta: metav1.ObjectMeta{Name: "foreign"}}
	create(t, project)

	eventually(t, func() error {
		if err := k8s.Get(t.Context(), client.ObjectKeyFromObject(project), project); err != nil {
			return err
		}
		return readyIs(project.Status.Conditions, metav1.ConditionFalse, v1alpha1.ReasonNamespaceConflict)
	})
	var ns corev1.Namespace
	if err := k8s.Get(t.Context(), client.ObjectKey{Name: "foreign"}, &ns); err != nil {
		t.Fatal(err)
	}
	if ns.Labels[v1alpha1.LabelProject] != "" || len(ns.OwnerReferences) > 0 {
		t.Errorf("foreign namespace was modified: labels %v, owners %v", ns.Labels, ns.OwnerReferences)
	}

	// Deleting the Project must leave the foreign namespace alone.
	if err := k8s.Delete(t.Context(), project); err != nil {
		t.Fatal(err)
	}
	eventually(t, gone(project))
	if err := k8s.Get(t.Context(), client.ObjectKey{Name: "foreign"}, &ns); err != nil || !ns.DeletionTimestamp.IsZero() {
		t.Errorf("foreign namespace deleted: %v", err)
	}
}

// Without a namespace controller in envtest, deleting the project namespace
// does not delete the Environments in it, so this also checks that the
// Project removes Environment namespaces it would otherwise leave behind.
func TestProjectDeletion(t *testing.T) {
	project := newProject(t, "bye", "dev")
	ctx := t.Context()

	if err := k8s.Delete(ctx, project); err != nil {
		t.Fatal(err)
	}
	eventually(t, func() error {
		if err := k8s.Get(ctx, client.ObjectKeyFromObject(project), project); err != nil {
			return err
		}
		if project.Status.Phase != v1alpha1.ProjectTerminating {
			return fmt.Errorf("phase = %s", project.Status.Phase)
		}
		for _, name := range []string{"bye", "bye-dev"} {
			var ns corev1.Namespace
			if err := k8s.Get(ctx, client.ObjectKey{Name: name}, &ns); err != nil {
				return err
			}
			if ns.DeletionTimestamp.IsZero() {
				return errors.New("namespace " + name + " not being deleted")
			}
		}
		return nil
	})

	finishNamespaceDeletion(t, "bye-dev")
	finishNamespaceDeletion(t, "bye")
	eventually(t, gone(project))
}
