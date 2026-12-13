package api_test

import (
	"bufio"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/moonrakeproject/moonrake/apps/server/internal/api"
	"github.com/moonrakeproject/moonrake/packages/core/bus"
	"github.com/moonrakeproject/moonrake/packages/core/bus/memory"
	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
)

func TestChangesetMutationsPublishToBus(t *testing.T) {
	eventBus := memory.New()
	defer func() { _ = eventBus.Close() }()

	subCtx, cancel := context.WithCancel(t.Context())
	defer cancel()
	subj := bus.EnvChangesetSubject("demo", "staging")
	ch, err := eventBus.Subscribe(subCtx, subj)
	if err != nil {
		t.Fatalf("Subscribe: %v", err)
	}

	s := newTestServerWithOpts(t, admin, adminPolicy, []api.Option{api.WithBus(eventBus)},
		project("demo"),
		environment("demo", "staging"),
	)

	nextMsg := func(label string) api.ChangesetResponse {
		t.Helper()
		select {
		case msg := <-ch:
			if msg.Subject != subj {
				t.Fatalf("%s subject = %q, want %q", label, msg.Subject, subj)
			}
			var resp api.ChangesetResponse
			if err := json.Unmarshal(msg.Data, &resp); err != nil {
				t.Fatalf("%s unmarshal: %v", label, err)
			}
			return resp
		case <-time.After(time.Second):
			t.Fatalf("timed out waiting for bus message (%s)", label)
			return api.ChangesetResponse{}
		}
	}

	base := "/api/projects/demo/environments/staging/changeset"

	// 1. Stage env update -> published with 1 change.
	if rec := s.do(t, http.MethodPut, base+"/changes/environment/staging", map[string]any{
		"operation": "update",
		"patch":     map[string]any{"displayName": "Staged via Bus"},
	}); rec.Code != http.StatusOK {
		t.Fatalf("stage = %d %s", rec.Code, rec.Body.String())
	}
	msg1 := nextMsg("stage")
	if len(msg1.Changes) != 1 || msg1.Changes[0].Kind != spec.StagedKindEnvironment {
		t.Fatalf("stage bus payload = %+v, want 1 env change", msg1)
	}

	// 2. Deploy -> published empty snapshot.
	if rec := s.do(t, http.MethodPost, base+"/deploy", nil); rec.Code != http.StatusOK {
		t.Fatalf("deploy = %d %s", rec.Code, rec.Body.String())
	}
	msg2 := nextMsg("deploy")
	if len(msg2.Changes) != 0 {
		t.Fatalf("deploy bus payload = %+v, want empty changes", msg2)
	}

	// 3. Stage again then discard -> published empty snapshot.
	if rec := s.do(t, http.MethodPut, base+"/changes/environment/staging", map[string]any{
		"operation": "update",
		"patch":     map[string]any{"displayName": "Temp"},
	}); rec.Code != http.StatusOK {
		t.Fatalf("stage 2 = %d %s", rec.Code, rec.Body.String())
	}
	_ = nextMsg("stage 2")

	if rec := s.do(t, http.MethodDelete, base, nil); rec.Code != http.StatusNoContent {
		t.Fatalf("discard = %d %s", rec.Code, rec.Body.String())
	}
	msg3 := nextMsg("discard")
	if len(msg3.Changes) != 0 {
		t.Fatalf("discard bus payload = %+v, want empty changes", msg3)
	}
}

type noWatchChangesetState struct {
	driver.State
	cs *noWatchChangesetStore
}

func (s *noWatchChangesetState) Changesets() driver.ChangesetStore {
	return s.cs
}

type noWatchChangesetStore struct {
	driver.ChangesetStore
}

func (s *noWatchChangesetStore) Watch(context.Context, string, string) (<-chan driver.WatchEvent[spec.Changeset], error) {
	return nil, driver.ErrUnsupported
}

