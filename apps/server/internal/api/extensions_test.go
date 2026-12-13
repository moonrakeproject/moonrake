package api_test

import (
	"context"
	"encoding/json"
	"net/http"
	"sync"
	"testing"

	"github.com/moonrakeproject/moonrake/apps/server/internal/api"
	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
)

type stubDeployGate struct {
	checkChangeset func(ctx context.Context, id spec.Identity, cs spec.Changeset) error
	checkPromote   func(ctx context.Context, id spec.Identity, req driver.PromoteCheckRequest) error
}

func (g stubDeployGate) CheckChangesetDeploy(ctx context.Context, id spec.Identity, cs spec.Changeset) error {
	if g.checkChangeset != nil {
		return g.checkChangeset(ctx, id, cs)
	}
	return nil
}

func (g stubDeployGate) CheckPromote(ctx context.Context, id spec.Identity, req driver.PromoteCheckRequest) error {
	if g.checkPromote != nil {
		return g.checkPromote(ctx, id, req)
	}
	return nil
}

func TestDeployGateBlocksChangesetDeployWithPreconditionFailed(t *testing.T) {
	gate := stubDeployGate{
		checkChangeset: func(_ context.Context, id spec.Identity, cs spec.Changeset) error {
			if cs.Environment == "production" {
				return &driver.PreconditionError{
					Message: "approval required before deploying to production",
					Details: map[string]any{"required": 1, "approved": 0, "actor": id.User},
				}
			}
			return nil
		},
	}

	s := newTestServerWithOpts(t, admin, adminPolicy, []api.Option{api.WithDeployGate(gate)},
		project("demo"),
		environment("demo", "production"),
	)

	base := "/api/projects/demo/environments/production/changeset"
	if rec := s.do(t, http.MethodPut, base+"/changes/environment/production", map[string]any{
		"operation": "update",
		"patch":     map[string]any{"displayName": "Prod"},
	}); rec.Code != http.StatusOK {
		t.Fatalf("stage = %d %s", rec.Code, rec.Body.String())
	}

	rec := s.do(t, http.MethodPost, base+"/deploy", nil)
	if rec.Code != http.StatusPreconditionFailed {
		t.Fatalf("deploy = %d %s, want %d", rec.Code, rec.Body.String(), http.StatusPreconditionFailed)
	}
	var errBody struct {
		Code    string         `json:"code"`
		Message string         `json:"message"`
		Details map[string]any `json:"details"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &errBody); err != nil {
		t.Fatalf("decode error body: %v", err)
	}
	if errBody.Code != "PRECONDITION_FAILED" {
		t.Fatalf("code = %q, want PRECONDITION_FAILED", errBody.Code)
	}
	if errBody.Details["required"] != float64(1) {
		t.Fatalf("details = %+v, want required=1", errBody.Details)
	}
}

func TestDeployGateBlocksPromote(t *testing.T) {
	var seen driver.PromoteCheckRequest
	gate := stubDeployGate{
		checkPromote: func(_ context.Context, _ spec.Identity, req driver.PromoteCheckRequest) error {
			seen = req
			return &driver.PreconditionError{Message: "production promotion requires approval"}
		},
	}

	stagingInst := instance("demo", "staging", "web", spec.InstanceStatus{Digest: "sha256:abc123"})
	prodInst := instance("demo", "production", "web", spec.InstanceStatus{})

	s := newTestServerWithOpts(t, admin, adminPolicy, []api.Option{api.WithDeployGate(gate)},
		project("demo"),
		environment("demo", "staging"),
		environment("demo", "production"),
		stagingInst,
		prodInst,
	)

	rec := s.do(t, http.MethodPost, "/api/projects/demo/environments/production/instances/web/promote", map[string]any{
		"fromEnvironment": "staging",
	})
	if rec.Code != http.StatusPreconditionFailed {
		t.Fatalf("promote = %d %s, want %d", rec.Code, rec.Body.String(), http.StatusPreconditionFailed)
	}
	if seen.Project != "demo" || seen.FromEnvironment != "staging" || seen.ToEnvironment != "production" || seen.Instance != "web" || seen.Digest != "sha256:abc123" {
		t.Fatalf("unexpected PromoteCheckRequest: %+v", seen)
	}
}

func TestAuditSinkReceivesMutationEvents(t *testing.T) {
	var mu sync.Mutex
	var events []driver.AuditEvent
	sink := driver.AuditSinkFunc(func(_ context.Context, ev driver.AuditEvent) {
		mu.Lock()
		defer mu.Unlock()
		events = append(events, ev)
	})

	s := newTestServerWithOpts(t, admin, adminPolicy, []api.Option{api.WithAuditSink(sink)})
	rec := s.do(t, http.MethodPost, "/api/projects", map[string]any{"name": "acme"})
	if rec.Code != http.StatusCreated {
		t.Fatalf("create project = %d %s", rec.Code, rec.Body.String())
	}

	mu.Lock()
	defer mu.Unlock()
	if len(events) != 1 {
		t.Fatalf("got %d audit events, want 1", len(events))
	}
	ev := events[0]
	if ev.Type != "api" || ev.Actor != admin.User || ev.Route != "POST /api/projects" || ev.Status != http.StatusOK {
		t.Fatalf("unexpected audit event: %+v", ev)
	}
}
