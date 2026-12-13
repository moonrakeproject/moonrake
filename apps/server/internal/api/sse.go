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

	return serveDebouncedSSE(w, r, debouncedSSEArgs[spec.Instance]{
		watchCh: watchCh,
		apply: func(ev driver.WatchEvent[spec.Instance]) bool {
			switch ev.Type {
			case driver.WatchAdded, driver.WatchModified:
				statuses[ev.Object.Name] = sanitizeInstanceStatus(ev.Object.Status)
				return true
			case driver.WatchDeleted:
				delete(statuses, ev.Object.Name)
				return true
			default:
				return false
			}
		},
		snapshot: func() any { return statuses },
	})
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

	return serveDebouncedSSE(w, r, debouncedSSEArgs[spec.Changeset]{
		watchCh: watchCh,
		apply: func(ev driver.WatchEvent[spec.Changeset]) bool {
			if ev.Object.Name != "" && ev.Object.Name != spec.PendingChangesetName {
				return false
			}
			switch ev.Type {
			case driver.WatchAdded, driver.WatchModified:
				current = toChangesetResponse(ev.Object)
				return true
			case driver.WatchDeleted:
				current = emptyChangesetResponse(project, env)
				return true
			default:
				return false
			}
		},
		busCh: busCh,
		applyBus: func(msg driver.Message) bool {
			var next ChangesetResponse
			if err := json.Unmarshal(msg.Data, &next); err != nil {
				return false
			}
			if next.Changes == nil {
				next.Changes = []spec.StagedChange{}
			}
			current = next
			return true
		},
		snapshot: func() any { return current },
	})
}

type debouncedSSEArgs[T any] struct {
	watchCh   <-chan driver.WatchEvent[T]
	apply     func(driver.WatchEvent[T]) bool
	busCh     <-chan driver.Message
	applyBus  func(driver.Message) bool
	snapshot  func() any
	debounce  time.Duration
	heartbeat time.Duration
}

// serveDebouncedSSE initializes an SSE stream, flushes the initial snapshot,
// and coalesces subsequent watch/bus updates behind a debounce window while
// emitting periodic heartbeats until the client disconnects or the stream ends.
func serveDebouncedSSE[T any](w http.ResponseWriter, r *http.Request, args debouncedSSEArgs[T]) error {
	debounceDelay := args.debounce
	if debounceDelay <= 0 {
		debounceDelay = sseDebounce
	}
	heartbeatInterval := args.heartbeat
	if heartbeatInterval <= 0 {
		heartbeatInterval = sseHeartbeat
	}

	rc := initSSE(w)
	send := func() bool {
		payload, err := json.Marshal(args.snapshot())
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

	debounce := time.NewTimer(debounceDelay)
	debounce.Stop()
	defer debounce.Stop()
	heartbeat := time.NewTicker(heartbeatInterval)
	defer heartbeat.Stop()

	busCh := args.busCh
	pending := false
	schedule := func() {
		if !pending {
			pending = true
			debounce.Reset(debounceDelay)
		}
	}

	for {
		select {
		case <-r.Context().Done():
			return nil
		case ev, ok := <-args.watchCh:
			if !ok {
				return nil
			}
			if args.apply != nil && args.apply(ev) {
				schedule()
			}
		case msg, ok := <-busCh:
			if !ok {
				busCh = nil
				if args.watchCh == nil {
					return nil
				}
				continue
			}
			if args.applyBus != nil && args.applyBus(msg) {
				schedule()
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
