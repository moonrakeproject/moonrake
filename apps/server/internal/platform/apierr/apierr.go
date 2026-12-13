// Package apierr provides structured HTTP errors and driver error mapping.
package apierr

import (
	"errors"
	"net/http"

	"github.com/moonrakeproject/moonrake/packages/core/driver"
)

type ErrorCode string

const (
	CodeBadRequest         ErrorCode = "BAD_REQUEST"
	CodeUnauthorized       ErrorCode = "UNAUTHORIZED"
	CodeForbidden          ErrorCode = "FORBIDDEN"
	CodeNotFound           ErrorCode = "NOT_FOUND"
	CodeConflict           ErrorCode = "CONFLICT"
	CodePreconditionFailed ErrorCode = "PRECONDITION_FAILED"
	CodeTooManyRequests    ErrorCode = "TOO_MANY_REQUESTS"
	CodeInternal           ErrorCode = "INTERNAL"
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

func PreconditionFailed(msg string, details any) *APIError {
	return &APIError{Status: http.StatusPreconditionFailed, Code: CodePreconditionFailed, Message: msg, Details: details}
}

func TooManyRequests(msg string) *APIError {
	return &APIError{Status: http.StatusTooManyRequests, Code: CodeTooManyRequests, Message: msg}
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

// FromDriver translates canonical driver sentinel errors into client-facing APIErrors.
func FromDriver(err error) *APIError {
	if err == nil {
		return nil
	}
	var ae *APIError
	if errors.As(err, &ae) {
		return ae
	}
	switch {
	case errors.Is(err, driver.ErrNotFound):
		return NotFound(err.Error())
	case errors.Is(err, driver.ErrAlreadyExists), errors.Is(err, driver.ErrConflict):
		return Conflict(err.Error())
	case errors.Is(err, driver.ErrInvalid):
		return BadRequest(err.Error())
	case errors.Is(err, driver.ErrForbidden):
		return Forbidden(err.Error())
	case errors.Is(err, driver.ErrUnauthorized):
		return Unauthorized(err.Error())
	case errors.Is(err, driver.ErrPreconditionFailed):
		var pe *driver.PreconditionError
		if errors.As(err, &pe) {
			return PreconditionFailed(pe.Error(), pe.Details)
		}
		return PreconditionFailed(err.Error(), nil)
	case errors.Is(err, driver.ErrUnsupported):
		return &APIError{Status: http.StatusNotImplemented, Code: CodeBadRequest, Message: err.Error()}
	default:
		return Internal(err)
	}
}
