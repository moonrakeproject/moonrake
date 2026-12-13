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

type instanceStore struct {
	store *Store
}

var _ driver.InstanceStore = (*instanceStore)(nil)

func (i *instanceStore) Get(ctx context.Context, project, env, name string) (spec.Instance, error) {
	cl, err := i.store.userClient(ctx)
	if err != nil {
		return spec.Instance{}, err
	}
	var obj v1alpha1.Instance
	ns := v1alpha1.EnvironmentNamespace(project, env)
	if err := cl.Get(ctx, client.ObjectKey{Namespace: ns, Name: name}, &obj); err != nil {
		return spec.Instance{}, MapError(err)
	}
	return InstanceFromCRD(&obj, project, env), nil
}

func (i *instanceStore) List(ctx context.Context, project, env string) ([]spec.Instance, error) {
	cl, err := i.store.userClient(ctx)
	if err != nil {
		return nil, err
	}
	var list v1alpha1.InstanceList
	ns := v1alpha1.EnvironmentNamespace(project, env)
	if err := cl.List(ctx, &list, client.InNamespace(ns)); err != nil {
		return nil, MapError(err)
	}
	out := make([]spec.Instance, len(list.Items))
	for idx := range list.Items {
		out[idx] = InstanceFromCRD(&list.Items[idx], project, env)
	}
	sort.Slice(out, func(a, b int) bool { return out[a].Name < out[b].Name })
	return out, nil
}

func (i *instanceStore) Create(ctx context.Context, inst spec.Instance) (spec.Instance, error) {
	cl, err := i.store.userClient(ctx)
	if err != nil {
		return spec.Instance{}, err
	}
	obj, err := InstanceToCRD(inst)
	if err != nil {
		return spec.Instance{}, err
	}
	if err := cl.Create(ctx, obj); err != nil {
		return spec.Instance{}, MapError(err)
	}
	return InstanceFromCRD(obj, inst.Project, inst.Environment), nil
}

func (i *instanceStore) Update(ctx context.Context, inst spec.Instance) (spec.Instance, error) {
	cl, err := i.store.userClient(ctx)
	if err != nil {
		return spec.Instance{}, err
	}
	obj, err := InstanceToCRD(inst)
	if err != nil {
		return spec.Instance{}, err
	}
	var existing v1alpha1.Instance
	if err := cl.Get(ctx, client.ObjectKey{Namespace: obj.Namespace, Name: obj.Name}, &existing); err != nil {
		return spec.Instance{}, MapError(err)
	}
	if inst.ResourceVersion != "" && existing.ResourceVersion != "" && existing.ResourceVersion != inst.ResourceVersion {
		return spec.Instance{}, fmt.Errorf("%w: instance %s/%s/%s modified concurrently", driver.ErrConflict, inst.Project, inst.Environment, inst.Name)
	}
	base := existing.DeepCopy()
	existing.Labels = obj.Labels
	existing.Annotations = obj.Annotations
	existing.Spec = obj.Spec
	if err := cl.Patch(ctx, &existing, client.MergeFromWithOptions(base, client.MergeFromWithOptimisticLock{})); err != nil {
		return spec.Instance{}, MapError(err)
	}
	return InstanceFromCRD(&existing, inst.Project, inst.Environment), nil
}

func (i *instanceStore) UpdateStatus(ctx context.Context, inst spec.Instance) (spec.Instance, error) {
	cl, err := i.store.userClient(ctx)
	if err != nil {
		return spec.Instance{}, err
	}
	obj, err := InstanceToCRD(inst)
	if err != nil {
		return spec.Instance{}, err
	}
	if obj.ResourceVersion == "" {
		var existing v1alpha1.Instance
		if err := cl.Get(ctx, client.ObjectKey{Namespace: obj.Namespace, Name: obj.Name}, &existing); err != nil {
			return spec.Instance{}, MapError(err)
		}
		existing.Status = obj.Status
		obj = &existing
	}
	if err := cl.Status().Update(ctx, obj); err != nil {
		return spec.Instance{}, MapError(err)
	}
	return InstanceFromCRD(obj, inst.Project, inst.Environment), nil
}

func (i *instanceStore) Delete(ctx context.Context, project, env, name string) error {
	cl, err := i.store.userClient(ctx)
	if err != nil {
		return err
	}
	obj := &v1alpha1.Instance{
		ObjectMeta: metav1.ObjectMeta{
			Namespace: v1alpha1.EnvironmentNamespace(project, env),
			Name:      name,
		},
	}
	return MapError(cl.Delete(ctx, obj))
}

func (i *instanceStore) Watch(ctx context.Context, project, env string) (<-chan driver.WatchEvent[spec.Instance], error) {
	cl, err := i.store.userClient(ctx)
	if err != nil {
		return nil, err
	}
	ns := v1alpha1.EnvironmentNamespace(project, env)
	return watchResource(ctx, cl, &v1alpha1.InstanceList{}, func(obj *v1alpha1.Instance) spec.Instance {
		return InstanceFromCRD(obj, project, env)
	}, client.InNamespace(ns))
}
