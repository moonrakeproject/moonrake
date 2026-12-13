package driver

import (
	"context"

	"github.com/moonrakeproject/moonrake/packages/core/spec"
)

// PromoteCheckRequest describes an image promotion being evaluated by a DeployGate.
type PromoteCheckRequest struct {
	Project         string
	FromEnvironment string
	ToEnvironment   string
	Instance        string
	Digest          string
}

// DeployGate evaluates policy preconditions before a staged changeset deploys
// or an instance image is promoted. Return nil to allow the operation, or an
// error wrapping ErrPreconditionFailed / ErrForbidden to block it.
type DeployGate interface {
	CheckChangesetDeploy(ctx context.Context, id spec.Identity, cs spec.Changeset) error
	CheckPromote(ctx context.Context, id spec.Identity, req PromoteCheckRequest) error
}
