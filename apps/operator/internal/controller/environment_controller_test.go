package controller_test

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"testing"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/utils/ptr"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/controller/controllerutil"

	v1alpha1 "github.com/moonrakeproject/moonrake/apps/operator/api/v1alpha1"
)

func TestEnvironmentLifecycle(t *testing.T) {
	ctx := t.Context()
	project := &v1alpha1.Project{
		ObjectMeta: metav1.ObjectMeta{Name: "life"},
		Spec: v1alpha1.ProjectSpec{Variables: []v1alpha1.EnvVar{
			{Name: "A", Value: ptr.To("project")},
			{Name: "B", Value: ptr.To("project")},
		}},
	}
	create(t, project)
	eventually(t, projectActive(project))
	env := &v1alpha1.Environment{
		ObjectMeta: metav1.ObjectMeta{Name: "dev", Namespace: "life"},
		Spec: v1alpha1.EnvironmentSpec{
			Variables: []v1alpha1.EnvVar{{Name: "B", Value: ptr.To("environment")}},
		},
	}
	create(t, env)

	t.Run("becomes active", func(t *testing.T) {
		eventually(t, func() error {
			if err := k8s.Get(ctx, client.ObjectKeyFromObject(env), env); err != nil {
				return err
			}
			if err := readyIs(env.Status.Conditions, metav1.ConditionTrue, v1alpha1.ReasonReconciled); err != nil {
				return err
			}
			if env.Status.Phase != v1alpha1.EnvironmentActive || env.Status.Namespace != "life-dev" {
				return fmt.Errorf("status = %+v", env.Status)
			}
			if env.Status.ObservedGeneration != env.Generation {
				return fmt.Errorf("observedGeneration %d, generation %d", env.Status.ObservedGeneration, env.Generation)
			}
			return nil
		})
		if !controllerutil.ContainsFinalizer(env, v1alpha1.FinalizerNamespace) {
			t.Error("finalizer not set")
		}
		if err := k8s.Get(ctx, client.ObjectKeyFromObject(project), project); err != nil {
			t.Fatal(err)
		}
		if !ownedBy(env, project.UID) {
			t.Errorf("owner references = %+v, want project %s", env.OwnerReferences, project.UID)
		}
	})

	t.Run("namespace is labelled and claimed by uid", func(t *testing.T) {
		var ns corev1.Namespace
		if err := k8s.Get(ctx, client.ObjectKey{Name: "life-dev"}, &ns); err != nil {
			t.Fatal(err)
		}
		if ns.Labels[v1alpha1.LabelProject] != "life" || ns.Labels[v1alpha1.LabelEnvironment] != "dev" ||
			ns.Labels[v1alpha1.LabelManagedBy] != v1alpha1.ManagedByValue {
			t.Errorf("labels = %v", ns.Labels)
		}
		if ns.Annotations[v1alpha1.AnnotationOwnerUID] != string(env.UID) {
			t.Errorf("owner uid annotation = %q, want %q", ns.Annotations[v1alpha1.AnnotationOwnerUID], env.UID)
		}
		if len(ns.OwnerReferences) != 0 {
			t.Errorf("namespace has owner references %v; a namespaced Environment cannot own it", ns.OwnerReferences)
		}
	})

	t.Run("variables are merged, environment wins", func(t *testing.T) {
		eventually(t, secretHas("life-dev", map[string]string{"A": "project", "B": "environment"}))
		var s corev1.Secret
		if err := k8s.Get(ctx, client.ObjectKey{Namespace: "life-dev", Name: v1alpha1.EnvironmentVariablesSecret}, &s); err != nil {
			t.Fatal(err)
		}
		if len(s.OwnerReferences) != 0 {
			t.Errorf("secret has owner references %v", s.OwnerReferences)
		}
	})

	t.Run("project variable changes reach the secret", func(t *testing.T) {
		patch := client.MergeFrom(project.DeepCopy())
		project.Spec.Variables = []v1alpha1.EnvVar{{Name: "C", Value: ptr.To("new")}}
		if err := k8s.Patch(ctx, project, patch); err != nil {
			t.Fatal(err)
		}
		eventually(t, secretHas("life-dev", map[string]string{"B": "environment", "C": "new"}))
	})

	t.Run("project lists the environment", func(t *testing.T) {
		eventually(t, projectEnvironments("life", "dev"))
	})

	t.Run("deleting removes the namespace, then the environment", func(t *testing.T) {
		if err := k8s.Delete(ctx, env); err != nil {
			t.Fatal(err)
		}
		eventually(t, func() error {
			if err := k8s.Get(ctx, client.ObjectKeyFromObject(env), env); err != nil {
				return err
			}
			if env.Status.Phase != v1alpha1.EnvironmentTerminating {
				return fmt.Errorf("phase = %s", env.Status.Phase)
			}
			var ns corev1.Namespace
			if err := k8s.Get(ctx, client.ObjectKey{Name: "life-dev"}, &ns); err != nil {
				return err
			}
			if ns.DeletionTimestamp.IsZero() {
				return errors.New("namespace not being deleted")
			}
			return nil
		})

		finishNamespaceDeletion(t, "life-dev")
		eventually(t, gone(env))
		eventually(t, projectEnvironments("life"))
	})
}

