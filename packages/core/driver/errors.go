// Package driver defines Moonrake's pluggable State, Authorizer, Runtime, and
// Reconciler interfaces together with canonical sentinel errors.
package driver

import "errors"

// Canonical domain errors returned by State, Authorizer, and Runtime drivers.
var (
	ErrNotFound      = errors.New("not found")
	ErrAlreadyExists = errors.New("already exists")
	ErrConflict      = errors.New("conflict")
	ErrForbidden     = errors.New("forbidden")
	ErrUnauthorized  = errors.New("unauthorized")
	ErrInvalid       = errors.New("invalid")
	ErrUnsupported   = errors.New("unsupported")
)
