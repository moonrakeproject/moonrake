// Package driver defines Moonrake's pluggable State, Authorizer, Runtime, and
// Reconciler interfaces together with canonical sentinel errors.
package driver

import "errors"

// Canonical domain errors returned by State, Authorizer, Runtime, and DeployGate drivers.
var (
	ErrNotFound           = errors.New("not found")
	ErrAlreadyExists      = errors.New("already exists")
	ErrConflict           = errors.New("conflict")
	ErrForbidden          = errors.New("forbidden")
	ErrUnauthorized       = errors.New("unauthorized")
	ErrInvalid            = errors.New("invalid")
	ErrUnsupported        = errors.New("unsupported")
	ErrPreconditionFailed = errors.New("precondition failed")
)

// PreconditionError wraps ErrPreconditionFailed with a client-facing message
// and optional structured details (for example unmet approval counts).
type PreconditionError struct {
	Message string
	Details any
}

func (e *PreconditionError) Error() string {
	if e.Message != "" {
		return e.Message
	}
	return ErrPreconditionFailed.Error()
}

func (e *PreconditionError) Unwrap() error {
	return ErrPreconditionFailed
}
