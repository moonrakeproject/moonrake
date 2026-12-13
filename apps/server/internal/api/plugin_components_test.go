package api_test

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/moonrakeproject/moonrake/apps/server/internal/api"
	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/packages/core/oci"
	"github.com/moonrakeproject/moonrake/packages/core/rbac"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
)

func mustRefWithDigest(t *testing.T, ref, digest string) string {
	t.Helper()
	pinned, err := oci.RefWithDigest(ref, digest)
	if err != nil {
		t.Fatalf("RefWithDigest(%q, %q): %v", ref, digest, err)
	}
	return pinned
}

type stubPluginRegistry struct {
	assets map[string]*oci.CachedArtifact
}

func (s *stubPluginRegistry) Inspect(_ context.Context, _ string, _ []byte) (*oci.InspectResult, error) {
	return nil, nil
}

func (s *stubPluginRegistry) FetchAssets(_ context.Context, ref string, _ []byte) (*oci.CachedArtifact, error) {
	if a, ok := s.assets[ref]; ok {
		return a, nil
	}
	for _, a := range s.assets {
		return a, nil
	}
	return nil, oci.ErrInvalidReference
}

func postgresSchemaAssets(digest string) *oci.CachedArtifact {
	pgSchema := json.RawMessage(`{
		"$schema": "https://json-schema.org/draft/2020-12/schema",
		"type": "object",
		"required": ["version", "storageGb"],
		"additionalProperties": false,
		"properties": {
			"version": { "type": "string", "enum": ["15", "16", "17"] },
			"storageGb": { "type": "integer", "minimum": 1, "maximum": 500 },
			"backup": {
				"type": "object",
				"properties": {
					"enabled": { "type": "boolean" },
					"retentionDays": { "type": "integer", "minimum": 1 }
				}
			}
		}
	}`)
	manifest := &oci.Manifest{
		Name:             "postgres",
		Version:          "1.0.0",
		PluginAPIVersion: "1.0",
		ComponentTypes: []oci.ComponentTypeManifest{{
			ID:             "postgres",
			DisplayName:    "PostgreSQL",
			SchemaVersion:  2,
			SettingsSchema: pgSchema,
			Outputs: []oci.OutputManifest{
				{Name: "host", Sensitive: false},
				{Name: "password", Sensitive: true},
			},
		}},
	}
	return &oci.CachedArtifact{
		Digest:    digest,
		Manifest:  manifest,
		Summaries: manifest.ToStatusSummaries(),
	}
}

func readyPluginWithScope(name string, phase spec.PluginPhase, scope spec.PluginScope, digest string) spec.Plugin {
	return spec.Plugin{
		Name: name,
		Spec: spec.PluginSpec{
			Ref:     "ghcr.io/moonrakeproject/plugin-" + name + ":1.0.0",
			Scope:   scope,
			Enabled: boolPtr(true),
		},
		Status: spec.PluginStatus{
			Phase:          phase,
			Version:        "1.0.0",
			ResolvedDigest: digest,
			ComponentTypes: []spec.PluginComponentTypeSummary{{
				ID:            "postgres",
				DisplayName:   "PostgreSQL",
				SchemaVersion: 2,
			}},
		},
	}
}

