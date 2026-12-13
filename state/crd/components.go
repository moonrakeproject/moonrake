package crd

import (
	"context"
	"fmt"
	"sort"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"sigs.k8s.io/controller-runtime/pkg/client"

	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
	v1alpha1 "github.com/moonrakeproject/moonrake/state/crd/api/v1alpha1"
)

type componentStore struct {
	store *Store
}

var _ driver.ComponentStore = (*componentStore)(nil)

func (c *componentStore) Get(ctx context.Context, project, name string) (spec.Component, error) {
	var obj v1alpha1.Component
	if err := c.store.discovery.Get(ctx, client.ObjectKey{Namespace: project, Name: name}, &obj); err != nil {
		return spec.Component{}, MapError(err)
	}
	return ComponentFromCRD(&obj), nil
}

func (c *componentStore) List(ctx context.Context, project string) ([]spec.Component, error) {
	var list v1alpha1.ComponentList
	if err := c.store.discovery.List(ctx, &list, client.InNamespace(project)); err != nil {
		return nil, MapError(err)
	}
	out := make([]spec.Component, len(list.Items))
	for i := range list.Items {
		out[i] = ComponentFromCRD(&list.Items[i])
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, nil
}

func (c *componentStore) Create(ctx context.Context, comp spec.Component) (spec.Component, error) {
	cl, err := c.store.userClient(ctx)
	if err != nil {
		return spec.Component{}, err
	}
	obj, err := ComponentToCRD(comp)
	if err != nil {
		return spec.Component{}, err
	}
	if err := cl.Create(ctx, obj); err != nil {
		return spec.Component{}, MapError(err)
	}
	return ComponentFromCRD(obj), nil
}

func (c *componentStore) Update(ctx context.Context, comp spec.Component) (spec.Component, error) {
	cl, err := c.store.userClient(ctx)
	if err != nil {
		return spec.Component{}, err
	}
	obj, err := ComponentToCRD(comp)
	if err != nil {
		return spec.Component{}, err
	}
	var existing v1alpha1.Component
	if err := cl.Get(ctx, client.ObjectKey{Namespace: obj.Namespace, Name: obj.Name}, &existing); err != nil {
		return spec.Component{}, MapError(err)
	}
	if comp.ResourceVersion != "" && existing.ResourceVersion != "" && existing.ResourceVersion != comp.ResourceVersion {
		return spec.Component{}, fmt.Errorf("%w: component %s/%s modified concurrently", driver.ErrConflict, comp.Project, comp.Name)
	}
	base := existing.DeepCopy()
	existing.Labels = obj.Labels
	existing.Annotations = obj.Annotations
	existing.Spec = obj.Spec
	if err := cl.Patch(ctx, &existing, client.MergeFromWithOptions(base, client.MergeFromWithOptimisticLock{})); err != nil {
		return spec.Component{}, MapError(err)
	}
	return ComponentFromCRD(&existing), nil
}

func (c *componentStore) UpdateStatus(ctx context.Context, comp spec.Component) (spec.Component, error) {
	cl, err := c.store.userClient(ctx)
	if err != nil {
		return spec.Component{}, err
	}
	obj, err := ComponentToCRD(comp)
	if err != nil {
		return spec.Component{}, err
	}
	if obj.ResourceVersion == "" {
		var existing v1alpha1.Component
		if err := cl.Get(ctx, client.ObjectKey{Namespace: obj.Namespace, Name: obj.Name}, &existing); err != nil {
			return spec.Component{}, MapError(err)
		}
		existing.Status = obj.Status
		obj = &existing
	}
	if err := cl.Status().Update(ctx, obj); err != nil {
		return spec.Component{}, MapError(err)
	}
	return ComponentFromCRD(obj), nil
}

func (c *componentStore) Delete(ctx context.Context, project, name string) error {
	cl, err := c.store.userClient(ctx)
	if err != nil {
		return err
	}
	obj := &v1alpha1.Component{ObjectMeta: metav1.ObjectMeta{Namespace: project, Name: name}}
	return MapError(cl.Delete(ctx, obj))
}

func (c *componentStore) Watch(ctx context.Context, project string) (<-chan driver.WatchEvent[spec.Component], error) {
	return watchResource(ctx, c.store.discovery, &v1alpha1.ComponentList{}, ComponentFromCRD, client.InNamespace(project))
}
