package api

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"time"

	"github.com/moonrakeproject/moonrake/apps/server/internal/platform/apierr"
	"github.com/moonrakeproject/moonrake/packages/core/bus"
	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
)

const (
	sseDebounce  = 200 * time.Millisecond
	sseHeartbeat = 25 * time.Second
)

// streamEnvStatus watches Instances in an Environment and pushes full status
// maps (keyed by component name) over SSE. Errors before the stream starts are
// returned; afterwards the stream just ends, including when the session expires.
func (h *Handler) streamEnvStatus(w http.ResponseWriter, r *http.Request) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	project, env := r.PathValue("project"), r.PathValue("env")
	if _, err := h.requireEnvironment(r.Context(), project, env); err != nil {
		return err
	}

	list, err := st.Instances().List(r.Context(), project, env)
	if err != nil {
		return apierr.FromDriver(err)
	}
	statuses := make(map[string]spec.InstanceStatus, len(list))
	for i := range list {
		statuses[list[i].Name] = sanitizeInstanceStatus(list[i].Status)
	}

	watchCh, err := st.Instances().Watch(r.Context(), project, env)
	if err != nil {
		return mapRuntimeError(err)
	}

	rc := initSSE(w)
	send := func() bool {
		payload, err := json.Marshal(statuses)
		if err != nil {
			return false
		}
		if _, err := fmt.Fprintf(w, "data: %s\n\n", payload); err != nil {
			return false
		}
		return rc.Flush() == nil
	}

	if !send() {
		return nil
	}

	debounce := time.NewTimer(0)
	if !debounce.Stop() {
		<-debounce.C
	}
	defer debounce.Stop()
	heartbeat := time.NewTicker(sseHeartbeat)
	defer heartbeat.Stop()
	pending := false

	for {
		select {
		case <-r.Context().Done():
			return nil
		case ev, ok := <-watchCh:
			if !ok {
				return nil
			}
			switch ev.Type {
			case driver.WatchAdded, driver.WatchModified:
				statuses[ev.Object.Name] = sanitizeInstanceStatus(ev.Object.Status)
			case driver.WatchDeleted:
				delete(statuses, ev.Object.Name)
			default:
				continue
			}
			if !pending {
				pending = true
				debounce.Reset(sseDebounce)
			}
		case <-debounce.C:
			pending = false
			if !send() {
				return nil
			}
		case <-heartbeat.C:
			if _, err := fmt.Fprint(w, ": ping\n\n"); err != nil {
				return nil
			}
			if rc.Flush() != nil {
				return nil
			}
		}
	}
}

func sanitizeInstanceStatus(s spec.InstanceStatus) spec.InstanceStatus {
	if _, safe := sanitizeComponentOutputs(s.ComponentOutputs); safe != nil {
		s.ComponentOutputs = safe
	}
	return s
}

// streamEnvChangeset watches the pending Changeset in an Environment and pushes
// ChangesetResponse snapshots over SSE.
func (h *Handler) streamEnvChangeset(w http.ResponseWriter, r *http.Request) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	project, env := r.PathValue("project"), r.PathValue("env")
	if _, err := h.requireEnvironment(r.Context(), project, env); err != nil {
		return err
	}

	var current ChangesetResponse
	cs, err := st.Changesets().Get(r.Context(), project, env)
	switch {
	case err == nil:
		current = toChangesetResponse(cs)
	case errors.Is(err, driver.ErrNotFound):
		current = emptyChangesetResponse(project, env)
	default:
		return apierr.FromDriver(err)
	}

	var busCh <-chan driver.Message
	if h.bus != nil {
		subCh, subErr := h.bus.Subscribe(r.Context(), bus.EnvChangesetSubject(project, env))
		if subErr == nil {
			busCh = subCh
		}
	}

	watchCh, err := st.Changesets().Watch(r.Context(), project, env)
	if err != nil {
		if !errors.Is(err, driver.ErrUnsupported) || busCh == nil {
			return mapRuntimeError(err)
		}
		watchCh = nil
	}

	rc := initSSE(w)
	send := func() bool {
		payload, err := json.Marshal(current)
		if err != nil {
			return false
		}
		if _, err := fmt.Fprintf(w, "data: %s\n\n", payload); err != nil {
			return false
		}
		return rc.Flush() == nil
	}

	if !send() {
		return nil
	}

	debounce := time.NewTimer(0)
	if !debounce.Stop() {
		<-debounce.C
	}
	defer debounce.Stop()
	heartbeat := time.NewTicker(sseHeartbeat)
	defer heartbeat.Stop()
	pending := false

	for {
		select {
		case <-r.Context().Done():
			return nil
		case ev, ok := <-watchCh:
			if !ok {
				return nil
			}
			if ev.Object.Name != "" && ev.Object.Name != spec.PendingChangesetName {
				continue
			}
			switch ev.Type {
			case driver.WatchAdded, driver.WatchModified:
				current = toChangesetResponse(ev.Object)
			case driver.WatchDeleted:
				current = emptyChangesetResponse(project, env)
			default:
				continue
			}
			if !pending {
				pending = true
				debounce.Reset(sseDebounce)
			}
		case msg, ok := <-busCh:
			if !ok {
				busCh = nil
				if watchCh == nil {
					return nil
				}
				continue
			}
			var next ChangesetResponse
			if err := json.Unmarshal(msg.Data, &next); err != nil {
				continue
			}
			if next.Changes == nil {
				next.Changes = []spec.StagedChange{}
			}
			current = next
			if !pending {
				pending = true
				debounce.Reset(sseDebounce)
			}
		case <-debounce.C:
			pending = false
			if !send() {
				return nil
			}
		case <-heartbeat.C:
			if _, err := fmt.Fprint(w, ": ping\n\n"); err != nil {
				return nil
			}
			if rc.Flush() != nil {
				return nil
			}
		}
	}
}

// streamComponentEvents streams canonical runtime Events about the given
// component over SSE.
func (h *Handler) streamComponentEvents(w http.ResponseWriter, r *http.Request) error {
	project, env, componentName := r.PathValue("project"), r.PathValue("env"), r.PathValue("component")
	if _, err := h.requireEnvironment(r.Context(), project, env); err != nil {
		return err
	}
	if h.runtime == nil {
		return apierr.ServiceUnavailable("runtime is not configured")
	}

	ch, err := h.runtime.StreamEvents(r.Context(), driver.Target{
		Project:     project,
		Environment: env,
		Component:   componentName,
	})
	if err != nil {
		return mapRuntimeError(err)
	}

	rc := initSSE(w)
	if _, err := fmt.Fprint(w, ": ready\n\n"); err != nil {
		return nil
	}
	if rc.Flush() != nil {
		return nil
	}

	heartbeat := time.NewTicker(sseHeartbeat)
	defer heartbeat.Stop()

	for {
		select {
		case <-r.Context().Done():
			return nil
		case ev, ok := <-ch:
			if !ok {
				return nil
			}
			payload, err := json.Marshal(ev)
			if err != nil {
				continue
			}
			if h.bus != nil {
				_ = h.bus.Publish(r.Context(), bus.ComponentEventsSubject(project, env, componentName), payload)
			}
			if _, err := fmt.Fprintf(w, "data: %s\n\n", payload); err != nil {
				return nil
			}
			if rc.Flush() != nil {
				return nil
			}
		case <-heartbeat.C:
			if _, err := fmt.Fprint(w, ": ping\n\n"); err != nil {
				return nil
			}
			if rc.Flush() != nil {
				return nil
			}
		}
	}
}

func initSSE(w http.ResponseWriter) *http.ResponseController {
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")
	return http.NewResponseController(w)
}