func TestPluginComponentCreateAndPatchValidation(t *testing.T) {
	digest := "sha256:" + strings.Repeat("a", 64)
	pgPlugin := readyPluginWithScope(
		"postgres",
		spec.PluginPhaseReady,
		spec.PluginScope{Type: spec.PluginScopeProjects, Projects: []string{"demo"}},
		digest,
	)
	notReadyPlugin := readyPluginWithScope(
		"redis",
		spec.PluginPhaseInstalling,
		spec.PluginScope{Type: spec.PluginScopeCluster},
		digest,
	)
	reg := &stubPluginRegistry{
		assets: map[string]*oci.CachedArtifact{
			mustRefWithDigest(t, pgPlugin.Spec.Ref, digest): postgresSchemaAssets(digest),
		},
	}

	items := []any{
		project("demo"),
		project("other"),
		pgPlugin,
		notReadyPlugin,
	}
	s := newTestServerWithOpts(t, admin, adminPolicy, []api.Option{api.WithPluginRegistry(reg)}, items...)

	// Reject out-of-scope plugin for project "other".
	s.rec.reset()
	rec := s.do(t, http.MethodPost, "/api/projects/other/components", map[string]any{
		"name":          "db",
		"plugin":        "postgres",
		"componentType": "postgres",
		"settings":      map[string]any{"version": "16", "storageGb": 20},
	})
	if rec.Code != http.StatusForbidden {
		t.Fatalf("out-of-scope create = %d %s, want 403", rec.Code, rec.Body.String())
	}
	if s.rec.has(admin.User, "create", "component") {
		t.Fatal("out-of-scope create must not write to state")
	}

	// Reject plugin that is not Ready.
	rec = s.do(t, http.MethodPost, "/api/projects/demo/components", map[string]any{
		"name":          "cache",
		"plugin":        "redis",
		"componentType": "postgres",
		"settings":      map[string]any{"version": "16", "storageGb": 20},
	})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("non-ready plugin create = %d %s, want 400", rec.Code, rec.Body.String())
	}

	// Reject undeclared componentType.
	rec = s.do(t, http.MethodPost, "/api/projects/demo/components", map[string]any{
		"name":          "db",
		"plugin":        "postgres",
		"componentType": "mysql",
		"settings":      map[string]any{"version": "16", "storageGb": 20},
	})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("undeclared componentType create = %d %s, want 400", rec.Code, rec.Body.String())
	}

	// Reject invalid settings against JSON Schema 2020-12.
	s.rec.reset()
	rec = s.do(t, http.MethodPost, "/api/projects/demo/components", map[string]any{
		"name":          "db",
		"plugin":        "postgres",
		"componentType": "postgres",
		"settings":      map[string]any{"version": "14", "storageGb": 0},
	})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("invalid schema create = %d %s, want 400", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "settings validation failed") {
		t.Fatalf("expected clear schema validation message, got %s", rec.Body.String())
	}
	if s.rec.has(admin.User, "create", "component") {
		t.Fatal("invalid schema create must not write to state")
	}

	// Create valid plugin-backed component.
	s.rec.reset()
	rec = s.do(t, http.MethodPost, "/api/projects/demo/components", map[string]any{
		"name":          "Primary-DB",
		"plugin":        "postgres",
		"componentType": "postgres",
		"settings": map[string]any{
			"version":   "16",
			"storageGb": 20,
			"backup":    map[string]any{"enabled": true, "retentionDays": 7},
		},
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("valid plugin component create = %d %s, want 201", rec.Code, rec.Body.String())
	}
	if !s.rec.has(admin.User, "create", "component") {
		t.Fatalf("expected user create component, got %+v", s.rec.snapshot())
	}

	var created api.ComponentResponse
	if err := json.NewDecoder(rec.Body).Decode(&created); err != nil {
		t.Fatalf("decode created component: %v", err)
	}
	if created.Name != "primary-db" || created.Plugin != "postgres" || created.ComponentType != "postgres" || created.SchemaVersion != 2 {
		t.Fatalf("created component response = %+v", created)
	}
	if len(created.Settings) == 0 {
		t.Fatalf("expected settings in ComponentResponse, got empty")
	}

	stored, err := s.state.Components().Get(context.Background(), "demo", "primary-db")
	if err != nil {
		t.Fatalf("get stored component: %v", err)
	}
	if stored.Labels["moonrake.io/plugin"] != "postgres" {
		t.Fatalf("expected label moonrake.io/plugin=postgres, got %+v", stored.Labels)
	}
	if stored.Spec.Plugin != "postgres" || stored.Spec.ComponentType != "postgres" || stored.Spec.SchemaVersion != 2 {
		t.Fatalf("stored spec = %+v", stored.Spec)
	}

	// Patch with invalid settings must fail with 400 before writing.
	s.rec.reset()
	rec = s.do(t, http.MethodPatch, "/api/projects/demo/components/primary-db", map[string]any{
		"settings": map[string]any{"version": "16", "storageGb": 9999},
	})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("invalid patch settings = %d %s, want 400", rec.Code, rec.Body.String())
	}
	if s.rec.has(admin.User, "update", "component") {
		t.Fatal("invalid patch must not write to state")
	}

	// Patch with valid settings succeeds as signed-in user.
	s.rec.reset()
	rec = s.do(t, http.MethodPatch, "/api/projects/demo/components/primary-db", map[string]any{
		"settings": map[string]any{
			"version":   "17",
			"storageGb": 50,
			"backup":    map[string]any{"enabled": true, "retentionDays": 14},
		},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("valid patch settings = %d %s, want 200", rec.Code, rec.Body.String())
	}
	if !s.rec.has(admin.User, "update", "component") {
		t.Fatalf("expected user update component, got %+v", s.rec.snapshot())
	}
	var patched api.ComponentResponse
	if err := json.NewDecoder(rec.Body).Decode(&patched); err != nil {
		t.Fatalf("decode patched: %v", err)
	}
	var patchedSettings map[string]any
	if err := json.Unmarshal(patched.Settings, &patchedSettings); err != nil || patchedSettings["version"] != "17" {
		t.Fatalf("patched settings = %s, err=%v", string(patched.Settings), err)
	}
}

