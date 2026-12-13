package api_test

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/moonrakeproject/moonrake/apps/server/internal/api"
	"github.com/moonrakeproject/moonrake/packages/core/oci"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
)

func postgresPluginWithProviders(digest string) spec.Plugin {
	return spec.Plugin{
		Name: "postgres",
		Spec: spec.PluginSpec{
			Ref:     "ghcr.io/moonrakeproject/plugin-postgres:1.0.0",
			Scope:   spec.PluginScope{Type: spec.PluginScopeCluster},
			Enabled: boolPtr(true),
		},
		Status: spec.PluginStatus{
			Phase:          spec.PluginPhaseReady,
			Version:        "1.0.0",
			ResolvedDigest: digest,
			ComponentTypes: []spec.PluginComponentTypeSummary{
				{
					ID:            "postgres",
					DisplayName:   "PostgreSQL",
					SchemaVersion: 2,
					Providers: []spec.PluginProviderSummary{
						{ID: "builtin", DisplayName: "Built-in", Available: true},
						{ID: "cnpg", DisplayName: "CloudNativePG", Available: true},
						{
							ID:                "aws-rds",
							DisplayName:       "AWS RDS",
							Available:         false,
							UnavailableReason: "AWS operator not installed",
						},
					},
				},
				{
					ID:            "postgres-fixed",
					DisplayName:   "PostgreSQL Fixed",
					SchemaVersion: 2,
				},
			},
		},
	}
}

