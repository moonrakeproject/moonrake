package api

import (
	"errors"
	"net/http"
	"strconv"
	"time"

	"github.com/moonrakeproject/moonrake/apps/server/internal/platform/apierr"
	"github.com/moonrakeproject/moonrake/apps/server/internal/platform/httpx"
	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
)

func (h *Handler) tailComponentLogs(w http.ResponseWriter, r *http.Request) error {
	project, env, component := r.PathValue("project"), r.PathValue("env"), r.PathValue("component")
	if _, err := h.requireEnvironment(r.Context(), project, env); err != nil {
		return err
	}

	var since time.Time
	if raw := r.URL.Query().Get("since"); raw != "" {
		t, err := time.Parse(time.RFC3339Nano, raw)
		if err != nil {
			return apierr.BadRequest("invalid since timestamp (expected RFC3339)")
		}
		since = t
	}
	limit := 200
	if raw := r.URL.Query().Get("limit"); raw != "" {
		n, err := strconv.Atoi(raw)
		if err != nil || n <= 0 {
			return apierr.BadRequest("invalid limit")
		}
		limit = n
	}

	if h.runtime == nil {
		return apierr.ServiceUnavailable("runtime is not configured")
	}
	target := h.runtimeTarget(r.Context(), project, env, component)
	lines, err := h.runtime.TailLogs(
		r.Context(),
		target,
		spec.LogOptions{Since: since, Limit: limit},
	)
	if err != nil {
		return mapRuntimeError(err)
	}
	if lines == nil {
		lines = []spec.LogLine{}
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"lines": lines})
	return nil
}

func (h *Handler) listComponentEvents(w http.ResponseWriter, r *http.Request) error {
	project, env, component := r.PathValue("project"), r.PathValue("env"), r.PathValue("component")
	if _, err := h.requireEnvironment(r.Context(), project, env); err != nil {
		return err
	}
	if h.runtime == nil {
		return apierr.ServiceUnavailable("runtime is not configured")
	}
	events, err := h.runtime.ListEvents(
		r.Context(),
		driver.Target{Project: project, Environment: env, Component: component},
	)
	if err != nil {
		return mapRuntimeError(err)
	}
	if events == nil {
		events = []spec.Event{}
	}
	httpx.WriteJSON(w, http.StatusOK, events)
	return nil
}

func mapRuntimeError(err error) error {
	if errors.Is(err, driver.ErrForbidden) ||
		errors.Is(err, driver.ErrUnauthorized) ||
		errors.Is(err, driver.ErrNotFound) ||
		errors.Is(err, driver.ErrInvalid) ||
		errors.Is(err, driver.ErrUnsupported) {
		return apierr.FromDriver(err)
	}
	return apierr.ServiceUnavailable(err.Error())
}
