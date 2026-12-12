package api_test

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	apiextensionsv1 "k8s.io/apiextensions-apiserver/pkg/apis/apiextensions/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"sigs.k8s.io/controller-runtime/pkg/client"

	moonrakev1alpha1 "github.com/moonrakeproject/moonrake/apps/operator/api/v1alpha1"

	"github.com/moonrakeproject/moonrake/apps/backend/internal/api"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/authz/authztest"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/oci"
)

type stubPluginRegistry struct {
	assets map[string]*oci.CachedAssets
}

func (s *stubPluginRegistry) Inspect(_ context.Context, _ string, _ []byte) (*oci.InspectResult, error) {
	return nil, nil
}

func (s *stubPluginRegistry) FetchAssets(_ context.Context, ref string, _ []byte) (*oci.CachedAssets, error) {
	if a, ok := s.assets[ref]; ok {
		return a, nil
	}
	for _, a := range s.assets {
		return a, nil
	}
	return nil, oci.ErrInvalidReference
}

func postgresSchemaAssets(digest string) *oci.CachedAssets {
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
	return &oci.CachedAssets{
		Digest:    digest,
		Manifest:  manifest,
		Summaries: manifest.ToStatusSummaries(),
	}
}

func readyPluginWithScope(name string, phase moonrakev1alpha1.PluginPhase, scope moonrakev1alpha1.PluginScope, digest string) *moonrakev1alpha1.Plugin {
	return &moonrakev1alpha1.Plugin{
		ObjectMeta: metav1.ObjectMeta{Name: name},
		Spec: moonrakev1alpha1.PluginSpec{
			Ref:     "ghcr.io/moonrakeproject/plugin-" + name + ":1.0.0",
			Scope:   scope,
			Enabled: boolPtr(true),
		},
		Status: moonrakev1alpha1.PluginStatus{
			Phase:          phase,
			Version:        "1.0.0",
			ResolvedDigest: digest,
			ComponentTypes: []moonrakev1alpha1.PluginComponentTypeSummary{{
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
		moonrakev1alpha1.PluginPhaseReady,
		moonrakev1alpha1.PluginScope{Type: moonrakev1alpha1.PluginScopeProjects, Projects: []string{"demo"}},
		digest,
	)
	notReadyPlugin := readyPluginWithScope(
		"redis",
		moonrakev1alpha1.PluginPhaseInstalling,
		moonrakev1alpha1.PluginScope{Type: moonrakev1alpha1.PluginScopeCluster},
		digest,
	)
	reg := &stubPluginRegistry{
		assets: map[string]*oci.CachedAssets{
			oci.RefWithDigest(pgPlugin.Spec.Ref, digest): postgresSchemaAssets(digest),
		},
	}

	objs := []client.Object{
		project("demo"),
		project("other"),
		pgPlugin,
		notReadyPlugin,
	}
	s := newTestServerWithOpts(t, admin, adminPolicy, []api.Option{api.WithPluginRegistry(reg)}, objs...)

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
	if s.rec.has(admin.User, "create", "v1alpha1.Component") {
		t.Fatal("out-of-scope create must not write to kubernetes")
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

	// Reject invalid settings against JSON Schema 2020-12 (missing required field + minimum violation).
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
	if s.rec.has(admin.User, "create", "v1alpha1.Component") {
		t.Fatal("invalid schema create must not write to kubernetes")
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
	if !s.rec.has(admin.User, "create", "v1alpha1.Component") {
		t.Fatalf("expected userClient create v1alpha1.Component, got %+v", s.rec.snapshot())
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

	var stored moonrakev1alpha1.Component
	if err := s.cl.Get(context.Background(), client.ObjectKey{Namespace: "demo", Name: "primary-db"}, &stored); err != nil {
		t.Fatalf("get stored component: %v", err)
	}
	if stored.Labels[moonrakev1alpha1.LabelPlugin] != "postgres" {
		t.Fatalf("expected label %s=postgres, got %+v", moonrakev1alpha1.LabelPlugin, stored.Labels)
	}
	if stored.Spec.Plugin != "postgres" || stored.Spec.ComponentType != "postgres" || stored.Spec.SchemaVersion != 2 {
		t.Fatalf("stored spec = %+v", stored.Spec)
	}

	// Patch with invalid settings must fail with 400 before writing to K8s.
	s.rec.reset()
	rec = s.do(t, http.MethodPatch, "/api/projects/demo/components/primary-db", map[string]any{
		"settings": map[string]any{"version": "16", "storageGb": 9999},
	})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("invalid patch settings = %d %s, want 400", rec.Code, rec.Body.String())
	}
	if s.rec.has(admin.User, "patch", "v1alpha1.Component") {
		t.Fatal("invalid patch must not write to kubernetes")
	}

	// Patch with valid settings succeeds via userClient.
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
	if !s.rec.has(admin.User, "patch", "v1alpha1.Component") {
		t.Fatalf("expected userClient patch v1alpha1.Component, got %+v", s.rec.snapshot())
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
		moonrakev1alpha1.PluginPhaseReady,
		moonrakev1alpha1.PluginScope{Type: moonrakev1alpha1.PluginScopeCluster},
		digest,
	)
	reg := &stubPluginRegistry{
		assets: map[string]*oci.CachedAssets{
			oci.RefWithDigest(pgPlugin.Spec.Ref, digest): postgresSchemaAssets(digest),
		},
	}

	comp := &moonrakev1alpha1.Component{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "db",
			Namespace: "demo",
			Labels:    map[string]string{moonrakev1alpha1.LabelPlugin: "postgres"},
		},
		Spec: moonrakev1alpha1.ComponentSpec{
			Plugin:        "postgres",
			ComponentType: "postgres",
			SchemaVersion: 2,
			Settings:      &apiextensionsv1.JSON{Raw: []byte(`{"version":"16","storageGb":20,"backup":{"enabled":true,"retentionDays":7}}`)},
		},
	}
	inst := &moonrakev1alpha1.Instance{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "db",
			Namespace: "demo-staging",
			Labels:    map[string]string{moonrakev1alpha1.LabelPlugin: "postgres"},
		},
		Spec: moonrakev1alpha1.InstanceSpec{
			Component:     "db",
			SchemaVersion: 2,
			Settings:      &apiextensionsv1.JSON{Raw: []byte(`{"storageGb":40}`)},
		},
		Status: moonrakev1alpha1.InstanceStatus{
			Phase: moonrakev1alpha1.PhaseRunning,
			HelmRelease: &moonrakev1alpha1.HelmReleaseStatus{
				ReleaseName:  "db",
				Revision:     3,
				ChartVersion: "1.0.0",
			},
			ComponentOutputs: map[string]moonrakev1alpha1.OutputValue{
				"host":     {Value: "db.demo-staging.svc", Sensitive: false},
				"password": {Value: "super-secret-value-must-never-leak", Sensitive: true},
			},
		},
	}

	objs := []client.Object{project("demo"), environment("demo", "staging"), pgPlugin, comp, inst}

	// Verify deployer without patchInstances cannot patch settings.
	deployerPolicy := authztest.Policy{
		{Subject: alice.User, Verb: "get", Group: "moonrake.io", Resource: "instances", Namespace: "demo-staging"},
		{Subject: alice.User, Verb: "update", Group: "moonrake.io", Resource: "instances", Subresource: "deploy", Namespace: "demo-staging"},
	}
	sDenied := newTestServerWithOpts(t, alice, deployerPolicy, []api.Option{api.WithPluginRegistry(reg)}, objs...)
	if rec := sDenied.do(t, http.MethodPatch, "/api/projects/demo/environments/staging/instances/db", map[string]any{
		"settings": map[string]any{"storageGb": 100},
	}); rec.Code != http.StatusForbidden {
		t.Fatalf("patch instance settings without patch permission = %d %s, want 403", rec.Code, rec.Body.String())
	}

	// Admin (full access) verifies GET output sanitization and PATCH deep-merge validation.
	s := newTestServerWithOpts(t, admin, adminPolicy, []api.Option{api.WithPluginRegistry(reg)}, objs...)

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
	if got.SchemaVersion != 2 || got.HelmRelease == nil || got.HelmRelease.Revision != 3 {
		t.Fatalf("instance response metadata = %+v", got)
	}
	if got.ComponentOutputs["host"].Value != "db.demo-staging.svc" || got.ComponentOutputs["host"].Sensitive {
		t.Fatalf("non-sensitive output = %+v", got.ComponentOutputs["host"])
	}
	if !got.ComponentOutputs["password"].Sensitive || got.ComponentOutputs["password"].Value != "" {
		t.Fatalf("sensitive output = %+v", got.ComponentOutputs["password"])
	}

	// Also verify listInstances never leaks sensitive outputs.
	rec = s.do(t, http.MethodGet, "/api/projects/demo/environments/staging/instances", nil)
	if rec.Code != http.StatusOK || strings.Contains(rec.Body.String(), "super-secret-value-must-never-leak") {
		t.Fatalf("list instances leaked secret or failed: %d %s", rec.Code, rec.Body.String())
	}

	// Patch per-environment override: only overriding storageGb & backup.retentionDays succeeds
	// because deep-merging with Component.spec.settings supplies required "version".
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
	if !s.rec.has(admin.User, "patch", "v1alpha1.Instance") {
		t.Fatalf("expected userClient patch v1alpha1.Instance, got %+v", s.rec.snapshot())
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
	if s.rec.has(admin.User, "patch", "v1alpha1.Instance") {
		t.Fatal("invalid instance override must not write to kubernetes")
	}
}