func TestPluginInstanceSettingsOverrideAndOutputSanitization(t *testing.T) {
	digest := "sha256:" + strings.Repeat("b", 64)
	pgPlugin := readyPluginWithScope(
		"postgres",
		spec.PluginPhaseReady,
		spec.PluginScope{Type: spec.PluginScopeCluster},
		digest,
	)
	reg := &stubPluginRegistry{
		assets: map[string]*oci.CachedArtifact{
			mustRefWithDigest(t, pgPlugin.Spec.Ref, digest): postgresSchemaAssets(digest),
		},
	}

	comp := spec.Component{
		Name:    "db",
		Project: "demo",
		Labels:  map[string]string{"moonrake.io/plugin": "postgres"},
		Spec: spec.ComponentSpec{
			Plugin:        "postgres",
			ComponentType: "postgres",
			SchemaVersion: 2,
			Settings:      json.RawMessage(`{"version":"16","storageGb":20,"backup":{"enabled":true,"retentionDays":7}}`),
		},
	}
	inst := spec.Instance{
		Name:        "db",
		Project:     "demo",
		Environment: "staging",
		Labels:      map[string]string{"moonrake.io/plugin": "postgres"},
		Spec: spec.InstanceSpec{
			Component:     "db",
			SchemaVersion: 2,
			Settings:      json.RawMessage(`{"storageGb":40}`),
		},
		Status: spec.InstanceStatus{
			Phase: spec.PhaseRunning,
			Runtime: &spec.WorkloadStatus{
				Revision: 3,
				Image:    "postgres:16",
			},
			ComponentOutputs: map[string]spec.OutputValue{
				"host":     {Value: "db.demo-staging.svc", Sensitive: false},
				"password": {Value: "super-secret-value-must-never-leak", Sensitive: true},
			},
		},
	}

	items := []any{project("demo"), environment("demo", "staging"), pgPlugin, comp, inst}

	// Verify deployer without instances.update cannot patch settings.
	deployerPolicy := testPolicy{
		{Subject: alice.User, Action: rbac.ActionInstancesRead, Level: driver.ScopeEnvironment, Project: "demo", Environment: "staging"},
		{Subject: alice.User, Action: rbac.ActionInstancesDeploy, Level: driver.ScopeEnvironment, Project: "demo", Environment: "staging"},
	}
	sDenied := newTestServerWithOpts(t, alice, deployerPolicy, []api.Option{api.WithPluginRegistry(reg)}, items...)
	if rec := sDenied.do(t, http.MethodPatch, "/api/projects/demo/environments/staging/instances/db", map[string]any{
		"settings": map[string]any{"storageGb": 100},
	}); rec.Code != http.StatusForbidden {
		t.Fatalf("patch instance settings without update permission = %d %s, want 403", rec.Code, rec.Body.String())
	}

	s := newTestServerWithOpts(t, admin, adminPolicy, []api.Option{api.WithPluginRegistry(reg)}, items...)

	rec := s.do(t, http.MethodGet, "/api/projects/demo/environments/staging/instances/db", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("get instance = %d %s", rec.Code, rec.Body.String())
	}
	rawBody := rec.Body.String()
	if strings.Contains(rawBody, "super-secret-value-must-never-leak") {
		t.Fatalf("sensitive output value leaked in GET instance response: %s", rawBody)
	}
	var got api.InstanceResponse
	if err := json.Unmarshal([]byte(rawBody), &got); err != nil {
		t.Fatalf("decode instance: %v", err)
	}
	if got.SchemaVersion != 2 || got.Status.Runtime == nil || got.Status.Runtime.Revision != 3 {
		t.Fatalf("instance response metadata = %+v", got)
	}
	if got.ComponentOutputs["host"].Value != "db.demo-staging.svc" || got.ComponentOutputs["host"].Sensitive {
		t.Fatalf("non-sensitive output = %+v", got.ComponentOutputs["host"])
	}
	if !got.ComponentOutputs["password"].Sensitive || got.ComponentOutputs["password"].Value != "" {
		t.Fatalf("sensitive output = %+v", got.ComponentOutputs["password"])
	}

	// Verify listInstances never leaks sensitive outputs.
	rec = s.do(t, http.MethodGet, "/api/projects/demo/environments/staging/instances", nil)
	if rec.Code != http.StatusOK || strings.Contains(rec.Body.String(), "super-secret-value-must-never-leak") {
		t.Fatalf("list instances leaked secret or failed: %d %s", rec.Code, rec.Body.String())
	}

	// Patch per-environment override: deep-merging with Component.spec.settings supplies required "version".
	s.rec.reset()
	rec = s.do(t, http.MethodPatch, "/api/projects/demo/environments/staging/instances/db", map[string]any{
		"settings": map[string]any{
			"storageGb": 100,
			"backup":    map[string]any{"retentionDays": 30},
		},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("valid instance settings override = %d %s, want 200", rec.Code, rec.Body.String())
	}
	if !s.rec.has(admin.User, "update", "instance") {
		t.Fatalf("expected user update instance, got %+v", s.rec.snapshot())
	}
	if strings.Contains(rec.Body.String(), "super-secret-value-must-never-leak") {
		t.Fatalf("sensitive output leaked in PATCH instance response")
	}

	// Patch override that violates JSON Schema after deep-merge must fail with 400 before writing.
	s.rec.reset()
	rec = s.do(t, http.MethodPatch, "/api/projects/demo/environments/staging/instances/db", map[string]any{
		"settings": map[string]any{
			"backup": map[string]any{"retentionDays": 0},
		},
	})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("invalid instance settings override = %d %s, want 400", rec.Code, rec.Body.String())
	}
	if s.rec.has(admin.User, "update", "instance") {
		t.Fatal("invalid instance override must not write to state")
	}
}

