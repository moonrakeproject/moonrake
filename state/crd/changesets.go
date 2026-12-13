package crd

import (
	"context"

	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
)

// changesetStore is a placeholder driver.ChangesetStore until the Changeset CRD
// (with optional companion Secret linked via ownerReference) is introduced by
// the Changesets feature.
type changesetStore struct{}

var _ driver.ChangesetStore = (*changesetStore)(nil)

func (c *changesetStore) Get(context.Context, string, string) (spec.Changeset, error) {
	return spec.Changeset{}, driver.ErrUnsupported
}

func (c *changesetStore) Upsert(context.Context, spec.Changeset) (spec.Changeset, error) {
	return spec.Changeset{}, driver.ErrUnsupported
}

func (c *changesetStore) Delete(context.Context, string, string) error {
	return driver.ErrUnsupported
}

func (c *changesetStore) Watch(context.Context, string, string) (<-chan driver.WatchEvent[spec.Changeset], error) {
	return nil, driver.ErrUnsupported
}
