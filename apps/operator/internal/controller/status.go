// Package controller holds the Moonrake reconcilers.
package controller

import (
	"context"
	"fmt"

	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"sigs.k8s.io/controller-runtime/pkg/client"

	v1alpha1 "github.com/moonrakeproject/moonrake/apps/operator/api/v1alpha1"
)

// applyStatus server-side applies status to obj's status subresource. Fields
// the operator applied before and leaves out now are removed.
func applyStatus(ctx context.Context, c client.Client, obj client.Object, status any) error {
	gvk, err := c.GroupVersionKindFor(obj)
	if err != nil {
		return err
	}
	content, err := runtime.DefaultUnstructuredConverter.ToUnstructured(status)
	if err != nil {
		return fmt.Errorf("convert status: %w", err)
	}
	u := &unstructured.Unstructured{Object: map[string]any{"status": content}}
	u.SetGroupVersionKind(gvk)
	u.SetName(obj.GetName())
	u.SetNamespace(obj.GetNamespace())
	err = c.Status().Apply(ctx, client.ApplyConfigurationFromUnstructured(u),
		client.FieldOwner(v1alpha1.FieldManager), client.ForceOwnership)
	// The object may have been deleted while it was being reconciled.
	return client.IgnoreNotFound(err)
}

// setReady sets the Ready condition, keeping its transition time when the
// status does not change.
func setReady(conditions *[]metav1.Condition, generation int64, status metav1.ConditionStatus, reason, message string) {
	meta.SetStatusCondition(conditions, metav1.Condition{
		Type:               v1alpha1.ConditionReady,
		Status:             status,
		Reason:             reason,
		Message:            message,
		ObservedGeneration: generation,
	})
}

// projectLabels are set on a Project's namespace and on the RoleBindings the
// operator creates for the Project.
func projectLabels(project string) map[string]string {
	return map[string]string{
		v1alpha1.LabelManagedBy: v1alpha1.ManagedByValue,
		v1alpha1.LabelProject:   project,
	}
}

// environmentLabels are set on every object the operator creates for an
// Environment.
func environmentLabels(project, environment string) map[string]string {
	labels := projectLabels(project)
	labels[v1alpha1.LabelEnvironment] = environment
	return labels
}