func TestEnvironmentWaitsForProject(t *testing.T) {
	// A namespace labelled for a Project that does not exist.
	create(t, &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "ghost", Labels: map[string]string{
		v1alpha1.LabelManagedBy: v1alpha1.ManagedByValue,
		v1alpha1.LabelProject:   "ghost",
	}}})
	env := &v1alpha1.Environment{ObjectMeta: metav1.ObjectMeta{Name: "dev", Namespace: "ghost"}}
	create(t, env)
	eventually(t, envReady(env, metav1.ConditionFalse, v1alpha1.ReasonProjectNotFound))

	var ns corev1.Namespace
	if err := k8s.Get(t.Context(), client.ObjectKey{Name: "ghost-dev"}, &ns); !apierrors.IsNotFound(err) {
		t.Fatalf("namespace created before project exists: %v", err)
	}
}

func TestEnvironmentNamespaceConflict(t *testing.T) {
	newProject(t, "taken")
	// Same labels the operator would set, but claimed by no Environment.
	create(t, &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "taken-dev", Labels: map[string]string{
		v1alpha1.LabelManagedBy:   v1alpha1.ManagedByValue,
		v1alpha1.LabelProject:     "taken",
		v1alpha1.LabelEnvironment: "dev",
	}}})
	env := &v1alpha1.Environment{ObjectMeta: metav1.ObjectMeta{Name: "dev", Namespace: "taken"}}
	create(t, env)
	eventually(t, envReady(env, metav1.ConditionFalse, v1alpha1.ReasonNamespaceConflict))

	var ns corev1.Namespace
	if err := k8s.Get(t.Context(), client.ObjectKey{Name: "taken-dev"}, &ns); err != nil {
		t.Fatal(err)
	}
	if _, ok := ns.Annotations[v1alpha1.AnnotationOwnerUID]; ok {
		t.Errorf("foreign namespace was claimed: annotations %v", ns.Annotations)
	}

	// Deleting the Environment must leave the foreign namespace alone.
	if err := k8s.Delete(t.Context(), env); err != nil {
		t.Fatal(err)
	}
	eventually(t, gone(env))
	if err := k8s.Get(t.Context(), client.ObjectKey{Name: "taken-dev"}, &ns); err != nil || !ns.DeletionTimestamp.IsZero() {
		t.Errorf("foreign namespace deleted: %v", err)
	}
}

func create(t *testing.T, obj client.Object) {
	t.Helper()
	if err := k8s.Create(t.Context(), obj); err != nil {
		t.Fatalf("create %s: %v", obj.GetName(), err)
	}
}

func readyIs(conditions []metav1.Condition, status metav1.ConditionStatus, reason string) error {
	c := meta.FindStatusCondition(conditions, v1alpha1.ConditionReady)
	if c == nil {
		return errors.New("no Ready condition")
	}
	if c.Status != status || c.Reason != reason {
		return fmt.Errorf("Ready = %s/%s (%s), want %s/%s", c.Status, c.Reason, c.Message, status, reason)
	}
	return nil
}

func envReady(env *v1alpha1.Environment, status metav1.ConditionStatus, reason string) func() error {
	return func() error {
		if err := k8s.Get(context.Background(), client.ObjectKeyFromObject(env), env); err != nil {
			return err
		}
		return readyIs(env.Status.Conditions, status, reason)
	}
}

func projectActive(p *v1alpha1.Project) func() error {
	return func() error {
		if err := k8s.Get(context.Background(), client.ObjectKeyFromObject(p), p); err != nil {
			return err
		}
		if p.Status.Phase != v1alpha1.ProjectActive {
			return fmt.Errorf("project %s phase = %q", p.Name, p.Status.Phase)
		}
		return nil
	}
}

func ownedBy(obj client.Object, uid any) bool {
	return slices.ContainsFunc(obj.GetOwnerReferences(), func(r metav1.OwnerReference) bool {
		return r.UID == uid
	})
}

func secretHas(namespace string, want map[string]string) func() error {
	return func() error {
		var s corev1.Secret
		key := client.ObjectKey{Namespace: namespace, Name: v1alpha1.EnvironmentVariablesSecret}
		if err := k8s.Get(context.Background(), key, &s); err != nil {
			return err
		}
		got := map[string]string{}
		for k, v := range s.Data {
			got[k] = string(v)
		}
		if fmt.Sprint(got) != fmt.Sprint(want) {
			return fmt.Errorf("secret data = %v, want %v", got, want)
		}
		return nil
	}
}

func projectEnvironments(project string, want ...string) func() error {
	return func() error {
		var p v1alpha1.Project
		if err := k8s.Get(context.Background(), client.ObjectKey{Name: project}, &p); err != nil {
			return err
		}
		if err := readyIs(p.Status.Conditions, metav1.ConditionTrue, v1alpha1.ReasonReconciled); err != nil {
			return err
		}
		if !slices.Equal(p.Status.Environments, want) {
			return fmt.Errorf("environments = %v, want %v", p.Status.Environments, want)
		}
		return nil
	}
}

func gone(obj client.Object) func() error {
	return func() error {
		err := k8s.Get(context.Background(), client.ObjectKeyFromObject(obj), obj)
		if apierrors.IsNotFound(err) {
			return nil
		}
		return fmt.Errorf("%s still exists: %w", obj.GetName(), err)
	}
}

// finishNamespaceDeletion does the namespace controller's job, which envtest
// does not run: it clears the namespace's spec finalizers so it is removed.
func finishNamespaceDeletion(t *testing.T, name string) {
	t.Helper()
	ns, err := clientset.CoreV1().Namespaces().Get(t.Context(), name, metav1.GetOptions{})
	if err != nil {
		t.Fatal(err)
	}
	ns.Spec.Finalizers = nil
	if _, err := clientset.CoreV1().Namespaces().Finalize(t.Context(), ns, metav1.UpdateOptions{}); err != nil {
		t.Fatal(err)
	}
}
