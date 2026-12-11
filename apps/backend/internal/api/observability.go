package api

import (
	"net/http"
	"strconv"
	"time"

	"github.com/moonrakeproject/moonrake/apps/backend/internal/k8sevents"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/kubelogs"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/platform/apierr"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/platform/httpx"
)

func (h *Handler) tailServiceLogs(w http.ResponseWriter, r *http.Request) error {
	ns, err := h.envNamespace(r, r.PathValue("env"))
	if err != nil {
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

	lines, err := kubelogs.Tail(r.Context(), h.cs, ns, r.PathValue("service"), since, limit)
	if err != nil {
		return apierr.ServiceUnavailable(err.Error())
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"lines": lines})
	return nil
}

func (h *Handler) listServiceEvents(w http.ResponseWriter, r *http.Request) error {
	ns, err := h.envNamespace(r, r.PathValue("env"))
	if err != nil {
		return err
	}
	events, err := k8sevents.List(r.Context(), h.cs, ns, r.PathValue("service"))
	if err != nil {
		return apierr.ServiceUnavailable(err.Error())
	}
	httpx.WriteJSON(w, http.StatusOK, events)
	return nil
}
