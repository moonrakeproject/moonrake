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

type pluginStore struct {
	store *Store
}

var _ driver.PluginStore = (*pluginStore)(nil)

func (p *pluginStore) Get(ctx context.Context, name string) (spec.Plugin, error) {
	var obj v1alpha1.Plugin
	if err := p.store.discovery.Get(ctx, client.ObjectKey{Name: name}, &obj); err != nil {
		return spec.Plugin{}, MapError(err)
	}
	return PluginFromCRD(&obj), nil
}

func (p *pluginStore) List(ctx context.Context) ([]spec.Plugin, error) {
	var list v1alpha1.PluginList
	if err := p.store.discovery.List(ctx, &list); err != nil {
		return nil, MapError(err)
	}
	out := make([]spec.Plugin, len(list.Items))
	for i := range list.Items {
		out[i] = PluginFromCRD(&list.Items[i])
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, nil
}

func (p *pluginStore) Create(ctx context.Context, plugin spec.Plugin) (spec.Plugin, error) {
	cl, err := p.store.userClient(ctx)
	if err != nil {
		return spec.Plugin{}, err
	}
	obj := PluginToCRD(plugin)
	if err := cl.Create(ctx, obj); err != nil {
		return spec.Plugin{}, MapError(err)
	}
	return PluginFromCRD(obj), nil
}

func (p *pluginStore) Update(ctx context.Context, plugin spec.Plugin) (spec.Plugin, error) {
	cl, err := p.store.userClient(ctx)
	if err != nil {
		return spec.Plugin{}, err
	}
	obj := PluginToCRD(plugin)
	var existing v1alpha1.Plugin
	if err := cl.Get(ctx, client.ObjectKey{Name: obj.Name}, &existing); err != nil {
		return spec.Plugin{}, MapError(err)
	}
	if plugin.ResourceVersion != "" && existing.ResourceVersion != "" && existing.ResourceVersion != plugin.ResourceVersion {
		return spec.Plugin{}, fmt.Errorf("%w: plugin %q modified concurrently", driver.ErrConflict, plugin.Name)
	}
	base := existing.DeepCopy()
	existing.Labels = obj.Labels
	existing.Annotations = obj.Annotations
	existing.Spec = obj.Spec
	if err := cl.Patch(ctx, &existing, client.MergeFromWithOptions(base, client.MergeFromWithOptimisticLock{})); err != nil {
		return spec.Plugin{}, MapError(err)
	}
	return PluginFromCRD(&existing), nil
}

func (p *pluginStore) UpdateStatus(ctx context.Context, plugin spec.Plugin) (spec.Plugin, error) {
	cl, err := p.store.userClient(ctx)
	if err != nil {
		return spec.Plugin{}, err
	}
	obj := PluginToCRD(plugin)
	if obj.ResourceVersion == "" {
		var existing v1alpha1.Plugin
		if err := cl.Get(ctx, client.ObjectKey{Name: obj.Name}, &existing); err != nil {
			return spec.Plugin{}, MapError(err)
		}
		existing.Status = obj.Status
		obj = &existing
	}
	if err := cl.Status().Update(ctx, obj); err != nil {
		return spec.Plugin{}, MapError(err)
	}
	return PluginFromCRD(obj), nil
}

func (p *pluginStore) Delete(ctx context.Context, name string) error {
	cl, err := p.store.userClient(ctx)
	if err != nil {
		return err
	}
	obj := &v1alpha1.Plugin{ObjectMeta: metav1.ObjectMeta{Name: name}}
	return MapError(cl.Delete(ctx, obj))
}

func (p *pluginStore) Watch(ctx context.Context) (<-chan driver.WatchEvent[spec.Plugin], error) {
	return watchResource(ctx, p.store.discovery, &v1alpha1.PluginList{}, PluginFromCRD)
}
