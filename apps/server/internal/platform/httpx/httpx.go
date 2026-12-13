// Package httpx holds HTTP request/response helpers.
package httpx

import (
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"

	"github.com/moonrakeproject/moonrake/apps/server/internal/platform/apierr"
)

const maxJSONBodyBytes int64 = 1 << 20 // 1 MiB

func WriteJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	if err := json.NewEncoder(w).Encode(body); err != nil {
		slog.Error("encode response", "error", err)
	}
}

func WriteError(w http.ResponseWriter, r *http.Request, err error) {
	var ae *apierr.APIError
	if !errors.As(err, &ae) {
		ae = apierr.FromDriver(err)
	}
	if ae.Status >= 500 {
		cause := errors.Unwrap(ae)
		if cause == nil {
			cause = ae
		}
		slog.ErrorContext(r.Context(), "handler error",
			"status", ae.Status, "code", ae.Code, "error", cause)
	}
	WriteJSON(w, ae.Status, ae)
}

func NoContent(w http.ResponseWriter) {
	w.WriteHeader(http.StatusNoContent)
}

func DecodeJSON(r *http.Request, dst any) error {
	if r.Body == nil {
		return apierr.BadRequest("invalid JSON body: empty body")
	}
	body := http.MaxBytesReader(nil, r.Body, maxJSONBodyBytes)
	dec := json.NewDecoder(body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return decodeJSONError(err)
	}
	if _, err := dec.Token(); err != io.EOF {
		if err != nil {
			return decodeJSONError(err)
		}
		return apierr.BadRequest("invalid JSON body: unexpected trailing data")
	}
	return nil
}

func decodeJSONError(err error) error {
	var maxErr *http.MaxBytesError
	if errors.As(err, &maxErr) {
		return &apierr.APIError{
			Status:  http.StatusRequestEntityTooLarge,
			Code:    apierr.CodeBadRequest,
			Message: "request body exceeds maximum allowed size",
		}
	}
	return apierr.BadRequest("invalid JSON body: " + err.Error())
}

func PathString(r *http.Request, name string) (string, error) {
	v := r.PathValue(name)
	if v == "" {
		return "", apierr.BadRequest("missing path parameter " + name)
	}
	return v, nil
}
