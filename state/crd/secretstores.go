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

type secretStoreConfigStore struct {
	store *Store
}

var _ driver.SecretStoreConfigStore = (*secretStoreConfigStore)(nil)

func (s *secretStoreConfigStore) Get(ctx context.Context, name string) (spec.SecretStore, error) {
	var obj v1alpha1.SecretStore
	if err := s.store.discovery.Get(ctx, client.ObjectKey{Name: name}, &obj); err != nil {
		return spec.SecretStore{}, MapError(err)
	}
	return SecretStoreFromCRD(&obj), nil
}

func (s *secretStoreConfigStore) List(ctx context.Context) ([]spec.SecretStore, error) {
	var list v1alpha1.SecretStoreList
	if err := s.store.discovery.List(ctx, &list); err != nil {
		return nil, MapError(err)
	}
	out := make([]spec.SecretStore, len(list.Items))
	for i := range list.Items {
		out[i] = SecretStoreFromCRD(&list.Items[i])
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, nil
}

func (s *secretStoreConfigStore) Create(ctx context.Context, st spec.SecretStore) (spec.SecretStore, error) {
	cl, err := s.store.userClient(ctx)
	if err != nil {
		return spec.SecretStore{}, err
	}
	obj := SecretStoreToCRD(st)
	if err := cl.Create(ctx, obj); err != nil {
		return spec.SecretStore{}, MapError(err)
	}
	return SecretStoreFromCRD(obj), nil
}

func (s *secretStoreConfigStore) Update(ctx context.Context, st spec.SecretStore) (spec.SecretStore, error) {
	cl, err := s.store.userClient(ctx)
	if err != nil {
		return spec.SecretStore{}, err
	}
	obj := SecretStoreToCRD(st)
	var existing v1alpha1.SecretStore
	if err := cl.Get(ctx, client.ObjectKey{Name: obj.Name}, &existing); err != nil {
		return spec.SecretStore{}, MapError(err)
	}
	if st.ResourceVersion != "" && existing.ResourceVersion != "" && existing.ResourceVersion != st.ResourceVersion {
		return spec.SecretStore{}, fmt.Errorf("%w: secret store %q modified concurrently", driver.ErrConflict, st.Name)
	}
	base := existing.DeepCopy()
	existing.Labels = obj.Labels
	existing.Annotations = obj.Annotations
	existing.Spec = obj.Spec
	if err := cl.Patch(ctx, &existing, client.MergeFromWithOptions(base, client.MergeFromWithOptimisticLock{})); err != nil {
		return spec.SecretStore{}, MapError(err)
	}
	return SecretStoreFromCRD(&existing), nil
}

func (s *secretStoreConfigStore) UpdateStatus(ctx context.Context, st spec.SecretStore) (spec.SecretStore, error) {
	cl, err := s.store.userClient(ctx)
	if err != nil {
		return spec.SecretStore{}, err
	}
	obj := SecretStoreToCRD(st)
	if obj.ResourceVersion == "" {
		var existing v1alpha1.SecretStore
		if err := cl.Get(ctx, client.ObjectKey{Name: obj.Name}, &existing); err != nil {
			return spec.SecretStore{}, MapError(err)
		}
		existing.Status = obj.Status
		obj = &existing
	}
	if err := cl.Status().Update(ctx, obj); err != nil {
		return spec.SecretStore{}, MapError(err)
	}
	return SecretStoreFromCRD(obj), nil
}

func (s *secretStoreConfigStore) Delete(ctx context.Context, name string) error {
	cl, err := s.store.userClient(ctx)
	if err != nil {
		return err
	}
	obj := &v1alpha1.SecretStore{ObjectMeta: metav1.ObjectMeta{Name: name}}
	return MapError(cl.Delete(ctx, obj))
}

func (s *secretStoreConfigStore) Watch(ctx context.Context) (<-chan driver.WatchEvent[spec.SecretStore], error) {
	return watchResource(ctx, s.store.discovery, &v1alpha1.SecretStoreList{}, SecretStoreFromCRD)
}
