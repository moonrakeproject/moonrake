package crd

import (
	"context"
	"sort"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"sigs.k8s.io/controller-runtime/pkg/client"

	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
	v1alpha1 "github.com/moonrakeproject/moonrake/state/crd/api/v1alpha1"
)

type taskStore struct {
	store *Store
}

var _ driver.TaskStore = (*taskStore)(nil)

func (t *taskStore) Get(ctx context.Context, project, env, name string) (spec.Task, error) {
	cl, err := t.store.userClient(ctx)
	if err != nil {
		return spec.Task{}, err
	}
	var obj v1alpha1.Task
	ns := v1alpha1.EnvironmentNamespace(project, env)
	if err := cl.Get(ctx, client.ObjectKey{Namespace: ns, Name: name}, &obj); err != nil {
		return spec.Task{}, MapError(err)
	}
	return TaskFromCRD(&obj, project, env), nil
}

func (t *taskStore) List(ctx context.Context, project, env string) ([]spec.Task, error) {
	cl, err := t.store.userClient(ctx)
	if err != nil {
		return nil, err
	}
	var list v1alpha1.TaskList
	ns := v1alpha1.EnvironmentNamespace(project, env)
	if err := cl.List(ctx, &list, client.InNamespace(ns)); err != nil {
		return nil, MapError(err)
	}
	out := make([]spec.Task, len(list.Items))
	for i := range list.Items {
		out[i] = TaskFromCRD(&list.Items[i], project, env)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, nil
}

func (t *taskStore) Create(ctx context.Context, task spec.Task) (spec.Task, error) {
	cl, err := t.store.userClient(ctx)
	if err != nil {
		return spec.Task{}, err
	}
	obj := TaskToCRD(task)
	if err := cl.Create(ctx, obj); err != nil {
		return spec.Task{}, MapError(err)
	}
	return TaskFromCRD(obj, task.Project, task.Environment), nil
}

func (t *taskStore) UpdateStatus(ctx context.Context, task spec.Task) (spec.Task, error) {
	cl, err := t.store.userClient(ctx)
	if err != nil {
		return spec.Task{}, err
	}
	obj := TaskToCRD(task)
	if obj.ResourceVersion == "" {
		var existing v1alpha1.Task
		if err := cl.Get(ctx, client.ObjectKey{Namespace: obj.Namespace, Name: obj.Name}, &existing); err != nil {
			return spec.Task{}, MapError(err)
		}
		existing.Status = obj.Status
		obj = &existing
	}
	if err := cl.Status().Update(ctx, obj); err != nil {
		return spec.Task{}, MapError(err)
	}
	return TaskFromCRD(obj, task.Project, task.Environment), nil
}

func (t *taskStore) Delete(ctx context.Context, project, env, name string) error {
	cl, err := t.store.userClient(ctx)
	if err != nil {
		return err
	}
	obj := &v1alpha1.Task{
		ObjectMeta: metav1.ObjectMeta{
			Namespace: v1alpha1.EnvironmentNamespace(project, env),
			Name:      name,
		},
	}
	return MapError(cl.Delete(ctx, obj))
}

func (t *taskStore) Watch(ctx context.Context, project, env string) (<-chan driver.WatchEvent[spec.Task], error) {
	cl, err := t.store.userClient(ctx)
	if err != nil {
		return nil, err
	}
	ns := v1alpha1.EnvironmentNamespace(project, env)
	return watchResource(ctx, cl, &v1alpha1.TaskList{}, func(obj *v1alpha1.Task) spec.Task {
		return TaskFromCRD(obj, project, env)
	}, client.InNamespace(ns))
}
