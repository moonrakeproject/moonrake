package crd

import (
	"errors"
	"fmt"
	"strings"

	k8serrors "k8s.io/apimachinery/pkg/api/errors"

	"github.com/moonrakeproject/moonrake/packages/core/driver"
)

// MapError translates Kubernetes API errors and identity errors into Moonrake's
// canonical driver.Err* sentinels while preserving the original error chain.
func MapError(err error) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, driver.ErrNotFound) ||
		errors.Is(err, driver.ErrAlreadyExists) ||
		errors.Is(err, driver.ErrConflict) ||
		errors.Is(err, driver.ErrForbidden) ||
		errors.Is(err, driver.ErrUnauthorized) ||
		errors.Is(err, driver.ErrInvalid) ||
		errors.Is(err, driver.ErrUnsupported) {
		return err
	}
	switch {
	case k8serrors.IsNotFound(err):
		return fmt.Errorf("%w: %w", driver.ErrNotFound, err)
	case k8serrors.IsAlreadyExists(err):
		return fmt.Errorf("%w: %w", driver.ErrAlreadyExists, err)
	case k8serrors.IsConflict(err):
		return fmt.Errorf("%w: %w", driver.ErrConflict, err)
	case k8serrors.IsForbidden(err):
		msg := err.Error()
		switch {
		case strings.Contains(msg, "ValidatingAdmissionPolicy"):
			return fmt.Errorf("%w: %w", driver.ErrInvalid, err)
		case strings.Contains(msg, "is being terminated"):
			return fmt.Errorf("%w: %w", driver.ErrConflict, err)
		case strings.Contains(msg, "cannot impersonate"):
			return fmt.Errorf("moonrake service account lacks impersonation permission: %w", err)
		default:
			return fmt.Errorf("%w: %w", driver.ErrForbidden, err)
		}
	case errors.Is(err, ErrInvalidIdentity),
		errors.Is(err, ErrTokenForwardingRequiresSSO):
		return fmt.Errorf("%w: %w", driver.ErrForbidden, err)
	case k8serrors.IsUnauthorized(err):
		return fmt.Errorf("%w: %w", driver.ErrUnauthorized, err)
	case k8serrors.IsInvalid(err), k8serrors.IsBadRequest(err):
		return fmt.Errorf("%w: %w", driver.ErrInvalid, err)
	default:
		return err
	}
}
