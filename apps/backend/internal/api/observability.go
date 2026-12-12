package api

import (
	"net/http"
	"strconv"
	"time"

	k8serrors "k8s.io/apimachinery/pkg/api/errors"

	"github.com/moonrakeproject/moonrake/apps/backend/internal/k8sevents"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/kubelogs"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/platform/apierr"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/platform/httpx"
)

func (h *Handler) tailComponentLogs(w http.ResponseWriter, r *http.Request) error {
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

	uc, err := h.userClient(r)
	if err != nil {
		return err
	}
	lines, err := kubelogs.Tail(r.Context(), uc.Clientset, ns, r.PathValue("component"), since, limit)
	if err != nil {
		if k8serrors.IsForbidden(err) {
			return apierr.FromUserKube(err)
		}
		return apierr.ServiceUnavailable(err.Error())
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"lines": lines})
	return nil
}

func (h *Handler) listComponentEvents(w http.ResponseWriter, r *http.Request) error {
	ns, err := h.envNamespace(r, r.PathValue("env"))
	if err != nil {
		return err
	}
	uc, err := h.userClient(r)
	if err != nil {
		return err
	}
	events, err := k8sevents.List(r.Context(), uc.Clientset, ns, r.PathValue("component"))
	if err != nil {
		if k8serrors.IsForbidden(err) {
			return apierr.FromUserKube(err)
		}
		return apierr.ServiceUnavailable(err.Error())
	}
	httpx.WriteJSON(w, http.StatusOK, events)
	return nil
}
