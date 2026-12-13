package crd

import (
	"context"
	"fmt"
	"sort"
	"strings"
	"time"

	corev1 "k8s.io/api/core/v1"
	k8serrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/util/wait"
	"sigs.k8s.io/controller-runtime/pkg/client"

	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
	v1alpha1 "github.com/moonrakeproject/moonrake/state/crd/api/v1alpha1"
)

type environmentStore struct {
	store *Store
}

var _ driver.EnvironmentStore = (*environmentStore)(nil)

func (e *environmentStore) Get(ctx context.Context, project, name string) (spec.Environment, error) {
	var obj v1alpha1.Environment
	if err := e.store.discovery.Get(ctx, client.ObjectKey{Namespace: project, Name: name}, &obj); err != nil {
		return spec.Environment{}, MapError(err)
	}
	return EnvironmentFromCRD(&obj), nil
}

func (e *environmentStore) List(ctx context.Context, project string) ([]spec.Environment, error) {
	var list v1alpha1.EnvironmentList
	if err := e.store.discovery.List(ctx, &list, client.InNamespace(project)); err != nil {
		return nil, MapError(err)
	}
	out := make([]spec.Environment, len(list.Items))
	for i := range list.Items {
		out[i] = EnvironmentFromCRD(&list.Items[i])
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, nil
}

func (e *environmentStore) Create(ctx context.Context, env spec.Environment) (spec.Environment, error) {
	if e.store.discovery != nil && env.Project != "" && env.Name != "" {
		envNS := v1alpha1.EnvironmentNamespace(env.Project, env.Name)
		var ns corev1.Namespace
		err := e.store.discovery.Get(ctx, client.ObjectKey{Name: envNS}, &ns)
		if err == nil {
			return spec.Environment{}, fmt.Errorf("%w: namespace %q already exists; choose another environment name", driver.ErrConflict, envNS)
		}
		if !k8serrors.IsNotFound(err) {
			return spec.Environment{}, MapError(err)
		}
	}
	cl, err := e.store.userClient(ctx)
	if err != nil {
		return spec.Environment{}, err
	}
	obj := EnvironmentToCRD(env)
	if err := cl.Create(ctx, obj); err != nil {
		// Right after creating a Project, the operator may still be creating
		// and labelling its project namespace. Wait for it and retry once.
		if k8serrors.IsNotFound(err) && strings.Contains(err.Error(), "namespaces") && e.store.discovery != nil {
			if waitErr := e.waitForProjectNamespace(ctx, env.Project); waitErr != nil {
				return spec.Environment{}, waitErr
			}
			obj = EnvironmentToCRD(env)
			if retryErr := cl.Create(ctx, obj); retryErr != nil {
				return spec.Environment{}, MapError(retryErr)
			}
			return EnvironmentFromCRD(obj), nil
		}
		return spec.Environment{}, MapError(err)
	}
	return EnvironmentFromCRD(obj), nil
}

func (e *environmentStore) waitForProjectNamespace(ctx context.Context, project string) error {
	return wait.PollUntilContextTimeout(ctx, 250*time.Millisecond, e.store.namespaceReadyTimeout, true, func(ctx context.Context) (bool, error) {
		var ns corev1.Namespace
		err := e.store.discovery.Get(ctx, client.ObjectKey{Name: project}, &ns)
		if k8serrors.IsNotFound(err) {
			return false, nil
		}
		if err != nil {
			return false, MapError(err)
		}
		return ns.Labels[v1alpha1.LabelProject] == project && ns.DeletionTimestamp.IsZero(), nil
	})
}

func (e *environmentStore) Update(ctx context.Context, env spec.Environment) (spec.Environment, error) {
	cl, err := e.store.userClient(ctx)
	if err != nil {
		return spec.Environment{}, err
	}
	obj := EnvironmentToCRD(env)
	var existing v1alpha1.Environment
	if err := cl.Get(ctx, client.ObjectKey{Namespace: obj.Namespace, Name: obj.Name}, &existing); err != nil {
		return spec.Environment{}, MapError(err)
	}
	if env.ResourceVersion != "" && existing.ResourceVersion != "" && existing.ResourceVersion != env.ResourceVersion {
		return spec.Environment{}, fmt.Errorf("%w: environment %s/%s modified concurrently", driver.ErrConflict, env.Project, env.Name)
	}
	base := existing.DeepCopy()
	existing.Labels = obj.Labels
	existing.Annotations = obj.Annotations
	existing.Spec = obj.Spec
	if err := cl.Patch(ctx, &existing, client.MergeFromWithOptions(base, client.MergeFromWithOptimisticLock{})); err != nil {
		return spec.Environment{}, MapError(err)
	}
	return EnvironmentFromCRD(&existing), nil
}

func (e *environmentStore) UpdateStatus(ctx context.Context, env spec.Environment) (spec.Environment, error) {
	cl, err := e.store.userClient(ctx)
	if err != nil {
		return spec.Environment{}, err
	}
	obj := EnvironmentToCRD(env)
	if obj.ResourceVersion == "" {
		var existing v1alpha1.Environment
		if err := cl.Get(ctx, client.ObjectKey{Namespace: obj.Namespace, Name: obj.Name}, &existing); err != nil {
			return spec.Environment{}, MapError(err)
		}
		existing.Status = obj.Status
		obj = &existing
	}
	if err := cl.Status().Update(ctx, obj); err != nil {
		return spec.Environment{}, MapError(err)
	}
	return EnvironmentFromCRD(obj), nil
}

func (e *environmentStore) Delete(ctx context.Context, project, name string) error {
	cl, err := e.store.userClient(ctx)
	if err != nil {
		return err
	}
	obj := &v1alpha1.Environment{ObjectMeta: metav1.ObjectMeta{Namespace: project, Name: name}}
	return MapError(cl.Delete(ctx, obj))
}

func (e *environmentStore) Watch(ctx context.Context, project string) (<-chan driver.WatchEvent[spec.Environment], error) {
	return watchResource(ctx, e.store.discovery, &v1alpha1.EnvironmentList{}, EnvironmentFromCRD, client.InNamespace(project))
}
