// Package apierr provides structured HTTP errors and Kubernetes error mapping.
package apierr

import (
	"errors"
	"fmt"
	"net/http"
	"strings"

	k8serrors "k8s.io/apimachinery/pkg/api/errors"
)

type ErrorCode string

const (
	CodeBadRequest   ErrorCode = "BAD_REQUEST"
	CodeUnauthorized ErrorCode = "UNAUTHORIZED"
	CodeForbidden    ErrorCode = "FORBIDDEN"
	CodeNotFound     ErrorCode = "NOT_FOUND"
	CodeConflict     ErrorCode = "CONFLICT"
	CodeInternal     ErrorCode = "INTERNAL"
)

type APIError struct {
	Status  int       `json:"-"`
	Code    ErrorCode `json:"code"`
	Message string    `json:"message"`
	Details any       `json:"details,omitempty"`
	cause   error
}

func (e *APIError) Error() string {
	if e.cause != nil {
		return string(e.Code) + ": " + e.Message + ": " + e.cause.Error()
	}
	return string(e.Code) + ": " + e.Message
}

func (e *APIError) Unwrap() error { return e.cause }

func BadRequest(msg string) *APIError {
	return &APIError{Status: http.StatusBadRequest, Code: CodeBadRequest, Message: msg}
}

func BadRequestWithDetails(msg string, details any) *APIError {
	return &APIError{Status: http.StatusBadRequest, Code: CodeBadRequest, Message: msg, Details: details}
}

func Unauthorized(msg string) *APIError {
	return &APIError{Status: http.StatusUnauthorized, Code: CodeUnauthorized, Message: msg}
}

func Forbidden(msg string) *APIError {
	return &APIError{Status: http.StatusForbidden, Code: CodeForbidden, Message: msg}
}

func NotFound(msg string) *APIError {
	return &APIError{Status: http.StatusNotFound, Code: CodeNotFound, Message: msg}
}

func Conflict(msg string) *APIError {
	return &APIError{Status: http.StatusConflict, Code: CodeConflict, Message: msg}
}

func ServiceUnavailable(msg string) *APIError {
	return &APIError{Status: http.StatusServiceUnavailable, Code: CodeInternal, Message: msg}
}

func Internal(cause error) *APIError {
	return &APIError{
		Status:  http.StatusInternalServerError,
		Code:    CodeInternal,
		Message: "internal error",
		cause:   cause,
	}
}

// FromKube translates Kubernetes API errors (including CEL validation failures)
// into client-facing APIErrors.
//
// Requests are authorized for the user before the backend calls Kubernetes
// with its own ServiceAccount, so a Forbidden from Kubernetes means the
// backend lacks a permission, not the user: it is reported as an internal
// error. Admission policy denials and terminating namespaces are the
// exceptions, as they are about the request itself.
func FromKube(err error) *APIError {
	if err == nil {
		return nil
	}
	var ae *APIError
	if errors.As(err, &ae) {
		return ae
	}
	switch {
	case k8serrors.IsNotFound(err):
		return NotFound(err.Error())
	case k8serrors.IsAlreadyExists(err), k8serrors.IsConflict(err):
		return Conflict(err.Error())
	case k8serrors.IsInvalid(err), k8serrors.IsBadRequest(err):
		return BadRequest(err.Error())
	case k8serrors.IsForbidden(err) && strings.Contains(err.Error(), "ValidatingAdmissionPolicy"):
		return BadRequest(err.Error())
	case k8serrors.IsForbidden(err) && strings.Contains(err.Error(), "is being terminated"):
		return Conflict(err.Error())
	case k8serrors.IsForbidden(err):
		return Internal(fmt.Errorf("moonrake-ui service account lacks permission: %w", err))
	case k8serrors.IsUnauthorized(err):
		return &APIError{Status: http.StatusUnauthorized, Code: CodeUnauthorized, Message: err.Error()}
	default:
		return Internal(err)
	}
}

// FromUserKube translates Kubernetes API errors from requests executed as the
// signed-in user (e.g. via impersonation). Unlike FromKube, RBAC Forbidden
// responses map to 403 Forbidden unless they indicate the backend
// ServiceAccount lacks impersonation permission.
func FromUserKube(err error) *APIError {
	if err == nil {
		return nil
	}
	var ae *APIError
	if errors.As(err, &ae) {
		return ae
	}
	if k8serrors.IsForbidden(err) {
		switch {
		case strings.Contains(err.Error(), "ValidatingAdmissionPolicy"):
			return BadRequest(err.Error())
		case strings.Contains(err.Error(), "is being terminated"):
			return Conflict(err.Error())
		case strings.Contains(err.Error(), "cannot impersonate"):
			return Internal(fmt.Errorf("moonrake-ui service account lacks impersonation permission: %w", err))
		default:
			return Forbidden(err.Error())
		}
	}
	return FromKube(err)
}
