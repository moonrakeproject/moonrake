package controller

import (
	"context"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/types"
	"sigs.k8s.io/controller-runtime/pkg/client"

	v1alpha1 "github.com/moonrakeproject/moonrake/apps/operator/api/v1alpha1"
)

// environmentsOf lists the Environments of a project, which live in the
// project's namespace.
func environmentsOf(ctx context.Context, c client.Reader, project string) ([]v1alpha1.Environment, error) {
	var list v1alpha1.EnvironmentList
	if err := c.List(ctx, &list, client.InNamespace(project)); err != nil {
		return nil, err
	}
	return list.Items, nil
}

// componentsOf lists the Components of a project, which live in the project's
// namespace.
func componentsOf(ctx context.Context, c client.Reader, project string) ([]v1alpha1.Component, error) {
	var list v1alpha1.ComponentList
	if err := c.List(ctx, &list, client.InNamespace(project)); err != nil {
		return nil, err
	}
	return list.Items, nil
}

// InstancesOf lists the Instances of a project's Component in every
// Environment, by the labels the operator keeps on them.
func InstancesOf(ctx context.Context, c client.Reader, project, component string) ([]v1alpha1.Instance, error) {
	var list v1alpha1.InstanceList
	if err := c.List(ctx, &list, client.MatchingLabels{
		v1alpha1.LabelProject:   project,
		v1alpha1.LabelComponent: component,
	}); err != nil {
		return nil, err
	}
	return list.Items, nil
}

// environmentForNamespace returns the Environment an operator-managed
// Environment namespace belongs to.
func environmentForNamespace(ns *corev1.Namespace) (types.NamespacedName, bool) {
	l := ns.Labels
	if l[v1alpha1.LabelManagedBy] != v1alpha1.ManagedByValue ||
		l[v1alpha1.LabelProject] == "" || l[v1alpha1.LabelEnvironment] == "" {
		return types.NamespacedName{}, false
	}
	return types.NamespacedName{Namespace: l[v1alpha1.LabelProject], Name: l[v1alpha1.LabelEnvironment]}, true
}
