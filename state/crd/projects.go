package crd

import (
	"context"
	"fmt"
	"sort"

	corev1 "k8s.io/api/core/v1"
	k8serrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"sigs.k8s.io/controller-runtime/pkg/client"

	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
	v1alpha1 "github.com/moonrakeproject/moonrake/state/crd/api/v1alpha1"
)

type projectStore struct {
	store *Store
}

var _ driver.ProjectStore = (*projectStore)(nil)

func (p *projectStore) Get(ctx context.Context, name string) (spec.Project, error) {
	var obj v1alpha1.Project
	if err := p.store.discovery.Get(ctx, client.ObjectKey{Name: name}, &obj); err != nil {
		return spec.Project{}, MapError(err)
	}
	return ProjectFromCRD(&obj), nil
}

func (p *projectStore) List(ctx context.Context) ([]spec.Project, error) {
	var list v1alpha1.ProjectList
	if err := p.store.discovery.List(ctx, &list); err != nil {
		return nil, MapError(err)
	}
	out := make([]spec.Project, len(list.Items))
	for i := range list.Items {
		out[i] = ProjectFromCRD(&list.Items[i])
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, nil
}

func (p *projectStore) Create(ctx context.Context, project spec.Project) (spec.Project, error) {
	if p.store.discovery != nil && project.Name != "" {
		var ns corev1.Namespace
		err := p.store.discovery.Get(ctx, client.ObjectKey{Name: project.Name}, &ns)
		if err == nil {
			return spec.Project{}, fmt.Errorf("%w: namespace %q already exists; choose another project name", driver.ErrConflict, project.Name)
		}
		if !k8serrors.IsNotFound(err) {
			return spec.Project{}, MapError(err)
		}
	}
	cl, err := p.store.userClient(ctx)
	if err != nil {
		return spec.Project{}, err
	}
	obj := ProjectToCRD(project)
	if err := cl.Create(ctx, obj); err != nil {
		return spec.Project{}, MapError(err)
	}
	return ProjectFromCRD(obj), nil
}

func (p *projectStore) Update(ctx context.Context, project spec.Project) (spec.Project, error) {
	cl, err := p.store.userClient(ctx)
	if err != nil {
		return spec.Project{}, err
	}
	obj := ProjectToCRD(project)
	var existing v1alpha1.Project
	if err := cl.Get(ctx, client.ObjectKey{Name: obj.Name}, &existing); err != nil {
		return spec.Project{}, MapError(err)
	}
	if project.ResourceVersion != "" && existing.ResourceVersion != "" && existing.ResourceVersion != project.ResourceVersion {
		return spec.Project{}, fmt.Errorf("%w: project %q modified concurrently", driver.ErrConflict, project.Name)
	}
	base := existing.DeepCopy()
	existing.Labels = obj.Labels
	existing.Annotations = obj.Annotations
	existing.Spec = obj.Spec
	if err := cl.Patch(ctx, &existing, client.MergeFromWithOptions(base, client.MergeFromWithOptimisticLock{})); err != nil {
		return spec.Project{}, MapError(err)
	}
	return ProjectFromCRD(&existing), nil
}

func (p *projectStore) UpdateStatus(ctx context.Context, project spec.Project) (spec.Project, error) {
	cl, err := p.store.userClient(ctx)
	if err != nil {
		return spec.Project{}, err
	}
	obj := ProjectToCRD(project)
	if obj.ResourceVersion == "" {
		var existing v1alpha1.Project
		if err := cl.Get(ctx, client.ObjectKey{Name: obj.Name}, &existing); err != nil {
			return spec.Project{}, MapError(err)
		}
		existing.Status = obj.Status
		obj = &existing
	}
	if err := cl.Status().Update(ctx, obj); err != nil {
		return spec.Project{}, MapError(err)
	}
	return ProjectFromCRD(obj), nil
}

func (p *projectStore) Delete(ctx context.Context, name string) error {
	cl, err := p.store.userClient(ctx)
	if err != nil {
		return err
	}
	obj := &v1alpha1.Project{ObjectMeta: metav1.ObjectMeta{Name: name}}
	return MapError(cl.Delete(ctx, obj))
}

func (p *projectStore) Watch(ctx context.Context) (<-chan driver.WatchEvent[spec.Project], error) {
	return watchResource(ctx, p.store.discovery, &v1alpha1.ProjectList{}, ProjectFromCRD)
}