func postgresProviderSchemaAssets(digest string) *oci.CachedArtifact {
	baseSchema := json.RawMessage(`{
		"$schema": "https://json-schema.org/draft/2020-12/schema",
		"type": "object",
		"required": ["version", "storageGb"],
		"additionalProperties": false,
		"properties": {
			"version": { "type": "string", "enum": ["15", "16", "17"] },
			"storageGb": { "type": "integer", "minimum": 1, "maximum": 500 }
		}
	}`)
	cnpgSchema := json.RawMessage(`{
		"$schema": "https://json-schema.org/draft/2020-12/schema",
		"type": "object",
		"required": ["version", "instances"],
		"additionalProperties": false,
		"properties": {
			"version": { "type": "string", "enum": ["15", "16", "17"] },
			"instances": { "type": "integer", "minimum": 1, "maximum": 10 },
			"poolerMode": { "type": "string", "enum": ["transaction", "session"] }
		}
	}`)
	manifest := &oci.Manifest{
		Name:             "postgres",
		Version:          "1.0.0",
		PluginAPIVersion: "1.0",
		ComponentTypes: []oci.ComponentTypeManifest{{
			ID:             "postgres",
			DisplayName:    "PostgreSQL",
			SchemaVersion:  2,
			SettingsSchema: baseSchema,
			Provisions: []oci.ProvisionSpec{
				{
					ID:          "builtin",
					DisplayName: "Built-in",
					Resource: &oci.CoreResourceSpec{
						Kind:     oci.CoreResourceDatabase,
						Database: &oci.DatabaseResourceSpec{Engine: oci.DatabaseEnginePostgres},
					},
				},
				{
					ID:             "cnpg",
					DisplayName:    "CloudNativePG",
					Runtime:        "kubernetes",
					Config:         json.RawMessage(`{"kind":"Cluster"}`),
					SettingsSchema: cnpgSchema,
				},
			},
		}},
	}
	return &oci.CachedArtifact{
		Digest:    digest,
		Manifest:  manifest,
		Summaries: manifest.ToStatusSummaries(),
	}
}