func TestChangesetSSEFallsBackToBusWhenWatchUnsupported(t *testing.T) {
	eventBus := memory.New()
	defer func() { _ = eventBus.Close() }()

	baseServer := newTestServer(t, admin, adminPolicy, project("demo"), environment("demo", "staging"))
	wrappedState := &noWatchChangesetState{
		State: baseServer.state,
		cs:    &noWatchChangesetStore{ChangesetStore: baseServer.state.Changesets()},
	}
	h := api.New(wrappedState, baseServer.rt, api.WithBus(eventBus))
	mux := http.NewServeMux()
	h.Register(mux, func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			next.ServeHTTP(w, r.WithContext(spec.WithIdentity(r.Context(), admin)))
		})
	})

	ts := httptest.NewServer(mux)
	defer ts.Close()

	streamCtx, cancel := context.WithCancel(t.Context())
	defer cancel()
	req, err := http.NewRequestWithContext(streamCtx, http.MethodGet, ts.URL+"/api/sse/projects/demo/environments/staging/changeset", nil)
	if err != nil {
		t.Fatal(err)
	}
	resp, err := ts.Client().Do(req)
	if err != nil {
		t.Fatalf("SSE connect: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("SSE status = %d, want 200", resp.StatusCode)
	}

	events := make(chan api.ChangesetResponse, 8)
	go func() {
		scanner := bufio.NewScanner(resp.Body)
		for scanner.Scan() {
			line := scanner.Text()
			if data, ok := strings.CutPrefix(line, "data: "); ok {
				var cs api.ChangesetResponse
				if json.Unmarshal([]byte(data), &cs) == nil {
					events <- cs
				}
			}
		}
	}()

	// Initial empty snapshot.
	select {
	case ev := <-events:
		if len(ev.Changes) != 0 {
			t.Fatalf("initial SSE = %+v, want empty", ev)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for initial SSE snapshot")
	}

	// Publish directly on bus (simulating another server replica via NATS).
	pushed := api.ChangesetResponse{
		Name:        spec.PendingChangesetName,
		Project:     "demo",
		Environment: "staging",
		Changes: []spec.StagedChange{
			{Kind: spec.StagedKindEnvironment, Name: "staging", Operation: spec.StagedChangeUpdate},
		},
	}
	raw, _ := json.Marshal(pushed)
	if err := eventBus.Publish(t.Context(), bus.EnvChangesetSubject("demo", "staging"), raw); err != nil {
		t.Fatalf("Publish: %v", err)
	}

	select {
	case ev := <-events:
		if len(ev.Changes) != 1 || ev.Changes[0].Kind != spec.StagedKindEnvironment {
			t.Fatalf("bus-driven SSE = %+v, want 1 env change", ev)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for bus-driven SSE snapshot")
	}
}

func TestStreamComponentEventsPublishesToBus(t *testing.T) {
	eventBus := memory.New()
	defer func() { _ = eventBus.Close() }()

	subCtx, cancel := context.WithCancel(t.Context())
	defer cancel()
	subj := bus.ComponentEventsSubject("demo", "staging", "web")
	busCh, err := eventBus.Subscribe(subCtx, subj)
	if err != nil {
		t.Fatalf("Subscribe: %v", err)
	}

	s := newTestServerWithOpts(t, admin, adminPolicy, []api.Option{api.WithBus(eventBus)},
		project("demo"),
		environment("demo", "staging"),
	)
	s.rt.eventStream = []spec.Event{
		{
			ID:       "ev-1",
			Kind:     spec.EventReplicaStarted,
			Category: spec.EventCategoryReplica,
			Severity: spec.EventSeverityInfo,
			Title:    "Replica started",
			Message:  "Started container web",
		},
	}

	ts := httptest.NewServer(s.mux)
	defer ts.Close()
	resp, err := ts.Client().Get(ts.URL + "/api/sse/projects/demo/environments/staging/components/web/events")
	if err != nil {
		t.Fatalf("GET component events SSE: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}

	select {
	case msg := <-busCh:
		var ev spec.Event
		if err := json.Unmarshal(msg.Data, &ev); err != nil {
			t.Fatalf("unmarshal bus event: %v", err)
		}
		if ev.ID != "ev-1" || ev.Kind != spec.EventReplicaStarted {
			t.Fatalf("bus event = %+v, want ev-1 / replica.started", ev)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for component event on bus")
	}
}