func TestPatchInstanceProviderValidation(t *testing.T) {
	digest := "sha256:" + strings.Repeat("c", 64)
	pgPlugin := postgresPluginWithProviders(digest)
	reg := &stubPluginRegistry{
		assets: map[string]*oci.CachedArtifact{
			mustRefWithDigest(t, pgPlugin.Spec.Ref, digest): postgresSchemaAssets(digest),
		},
	}

	plainComp := component("demo", "web")
	plainInst := instance("demo", "staging", "web", spec.InstanceStatus{})

	dbComp := spec.Component{
		Name:    "db",
		Project: "demo",
		Labels:  map[string]string{"moonrake.io/plugin": "postgres"},
		Spec: spec.ComponentSpec{
			Plugin:        "postgres",
			ComponentType: "postgres",
			SchemaVersion: 2,
			Settings:      json.RawMessage(`{"version":"16","storageGb":20}`),
		},
	}
	dbInst := spec.Instance{
		Name:        "db",
		Project:     "demo",
		Environment: "staging",
		Labels:      map[string]string{"moonrake.io/plugin": "postgres"},
		Spec: spec.InstanceSpec{
			Component: "db",
		},
	}

	fixedComp := spec.Component{
		Name:    "fixed-db",
		Project: "demo",
		Labels:  map[string]string{"moonrake.io/plugin": "postgres"},
		Spec: spec.ComponentSpec{
			Plugin:        "postgres",
			ComponentType: "postgres-fixed",
			SchemaVersion: 2,
		},
	}
	fixedInst := spec.Instance{
		Name:        "fixed-db",
		Project:     "demo",
		Environment: "staging",
		Spec: spec.InstanceSpec{
			Component: "fixed-db",
		},
	}

	lockedComp := spec.Component{
		Name:    "locked-db",
		Project: "demo",
		Labels:  map[string]string{"moonrake.io/plugin": "postgres"},
		Spec: spec.ComponentSpec{
			Plugin:        "postgres",
			ComponentType: "postgres",
			SchemaVersion: 2,
			Settings:      json.RawMessage(`{"version":"16","storageGb":20}`),
		},
	}
	lockedInst := spec.Instance{
		Name:        "locked-db",
		Project:     "demo",
		Environment: "staging",
		Spec: spec.InstanceSpec{
			Component: "locked-db",
			Provider:  "cnpg",
		},
		Status: spec.InstanceStatus{
			Provider: "cnpg",
		},
	}

	items := []any{
		project("demo"),
		environment("demo", "staging"),
		pgPlugin,
		plainComp, plainInst,
		dbComp, dbInst,
		fixedComp, fixedInst,
		lockedComp, lockedInst,
	}
	s := newTestServerWithOpts(t, admin, adminPolicy, []api.Option{api.WithPluginRegistry(reg)}, items...)

	// 1. Reject non-empty provider on non-plugin-backed component.
	s.rec.reset()
	rec := s.do(t, http.MethodPatch, "/api/projects/demo/environments/staging/instances/web", map[string]any{
		"provider": "cnpg",
	})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("non-plugin provider patch = %d %s, want 400", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "provider can only be set on plugin-backed components") {
		t.Fatalf("unexpected error body: %s", rec.Body.String())
	}
	if s.rec.has(admin.User, "update", "instance") {
		t.Fatal("invalid non-plugin provider patch must not write to state")
	}

	// 2. Reject unknown provider on plugin-backed component.
	s.rec.reset()
	rec = s.do(t, http.MethodPatch, "/api/projects/demo/environments/staging/instances/db", map[string]any{
		"provider": "nonexistent",
	})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("unknown provider patch = %d %s, want 400", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "unknown provider") {
		t.Fatalf("unexpected error body: %s", rec.Body.String())
	}
	if s.rec.has(admin.User, "update", "instance") {
		t.Fatal("unknown provider patch must not write to state")
	}

	// 3. Reject unavailable provider on plugin-backed component.
	s.rec.reset()
	rec = s.do(t, http.MethodPatch, "/api/projects/demo/environments/staging/instances/db", map[string]any{
		"provider": "aws-rds",
	})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("unavailable provider patch = %d %s, want 400", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "is unavailable") || !strings.Contains(rec.Body.String(), "AWS operator not installed") {
		t.Fatalf("unexpected error body: %s", rec.Body.String())
	}
	if s.rec.has(admin.User, "update", "instance") {
		t.Fatal("unavailable provider patch must not write to state")
	}

	// 4. Reject provider on plugin component type that does not support provider selection.
	s.rec.reset()
	rec = s.do(t, http.MethodPatch, "/api/projects/demo/environments/staging/instances/fixed-db", map[string]any{
		"provider": "cnpg",
	})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("unsupported provider selection patch = %d %s, want 400", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "does not support provider selection") {
		t.Fatalf("unexpected error body: %s", rec.Body.String())
	}
	if s.rec.has(admin.User, "update", "instance") {
		t.Fatal("unsupported provider selection patch must not write to state")
	}

	// 5. Accept valid available provider (with surrounding whitespace trimmed) when unlocked.
	s.rec.reset()
	rec = s.do(t, http.MethodPatch, "/api/projects/demo/environments/staging/instances/db", map[string]any{
		"provider": " cnpg ",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("valid provider patch = %d %s, want 200", rec.Code, rec.Body.String())
	}
	var resp api.InstanceResponse
	if err := json.NewDecoder(rec.Body).Decode(&resp); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if resp.Provider != "cnpg" || resp.Spec.Provider != "cnpg" {
		t.Fatalf("expected provider=cnpg, got resp.Provider=%q resp.Spec.Provider=%q", resp.Provider, resp.Spec.Provider)
	}

	// 6. Accept patching both provider and settings together in one request.
	rec = s.do(t, http.MethodPatch, "/api/projects/demo/environments/staging/instances/db", map[string]any{
		"provider": "builtin",
		"settings": map[string]any{"storageGb": 40},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("valid provider+settings patch = %d %s, want 200", rec.Code, rec.Body.String())
	}
	stored, err := s.state.Instances().Get(context.Background(), "demo", "staging", "db")
	if err != nil {
		t.Fatalf("get stored db instance: %v", err)
	}
	if stored.Spec.Provider != "builtin" {
		t.Fatalf("expected stored provider=builtin, got %q", stored.Spec.Provider)
	}

	// 7. Allow clearing an unlocked provider with empty string.
	rec = s.do(t, http.MethodPatch, "/api/projects/demo/environments/staging/instances/db", map[string]any{
		"provider": "",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("clear unlocked provider patch = %d %s, want 200", rec.Code, rec.Body.String())
	}
	stored, err = s.state.Instances().Get(context.Background(), "demo", "staging", "db")
	if err != nil {
		t.Fatalf("get stored db instance: %v", err)
	}
	if stored.Spec.Provider != "" {
		t.Fatalf("expected cleared provider, got %q", stored.Spec.Provider)
	}

	// 8. Preserve provider lock check when si.Status.Provider is set: reject changing to another valid provider.
	s.rec.reset()
	rec = s.do(t, http.MethodPatch, "/api/projects/demo/environments/staging/instances/locked-db", map[string]any{
		"provider": "builtin",
	})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("locked provider change = %d %s, want 400", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "provider is locked") {
		t.Fatalf("unexpected error body: %s", rec.Body.String())
	}
	if s.rec.has(admin.User, "update", "instance") {
		t.Fatal("locked provider change must not write to state")
	}

	// 9. Preserve provider lock check: reject clearing when locked.
	s.rec.reset()
	rec = s.do(t, http.MethodPatch, "/api/projects/demo/environments/staging/instances/locked-db", map[string]any{
		"provider": "",
	})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("locked provider clear = %d %s, want 400", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "provider is locked") {
		t.Fatalf("unexpected error body: %s", rec.Body.String())
	}

	// 10. Allow re-applying the same locked provider when still valid and available.
	rec = s.do(t, http.MethodPatch, "/api/projects/demo/environments/staging/instances/locked-db", map[string]any{
		"provider": "cnpg",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("same locked provider patch = %d %s, want 200", rec.Code, rec.Body.String())
	}
}

func TestDeployChangesetRejectsInvalidInstanceProvider(t *testing.T) {
	digest := "sha256:" + strings.Repeat("d", 64)
	pgPlugin := postgresPluginWithProviders(digest)
	dbComp := spec.Component{
		Name:    "db",
		Project: "demo",
		Labels:  map[string]string{"moonrake.io/plugin": "postgres"},
		Spec: spec.ComponentSpec{
			Plugin:        "postgres",
			ComponentType: "postgres",
			SchemaVersion: 2,
		},
	}
	dbInst := spec.Instance{
		Name:        "db",
		Project:     "demo",
		Environment: "staging",
		Spec: spec.InstanceSpec{
			Component: "db",
		},
	}

	s := newTestServer(t, admin, adminPolicy,
		project("demo"),
		environment("demo", "staging"),
		pgPlugin,
		dbComp,
		dbInst,
	)

	// Stage an instance patch with an invalid provider and attempt to deploy it.
	rec := s.do(t, http.MethodPut, "/api/projects/demo/environments/staging/changeset/changes/instance/db", map[string]any{
		"operation": "update",
		"patch":     map[string]any{"provider": "arbitrary-bogus-provider"},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("stage instance patch = %d %s, want 200", rec.Code, rec.Body.String())
	}

	s.rec.reset()
	rec = s.do(t, http.MethodPost, "/api/projects/demo/environments/staging/changeset/deploy", nil)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("deploy invalid provider changeset = %d %s, want 400", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "unknown provider") {
		t.Fatalf("unexpected error body: %s", rec.Body.String())
	}
	if s.rec.has(admin.User, "update", "instance") {
		t.Fatal("deploy with invalid provider must not update instance")
	}

	stored, err := s.state.Instances().Get(context.Background(), "demo", "staging", "db")
	if err != nil {
		t.Fatalf("get stored db instance: %v", err)
	}
	if stored.Spec.Provider != "" {
		t.Fatalf("expected provider untouched, got %q", stored.Spec.Provider)
	}
}