func TestPluginComponentProviderEffectiveSettingsSchema(t *testing.T) {
	digest := "sha256:" + strings.Repeat("e", 64)
	pgPlugin := postgresPluginWithProviders(digest)
	reg := &stubPluginRegistry{
		assets: map[string]*oci.CachedArtifact{
			mustRefWithDigest(t, pgPlugin.Spec.Ref, digest): postgresProviderSchemaAssets(digest),
		},
	}

	// Pre-seeded components & instances for testing instance patch & changeset staging paths.
	flexComp := spec.Component{
		Name:    "flex-db",
		Project: "demo",
		Labels:  map[string]string{"moonrake.io/plugin": "postgres"},
		Spec: spec.ComponentSpec{
			Plugin:        "postgres",
			ComponentType: "postgres",
			SchemaVersion: 2,
			Settings:      json.RawMessage(`{"version":"16"}`),
		},
	}
	flexInst := spec.Instance{
		Name:        "flex-db",
		Project:     "demo",
		Environment: "staging",
		Spec:        spec.InstanceSpec{Component: "flex-db"},
	}

	pinnedComp := spec.Component{
		Name:    "pinned-db",
		Project: "demo",
		Labels:  map[string]string{"moonrake.io/plugin": "postgres"},
		Spec: spec.ComponentSpec{
			Plugin:        "postgres",
			ComponentType: "postgres",
			SchemaVersion: 2,
			Settings:      json.RawMessage(`{"version":"16"}`),
		},
	}
	pinnedInst := spec.Instance{
		Name:        "pinned-db",
		Project:     "demo",
		Environment: "staging",
		Spec:        spec.InstanceSpec{Component: "pinned-db"},
		Status:      spec.InstanceStatus{Provider: "cnpg"},
	}

	inheritedComp := spec.Component{
		Name:    "inherited-db",
		Project: "demo",
		Labels:  map[string]string{"moonrake.io/plugin": "postgres"},
		Spec: spec.ComponentSpec{
			Plugin:        "postgres",
			ComponentType: "postgres",
			Provider:      "cnpg",
			SchemaVersion: 2,
			Settings:      json.RawMessage(`{"version":"16","instances":2}`),
		},
	}
	inheritedInst := spec.Instance{
		Name:        "inherited-db",
		Project:     "demo",
		Environment: "staging",
		Spec:        spec.InstanceSpec{Component: "inherited-db"},
	}

	items := []any{
		project("demo"),
		environment("demo", "staging"),
		pgPlugin,
		flexComp, flexInst,
		pinnedComp, pinnedInst,
		inheritedComp, inheritedInst,
	}
	s := newTestServerWithOpts(t, admin, adminPolicy, []api.Option{api.WithPluginRegistry(reg)}, items...)

	// --- Component create ---
	// 1. Accept cnpg-specific settings (invalid under base schema) when provider=cnpg.
	rec := s.do(t, http.MethodPost, "/api/projects/demo/components", map[string]any{
		"name":          "cnpg-db",
		"plugin":        "postgres",
		"componentType": "postgres",
		"provider":      "cnpg",
		"settings":      map[string]any{"version": "16", "instances": 3, "poolerMode": "transaction"},
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("create cnpg component with cnpg settings = %d %s, want 201", rec.Code, rec.Body.String())
	}

	// 2. Reject base-only settings when provider=cnpg.
	s.rec.reset()
	rec = s.do(t, http.MethodPost, "/api/projects/demo/components", map[string]any{
		"name":          "cnpg-bad",
		"plugin":        "postgres",
		"componentType": "postgres",
		"provider":      "cnpg",
		"settings":      map[string]any{"version": "16", "storageGb": 20},
	})
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "settings validation failed") {
		t.Fatalf("create cnpg component with base-only settings = %d %s, want 400 settings validation failed", rec.Code, rec.Body.String())
	}
	if s.rec.has(admin.User, "create", "component") {
		t.Fatal("invalid cnpg component create must not write to state")
	}

	// 3. Provider without custom schema (builtin) falls back to base schema.
	rec = s.do(t, http.MethodPost, "/api/projects/demo/components", map[string]any{
		"name":          "builtin-db",
		"plugin":        "postgres",
		"componentType": "postgres",
		"provider":      "builtin",
		"settings":      map[string]any{"version": "16", "storageGb": 30},
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("create builtin component with base settings = %d %s, want 201", rec.Code, rec.Body.String())
	}
	rec = s.do(t, http.MethodPost, "/api/projects/demo/components", map[string]any{
		"name":          "builtin-bad",
		"plugin":        "postgres",
		"componentType": "postgres",
		"provider":      "builtin",
		"settings":      map[string]any{"version": "16", "instances": 3},
	})
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "settings validation failed") {
		t.Fatalf("create builtin component with cnpg settings = %d %s, want 400", rec.Code, rec.Body.String())
	}

	// --- Component patch ---
	// 4. Patch cnpg component with valid cnpg settings succeeds.
	rec = s.do(t, http.MethodPatch, "/api/projects/demo/components/cnpg-db", map[string]any{
		"settings": map[string]any{"version": "17", "instances": 5, "poolerMode": "session"},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("patch cnpg component with valid cnpg settings = %d %s, want 200", rec.Code, rec.Body.String())
	}

	// 5. Patch cnpg component with base-only settings or out-of-range cnpg settings fails.
	s.rec.reset()
	rec = s.do(t, http.MethodPatch, "/api/projects/demo/components/cnpg-db", map[string]any{
		"settings": map[string]any{"version": "17", "storageGb": 50},
	})
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "settings validation failed") {
		t.Fatalf("patch cnpg component with base-only settings = %d %s, want 400", rec.Code, rec.Body.String())
	}
	rec = s.do(t, http.MethodPatch, "/api/projects/demo/components/cnpg-db", map[string]any{
		"settings": map[string]any{"version": "17", "instances": 99},
	})
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "settings validation failed") {
		t.Fatalf("patch cnpg component with instances=99 = %d %s, want 400", rec.Code, rec.Body.String())
	}
	if s.rec.has(admin.User, "update", "component") {
		t.Fatal("invalid cnpg component patch must not write to state")
	}

	// --- Instance patch ---
	// 6. Inherited comp.Spec.Provider=cnpg validates instance settings against cnpg schema.
	rec = s.do(t, http.MethodPatch, "/api/projects/demo/environments/staging/instances/inherited-db", map[string]any{
		"settings": map[string]any{"instances": 4},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("patch inherited cnpg instance with cnpg settings = %d %s, want 200", rec.Code, rec.Body.String())
	}
	rec = s.do(t, http.MethodPatch, "/api/projects/demo/environments/staging/instances/inherited-db", map[string]any{
		"settings": map[string]any{"storageGb": 40},
	})
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "settings validation failed") {
		t.Fatalf("patch inherited cnpg instance with base-only settings = %d %s, want 400", rec.Code, rec.Body.String())
	}

	// 7. Simultaneous provider + settings patch on unlocked instance validates against requested provider.
	rec = s.do(t, http.MethodPatch, "/api/projects/demo/environments/staging/instances/flex-db", map[string]any{
		"provider": "cnpg",
		"settings": map[string]any{"storageGb": 40},
	})
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "settings validation failed") {
		t.Fatalf("patch flex-db with provider=cnpg and base-only settings = %d %s, want 400", rec.Code, rec.Body.String())
	}
	rec = s.do(t, http.MethodPatch, "/api/projects/demo/environments/staging/instances/flex-db", map[string]any{
		"provider": "cnpg",
		"settings": map[string]any{"instances": 3, "poolerMode": "transaction"},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("patch flex-db with provider=cnpg and cnpg settings = %d %s, want 200", rec.Code, rec.Body.String())
	}

	// 8. Subsequent settings-only patch on flex-db uses its stored Spec.Provider=cnpg.
	rec = s.do(t, http.MethodPatch, "/api/projects/demo/environments/staging/instances/flex-db", map[string]any{
		"settings": map[string]any{"storageGb": 40},
	})
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "settings validation failed") {
		t.Fatalf("patch flex-db settings with stored Spec.Provider=cnpg and base settings = %d %s, want 400", rec.Code, rec.Body.String())
	}

	// 9. Clearing unlocked Spec.Provider to "" in the same patch falls back to base schema.
	rec = s.do(t, http.MethodPatch, "/api/projects/demo/environments/staging/instances/flex-db", map[string]any{
		"provider": "",
		"settings": map[string]any{"storageGb": 40},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("patch flex-db clearing provider with base settings = %d %s, want 200", rec.Code, rec.Body.String())
	}

	// 10. Pinned Status.Provider=cnpg (even with empty Spec.Provider & comp.Spec.Provider) validates against cnpg schema.
	rec = s.do(t, http.MethodPatch, "/api/projects/demo/environments/staging/instances/pinned-db", map[string]any{
		"settings": map[string]any{"storageGb": 40},
	})
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "settings validation failed") {
		t.Fatalf("patch pinned-db with base-only settings = %d %s, want 400", rec.Code, rec.Body.String())
	}
	rec = s.do(t, http.MethodPatch, "/api/projects/demo/environments/staging/instances/pinned-db", map[string]any{
		"settings": map[string]any{"instances": 4},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("patch pinned-db with cnpg settings = %d %s, want 200", rec.Code, rec.Body.String())
	}

	// --- Staged changeset instance changes ---
	// 11. Staged component create with provider=cnpg validates staged instance settings against cnpg schema.
	rec = s.do(t, http.MethodPut, "/api/projects/demo/environments/staging/changeset/changes/component/staged-db", map[string]any{
		"operation": "create",
		"patch": map[string]any{
			"name":          "staged-db",
			"plugin":        "postgres",
			"componentType": "postgres",
			"provider":      "cnpg",
			"settings":      map[string]any{"version": "16", "instances": 2},
		},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("stage component create with cnpg = %d %s, want 200", rec.Code, rec.Body.String())
	}
	rec = s.do(t, http.MethodPut, "/api/projects/demo/environments/staging/changeset/changes/instance/staged-db", map[string]any{
		"operation": "update",
		"patch":     map[string]any{"settings": map[string]any{"storageGb": 40}},
	})
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "settings validation failed") {
		t.Fatalf("stage instance base-only settings for staged cnpg component = %d %s, want 400", rec.Code, rec.Body.String())
	}
	rec = s.do(t, http.MethodPut, "/api/projects/demo/environments/staging/changeset/changes/instance/staged-db", map[string]any{
		"operation": "update",
		"patch":     map[string]any{"settings": map[string]any{"instances": 6, "poolerMode": "session"}},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("stage instance cnpg settings for staged cnpg component = %d %s, want 200", rec.Code, rec.Body.String())
	}

	// 12. Two-step staged instance update: stage provider=cnpg first, then stage cnpg settings (and reject base-only).
	rec = s.do(t, http.MethodPut, "/api/projects/demo/environments/staging/changeset/changes/instance/flex-db", map[string]any{
		"operation": "update",
		"patch":     map[string]any{"provider": "cnpg"},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("stage flex-db provider=cnpg = %d %s, want 200", rec.Code, rec.Body.String())
	}
	rec = s.do(t, http.MethodPut, "/api/projects/demo/environments/staging/changeset/changes/instance/flex-db", map[string]any{
		"operation": "update",
		"patch":     map[string]any{"settings": map[string]any{"storageGb": 40}},
	})
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "settings validation failed") {
		t.Fatalf("stage flex-db base-only settings after staged provider=cnpg = %d %s, want 400", rec.Code, rec.Body.String())
	}
	rec = s.do(t, http.MethodPut, "/api/projects/demo/environments/staging/changeset/changes/instance/flex-db", map[string]any{
		"operation": "update",
		"patch":     map[string]any{"settings": map[string]any{"instances": 3}},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("stage flex-db cnpg settings after staged provider=cnpg = %d %s, want 200", rec.Code, rec.Body.String())
	}
	// Changing staged provider to builtin re-validates previously staged cnpg settings and rejects them.
	rec = s.do(t, http.MethodPut, "/api/projects/demo/environments/staging/changeset/changes/instance/flex-db", map[string]any{
		"operation": "update",
		"patch":     map[string]any{"provider": "builtin"},
	})
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "settings validation failed") {
		t.Fatalf("stage flex-db provider=builtin with incompatible staged cnpg settings = %d %s, want 400", rec.Code, rec.Body.String())
	}

	// 13. Staged instance update on live pinned-db (Status.Provider=cnpg) validates against cnpg schema.
	rec = s.do(t, http.MethodPut, "/api/projects/demo/environments/staging/changeset/changes/instance/pinned-db", map[string]any{
		"operation": "update",
		"patch":     map[string]any{"settings": map[string]any{"storageGb": 40}},
	})
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "settings validation failed") {
		t.Fatalf("stage pinned-db base-only settings = %d %s, want 400", rec.Code, rec.Body.String())
	}
	rec = s.do(t, http.MethodPut, "/api/projects/demo/environments/staging/changeset/changes/instance/pinned-db", map[string]any{
		"operation": "update",
		"patch":     map[string]any{"settings": map[string]any{"instances": 5}},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("stage pinned-db cnpg settings = %d %s, want 200", rec.Code, rec.Body.String())
	}

	// 14. Staged instance update on live inherited-db (comp.Spec.Provider=cnpg) validates against cnpg schema.
	rec = s.do(t, http.MethodPut, "/api/projects/demo/environments/staging/changeset/changes/instance/inherited-db", map[string]any{
		"operation": "update",
		"patch":     map[string]any{"settings": map[string]any{"storageGb": 40}},
	})
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "settings validation failed") {
		t.Fatalf("stage inherited-db base-only settings = %d %s, want 400", rec.Code, rec.Body.String())
	}
	rec = s.do(t, http.MethodPut, "/api/projects/demo/environments/staging/changeset/changes/instance/inherited-db", map[string]any{
		"operation": "update",
		"patch":     map[string]any{"settings": map[string]any{"instances": 5}},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("stage inherited-db cnpg settings = %d %s, want 200", rec.Code, rec.Body.String())
	}
}
