package api_test

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/moonrakeproject/moonrake/apps/server/internal/api"
	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/packages/core/oci"
	"github.com/moonrakeproject/moonrake/packages/core/rbac"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
)

func decodeChangeset(t *testing.T, body []byte) api.ChangesetResponse {
	t.Helper()
	var resp api.ChangesetResponse
	if err := json.Unmarshal(body, &resp); err != nil {
		t.Fatalf("decode ChangesetResponse: %v (body=%s)", err, string(body))
	}
	return resp
}

func TestChangesetGetEmpty(t *testing.T) {
	s := newTestServer(t, admin, adminPolicy, project("demo"), environment("demo", "staging"))

	rec := s.do(t, http.MethodGet, "/api/projects/demo/environments/staging/changeset", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET empty changeset = %d %s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), `"changes":[]`) {
		t.Fatalf("expected non-nil empty changes array in JSON, got: %s", rec.Body.String())
	}
	got := decodeChangeset(t, rec.Body.Bytes())
	if got.Name != spec.PendingChangesetName || got.Project != "demo" || got.Environment != "staging" || len(got.Changes) != 0 {
		t.Fatalf("unexpected empty changeset: %+v", got)
	}

	// Non-existent environment returns 404.
	rec404 := s.do(t, http.MethodGet, "/api/projects/demo/environments/missing/changeset", nil)
	if rec404.Code != http.StatusNotFound {
		t.Fatalf("GET changeset for missing env = %d %s, want 404", rec404.Code, rec404.Body.String())
	}
}

func TestChangesetComponentCreateMergeAndCancel(t *testing.T) {
	s := newTestServer(t, admin, adminPolicy, project("demo"), environment("demo", "staging"))
	base := "/api/projects/demo/environments/staging/changeset"

	// 1. Stage component create.
	rec := s.do(t, http.MethodPut, base+"/changes/component/web", map[string]any{
		"operation": "create",
		"patch": map[string]any{
			"displayName": "Web App",
			"port":        3000,
			"source": map[string]any{
				"type":   "github",
				"config": map[string]any{"repo": "acme/web", "image": "ghcr.io/acme/web"},
			},
			"position": map[string]any{"x": 100, "y": 200},
		},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("stage component create = %d %s", rec.Code, rec.Body.String())
	}
	cs := decodeChangeset(t, rec.Body.Bytes())
	if len(cs.Changes) != 1 || cs.Changes[0].Kind != spec.StagedKindComponent || cs.Changes[0].Name != "web" || cs.Changes[0].Operation != spec.StagedChangeCreate {
		t.Fatalf("staged create = %+v", cs.Changes)
	}
	if cs.Changes[0].Actor != admin.User || cs.Changes[0].UpdatedAt.IsZero() {
		t.Fatalf("expected actor & updatedAt stamped: %+v", cs.Changes[0])
	}

	// 2. Stage update on the staged-new component => merges into create patch, keeps operation=create.
	rec = s.do(t, http.MethodPut, base+"/changes/component/web", map[string]any{
		"operation": "update",
		"patch": map[string]any{
			"port":     8080,
			"replicas": 3,
		},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("stage update into create = %d %s", rec.Code, rec.Body.String())
	}
	cs = decodeChangeset(t, rec.Body.Bytes())
	if len(cs.Changes) != 1 || cs.Changes[0].Operation != spec.StagedChangeCreate {
		t.Fatalf("expected single create after merge, got %+v", cs.Changes)
	}
	var merged map[string]any
	if err := json.Unmarshal(cs.Changes[0].Patch, &merged); err != nil {
		t.Fatalf("unmarshal merged patch: %v", err)
	}
	if merged["name"] != "web" || merged["displayName"] != "Web App" || merged["port"] != float64(8080) || merged["replicas"] != float64(3) {
		t.Fatalf("merged create patch = %+v", merged)
	}

	// 3. Stage an instance update for the newly created component.
	rec = s.do(t, http.MethodPut, base+"/changes/instance/web", map[string]any{
		"operation": "update",
		"patch":     map[string]any{"domains": []string{"web.example.com"}},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("stage instance update = %d %s", rec.Code, rec.Body.String())
	}
	if cs := decodeChangeset(t, rec.Body.Bytes()); len(cs.Changes) != 2 {
		t.Fatalf("expected 2 staged changes, got %+v", cs.Changes)
	}

	// 4. Stage delete on the staged-new component => cancels out create AND removes orphaned instance update,
	// deleting Changeset/pending completely.
	rec = s.do(t, http.MethodPut, base+"/changes/component/web", map[string]any{
		"operation": "delete",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("stage delete on staged create = %d %s", rec.Code, rec.Body.String())
	}
	cs = decodeChangeset(t, rec.Body.Bytes())
	if len(cs.Changes) != 0 {
		t.Fatalf("expected empty changeset after create+delete cancel, got %+v", cs.Changes)
	}
	if _, err := s.state.Changesets().Get(context.Background(), "demo", "staging"); err == nil {
		t.Fatalf("expected Changeset/pending to be deleted from state when empty")
	}
}

func TestChangesetComponentUpdateDeepMergeAndPluginSchemaValidation(t *testing.T) {
	digest := "sha256:" + strings.Repeat("a", 64)
	pgPlugin := readyPluginWithScope(
		"postgres",
		spec.PluginPhaseReady,
		spec.PluginScope{Type: spec.PluginScopeProjects, Projects: []string{"demo"}},
		digest,
	)
	reg := &stubPluginRegistry{
		assets: map[string]*oci.CachedArtifact{
			mustRefWithDigest(t, pgPlugin.Spec.Ref, digest): postgresSchemaAssets(digest),
		},
	}
	dbComp := spec.Component{
		Name:    "db",
		Project: "demo",
		Spec: spec.ComponentSpec{
			Plugin:        "postgres",
			ComponentType: "postgres",
			SchemaVersion: 2,
			Settings:      json.RawMessage(`{"version":"16","storageGb":20,"backup":{"enabled":true,"retentionDays":7}}`),
		},
	}
	s := newTestServerWithOpts(
		t,
		admin,
		adminPolicy,
		[]api.Option{api.WithPluginRegistry(reg)},
		project("demo"),
		environment("demo", "staging"),
		pgPlugin,
		dbComp,
	)
	base := "/api/projects/demo/environments/staging/changeset"

	// Invalid plugin settings on component create rejected up front.
	rec := s.do(t, http.MethodPut, base+"/changes/component/db2", map[string]any{
		"operation": "create",
		"patch": map[string]any{
			"plugin":        "postgres",
			"componentType": "postgres",
			"settings":      map[string]any{"version": "99", "storageGb": 20},
		},
	})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("invalid plugin settings on stage create = %d %s, want 400", rec.Code, rec.Body.String())
	}

	// First component update with full valid settings + displayName.
	rec = s.do(t, http.MethodPut, base+"/changes/component/db", map[string]any{
		"operation": "update",
		"patch": map[string]any{
			"displayName": "Primary DB",
			"settings": map[string]any{
				"version":   "16",
				"storageGb": 30,
				"backup":    map[string]any{"enabled": true, "retentionDays": 7},
			},
		},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("first component update = %d %s", rec.Code, rec.Body.String())
	}

	// Second component update deep-merges nested settings and keeps displayName.
	rec = s.do(t, http.MethodPut, base+"/changes/component/db", map[string]any{
		"operation": "update",
		"patch": map[string]any{
			"replicas": 2,
			"settings": map[string]any{
				"backup": map[string]any{"retentionDays": 14},
			},
		},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("second component update = %d %s", rec.Code, rec.Body.String())
	}
	cs := decodeChangeset(t, rec.Body.Bytes())
	if len(cs.Changes) != 1 || cs.Changes[0].Operation != spec.StagedChangeUpdate {
		t.Fatalf("expected 1 merged update, got %+v", cs.Changes)
	}
	var patchDoc struct {
		DisplayName string `json:"displayName"`
		Replicas    int32  `json:"replicas"`
		Settings    struct {
			Version   string `json:"version"`
			StorageGb int    `json:"storageGb"`
			Backup    struct {
				Enabled       bool `json:"enabled"`
				RetentionDays int  `json:"retentionDays"`
			} `json:"backup"`
		} `json:"settings"`
	}
	if err := json.Unmarshal(cs.Changes[0].Patch, &patchDoc); err != nil {
		t.Fatalf("decode merged component patch: %v", err)
	}
	if patchDoc.DisplayName != "Primary DB" || patchDoc.Replicas != 2 ||
		patchDoc.Settings.Version != "16" || patchDoc.Settings.StorageGb != 30 ||
		!patchDoc.Settings.Backup.Enabled || patchDoc.Settings.Backup.RetentionDays != 14 {
		t.Fatalf("unexpected deep-merged patch: %+v", patchDoc)
	}

	// Instance settings override validation rejects invalid override.
	rec = s.do(t, http.MethodPut, base+"/changes/instance/db", map[string]any{
		"operation": "update",
		"patch":     map[string]any{"settings": map[string]any{"storageGb": 9999}},
	})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("invalid instance settings override = %d %s, want 400", rec.Code, rec.Body.String())
	}

	// Valid instance settings override succeeds.
	rec = s.do(t, http.MethodPut, base+"/changes/instance/db", map[string]any{
		"operation": "update",
		"patch":     map[string]any{"settings": map[string]any{"storageGb": 100}},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("valid instance settings override = %d %s", rec.Code, rec.Body.String())
	}

	// Update + delete => delete with cleared patch.
	rec = s.do(t, http.MethodPut, base+"/changes/component/db", map[string]any{
		"operation": "delete",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("update + delete = %d %s", rec.Code, rec.Body.String())
	}
	cs = decodeChangeset(t, rec.Body.Bytes())
	var dbChange *spec.StagedChange
	for i := range cs.Changes {
		if cs.Changes[i].Kind == spec.StagedKindComponent && cs.Changes[i].Name == "db" {
			dbChange = &cs.Changes[i]
		}
	}
	if dbChange == nil || dbChange.Operation != spec.StagedChangeDelete || len(dbChange.Patch) != 0 {
		t.Fatalf("expected delete with empty patch, got %+v", dbChange)
	}
}

func TestChangesetSecretsMaskingCoalescingAndRBAC(t *testing.T) {
	s := newTestServer(t, admin, adminPolicy, project("demo"), environment("demo", "staging"))
	if err := s.state.Secrets().SetKeys(context.Background(), driver.EnvSecretScope("demo", "staging"), map[string]string{"EXISTING_KEY": "old-val"}); err != nil {
		t.Fatalf("seed live key: %v", err)
	}
	base := "/api/projects/demo/environments/staging/changeset"

	// Missing sealed/value rejected for create/update.
	rec := s.do(t, http.MethodPut, base+"/changes/secret/API_KEY", map[string]any{
		"operation": "create",
	})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("missing value = %d %s, want 400", rec.Code, rec.Body.String())
	}

	// Stage flat env secret key create (preserves uppercase key name, seals value).
	rec = s.do(t, http.MethodPut, base+"/changes/secret/API_KEY", map[string]any{
		"operation": "create",
		"value":     "super-secret-value-1",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("stage secret create = %d %s", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), "super-secret-value") {
		t.Fatalf("PUT response leaked secret value: %s", rec.Body.String())
	}

	// GET changeset returns key name only, NEVER secret values or ciphertext.
	getRec := s.do(t, http.MethodGet, base, nil)
	if getRec.Code != http.StatusOK {
		t.Fatalf("GET changeset = %d %s", getRec.Code, getRec.Body.String())
	}
	if strings.Contains(getRec.Body.String(), "super-secret-value") {
		t.Fatalf("GET changeset leaked secret value: %s", getRec.Body.String())
	}
	cs := decodeChangeset(t, getRec.Body.Bytes())
	if len(cs.Changes) != 1 || cs.Changes[0].Name != "API_KEY" || cs.Changes[0].SecretRef != "changeset-pending-sealed-secrets" {
		t.Fatalf("unexpected secret change: %+v", cs.Changes)
	}

	// Updating a staged create keeps operation=create and replaces sealed ciphertext.
	rec = s.do(t, http.MethodPut, base+"/changes/secret/API_KEY", map[string]any{
		"operation": "update",
		"value":     "super-secret-value-2",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("stage secret update into create = %d %s", rec.Code, rec.Body.String())
	}
	cs = decodeChangeset(t, rec.Body.Bytes())
	if cs.Changes[0].Operation != spec.StagedChangeCreate {
		t.Fatalf("expected operation=create after update, got %s", cs.Changes[0].Operation)
	}

	// Stage update on existing key + instanceSecret create.
	rec = s.do(t, http.MethodPut, base+"/changes/secret/EXISTING_KEY", map[string]any{
		"operation": "update",
		"value":     "rotated-val",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("stage existing secret update = %d %s", rec.Code, rec.Body.String())
	}
	rec = s.do(t, http.MethodPut, base+"/changes/instanceSecret/api:WORKER_KEY", map[string]any{
		"operation": "create",
		"value":     "inst-val",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("stage instanceSecret create = %d %s", rec.Code, rec.Body.String())
	}

	// Companion ConfigMap holds SEALED ciphertexts (decryptable only with matching AAD).
	stagedSecrets, err := s.state.Changesets().GetStagedSecrets(context.Background(), "demo", "staging")
	if err != nil {
		t.Fatalf("GetStagedSecrets: %v", err)
	}
	plainAPI, err := s.state.sealingRing.Unseal(driver.EnvSecretScope("demo", "staging").AAD("API_KEY"), stagedSecrets["env__API_KEY"])
	if err != nil || string(plainAPI) != "super-secret-value-2" {
		t.Fatalf("unseal staged env__API_KEY = %q, err=%v", plainAPI, err)
	}
	plainInst, err := s.state.sealingRing.Unseal(driver.InstanceSecretScope("demo", "staging", "api").AAD("WORKER_KEY"), stagedSecrets["inst__api__WORKER_KEY"])
	if err != nil || string(plainInst) != "inst-val" {
		t.Fatalf("unseal staged inst__api__WORKER_KEY = %q, err=%v", plainInst, err)
	}

	// Custom role with changesets.write WITHOUT secrets.write cannot stage secrets,
	// but CAN stage non-secret changes.
	noSecretPolicy := testPolicy{
		{Subject: alice.User, Action: rbac.ActionChangesetsRead, Level: driver.ScopeEnvironment, Project: "demo", Environment: "staging"},
		{Subject: alice.User, Action: rbac.ActionChangesetsWrite, Level: driver.ScopeEnvironment, Project: "demo", Environment: "staging"},
	}
	sNoSec := newTestServer(t, alice, noSecretPolicy, project("demo"), environment("demo", "staging"))
	rec = sNoSec.do(t, http.MethodPut, base+"/changes/secret/API_KEY", map[string]any{
		"operation": "create",
		"value":     "v",
	})
	if rec.Code != http.StatusForbidden {
		t.Fatalf("user without secrets.write staging secret = %d %s, want 403", rec.Code, rec.Body.String())
	}
	rec = sNoSec.do(t, http.MethodPut, base+"/changes/environment/staging", map[string]any{
		"operation": "update",
		"patch":     map[string]any{"variables": []map[string]any{{"name": "FOO", "value": "bar"}}},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("user with changesets.write staging env vars = %d %s, want 200", rec.Code, rec.Body.String())
	}
}

func TestChangesetEnvironmentAndInstanceValidation(t *testing.T) {
	s := newTestServer(t, admin, adminPolicy, project("demo"), environment("demo", "staging"), component("demo", "api"))
	base := "/api/projects/demo/environments/staging/changeset"

	// Invalid kind / operation.
	if rec := s.do(t, http.MethodPut, base+"/changes/project/demo", map[string]any{"operation": "update", "patch": map[string]any{}}); rec.Code != http.StatusBadRequest {
		t.Fatalf("invalid kind = %d, want 400", rec.Code)
	}
	if rec := s.do(t, http.MethodPut, base+"/changes/component/api", map[string]any{"operation": "upsert", "patch": map[string]any{}}); rec.Code != http.StatusBadRequest {
		t.Fatalf("invalid op = %d, want 400", rec.Code)
	}

	// Environment rejects create/delete and mismatched name.
	if rec := s.do(t, http.MethodPut, base+"/changes/environment/production", map[string]any{
		"operation": "update", "patch": map[string]any{"displayName": "Prod"},
	}); rec.Code != http.StatusBadRequest {
		t.Fatalf("mismatched env name = %d, want 400", rec.Code)
	}
	if rec := s.do(t, http.MethodPut, base+"/changes/environment/staging", map[string]any{
		"operation": "delete",
	}); rec.Code != http.StatusBadRequest {
		t.Fatalf("env delete = %d, want 400", rec.Code)
	}

	// Instance rejects create/delete.
	if rec := s.do(t, http.MethodPut, base+"/changes/instance/api", map[string]any{
		"operation": "create", "patch": map[string]any{"replicas": 2},
	}); rec.Code != http.StatusBadRequest {
		t.Fatalf("instance create = %d, want 400", rec.Code)
	}
	if rec := s.do(t, http.MethodPut, base+"/changes/instance/api", map[string]any{
		"operation": "delete",
	}); rec.Code != http.StatusBadRequest {
		t.Fatalf("instance delete = %d, want 400", rec.Code)
	}

	// Valid environment & instance patches coalesce cleanly.
	if rec := s.do(t, http.MethodPut, base+"/changes/environment/staging", map[string]any{
		"operation": "update",
		"patch":     map[string]any{"displayName": "Staging Env", "variables": []map[string]any{{"name": "LOG_LEVEL", "value": "debug"}}},
	}); rec.Code != http.StatusOK {
		t.Fatalf("stage env update = %d %s", rec.Code, rec.Body.String())
	}
	if rec := s.do(t, http.MethodPut, base+"/changes/instance/api", map[string]any{
		"operation": "update",
		"patch":     map[string]any{"replicas": 3},
	}); rec.Code != http.StatusOK {
		t.Fatalf("stage instance update 1 = %d %s", rec.Code, rec.Body.String())
	}
	rec := s.do(t, http.MethodPut, base+"/changes/instance/api", map[string]any{
		"operation": "update",
		"patch":     map[string]any{"domains": []string{"api.staging.example.com"}},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("stage instance update 2 = %d %s", rec.Code, rec.Body.String())
	}
	cs := decodeChangeset(t, rec.Body.Bytes())
	if len(cs.Changes) != 2 {
		t.Fatalf("expected 2 changes, got %+v", cs.Changes)
	}
	var instPatch map[string]any
	if err := json.Unmarshal(cs.Changes[1].Patch, &instPatch); err != nil {
		t.Fatal(err)
	}
	if instPatch["replicas"] != float64(3) {
		t.Fatalf("expected merged replicas=3, got %+v", instPatch)
	}
}

func TestChangesetRBACViewerAndDeployerReadOnly(t *testing.T) {
	seededCS := spec.Changeset{
		Name:        spec.PendingChangesetName,
		Project:     "demo",
		Environment: "staging",
		Changes: []spec.StagedChange{{
			Kind:      spec.StagedKindSecret,
			Name:      "db-creds",
			Operation: spec.StagedChangeCreate,
			Patch:     json.RawMessage(`{"keys":["PASSWORD"]}`),
			SecretRef: "changeset-pending-secrets",
			Actor:     "admin",
		}},
	}
	viewerPolicy := testPolicy{
		{Subject: alice.User, Action: rbac.ActionChangesetsRead, Level: driver.ScopeEnvironment, Project: "demo", Environment: "staging"},
		{Subject: alice.User, Action: rbac.ActionChangesetsWatch, Level: driver.ScopeEnvironment, Project: "demo", Environment: "staging"},
		{Subject: alice.User, Action: rbac.ActionInstancesDeploy, Level: driver.ScopeEnvironment, Project: "demo", Environment: "staging"},
	}
	s := newTestServer(t, alice, viewerPolicy, project("demo"), environment("demo", "staging"), seededCS)
	base := "/api/projects/demo/environments/staging/changeset"

	// GET succeeds and exposes key names without values.
	rec := s.do(t, http.MethodGet, base, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("viewer/deployer GET changeset = %d %s", rec.Code, rec.Body.String())
	}
	cs := decodeChangeset(t, rec.Body.Bytes())
	if len(cs.Changes) != 1 || cs.Changes[0].Name != "db-creds" {
		t.Fatalf("unexpected changeset for viewer: %+v", cs)
	}

	// SSE succeeds for viewer/deployer.
	srv := httptest.NewServer(s.mux)
	defer srv.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL+"/api/sse/projects/demo/environments/staging/changeset", nil)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("SSE request: %v", err)
	}
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("SSE status = %d, want 200", resp.StatusCode)
	}
	line, err := bufio.NewReader(resp.Body).ReadString('\n')
	_ = resp.Body.Close()
	if err != nil || !strings.HasPrefix(line, "data: ") {
		t.Fatalf("SSE initial line = %q, err=%v", line, err)
	}

	// Mutating endpoints return 403.
	mutations := []struct {
		method string
		path   string
		body   any
	}{
		{http.MethodPut, base + "/changes/environment/staging", map[string]any{"operation": "update", "patch": map[string]any{"displayName": "x"}}},
		{http.MethodDelete, base + "/changes/secret/db-creds", nil},
		{http.MethodDelete, base, nil},
		{http.MethodPost, base + "/deploy", nil},
	}
	for _, m := range mutations {
		rec := s.do(t, m.method, m.path, m.body)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("%s %s = %d %s, want 403", m.method, m.path, rec.Code, rec.Body.String())
		}
	}
}

func TestChangesetSingleItemDiscardAndFullDiscard(t *testing.T) {
	s := newTestServer(t, admin, adminPolicy, project("demo"), environment("demo", "staging"))
	base := "/api/projects/demo/environments/staging/changeset"

	// Stage component create + instance update + secret create + env update.
	s.do(t, http.MethodPut, base+"/changes/component/worker", map[string]any{
		"operation": "create",
		"patch":     map[string]any{"port": 9000},
	})
	s.do(t, http.MethodPut, base+"/changes/instance/worker", map[string]any{
		"operation": "update",
		"patch":     map[string]any{"replicas": 2},
	})
	s.do(t, http.MethodPut, base+"/changes/secret/TOKEN", map[string]any{
		"operation": "create",
		"value":     "xyz",
	})
	s.do(t, http.MethodPut, base+"/changes/environment/staging", map[string]any{
		"operation": "update",
		"patch":     map[string]any{"displayName": "Staging"},
	})

	// Discard component/worker (which is a create) => also removes orphaned instance/worker.
	rec := s.do(t, http.MethodDelete, base+"/changes/component/worker", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("discard component/worker = %d %s", rec.Code, rec.Body.String())
	}
	cs := decodeChangeset(t, rec.Body.Bytes())
	if len(cs.Changes) != 2 {
		t.Fatalf("expected 2 remaining changes (secret + env), got %+v", cs.Changes)
	}

	// Discard secret/TOKEN => removes secret from companion sealed secrets.
	rec = s.do(t, http.MethodDelete, base+"/changes/secret/TOKEN", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("discard secret/TOKEN = %d %s", rec.Code, rec.Body.String())
	}
	stagedSecrets, err := s.state.Changesets().GetStagedSecrets(context.Background(), "demo", "staging")
	if err != nil {
		t.Fatal(err)
	}
	if len(stagedSecrets) != 0 {
		t.Fatalf("expected companion secrets empty after discarding secret, got %+v", stagedSecrets)
	}

	// Discard last remaining item => deletes Changeset/pending and returns empty changes array.
	rec = s.do(t, http.MethodDelete, base+"/changes/environment/staging", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("discard last item = %d %s", rec.Code, rec.Body.String())
	}
	if cs := decodeChangeset(t, rec.Body.Bytes()); len(cs.Changes) != 0 {
		t.Fatalf("expected empty changeset, got %+v", cs.Changes)
	}
	if _, err := s.state.Changesets().Get(context.Background(), "demo", "staging"); err == nil {
		t.Fatalf("expected Changeset/pending deleted when last item discarded")
	}

	// Full discard: stage item, then DELETE .../changeset returns 204 and clears everything.
	s.do(t, http.MethodPut, base+"/changes/secret/K", map[string]any{
		"operation": "create",
		"value":     "v",
	})
	rec = s.do(t, http.MethodDelete, base, nil)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("DELETE full changeset = %d %s, want 204", rec.Code, rec.Body.String())
	}
	if _, err := s.state.Changesets().Get(context.Background(), "demo", "staging"); err == nil {
		t.Fatalf("expected Changeset/pending deleted after full discard")
	}
	// Second DELETE on already-empty changeset is idempotent 204.
	rec = s.do(t, http.MethodDelete, base, nil)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("idempotent DELETE changeset = %d %s, want 204", rec.Code, rec.Body.String())
	}
}

func TestChangesetDeployOrderOperatorWaitAndCleanup(t *testing.T) {
	restore := api.SetInstanceWaitTiming(2*time.Second, 15*time.Millisecond)
	defer restore()

	s := newTestServer(
		t,
		admin,
		adminPolicy,
		project("demo"),
		environment("demo", "staging"),
		component("demo", "api"),
		component("demo", "legacy"),
		instance("demo", "staging", "api", spec.InstanceStatus{}),
	)
	if err := s.state.Secrets().SetKeys(context.Background(), driver.EnvSecretScope("demo", "staging"), map[string]string{"OLD_KEY": "old"}); err != nil {
		t.Fatalf("seed OLD_KEY: %v", err)
	}

	// Simulate operator asynchronously creating the Instance CR shortly after a new Component is created.
	s.state.onCreateComponent = func(comp spec.Component) {
		go func() {
			time.Sleep(40 * time.Millisecond)
			_, _ = s.state.Instances().Create(context.Background(), spec.Instance{
				Name:        comp.Name,
				Project:     comp.Project,
				Environment: "staging",
				Spec:        spec.InstanceSpec{Component: comp.Name},
			})
		}()
	}

	base := "/api/projects/demo/environments/staging/changeset"

	// Deploy empty changeset returns applied: 0.
	rec := s.do(t, http.MethodPost, base+"/deploy", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("empty deploy = %d %s", rec.Code, rec.Body.String())
	}
	var emptyDeploy api.DeployChangesetResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &emptyDeploy); err != nil || emptyDeploy.Applied != 0 {
		t.Fatalf("empty deploy resp = %+v, err=%v", emptyDeploy, err)
	}

	// Stage changes intentionally OUT OF dependency order:
	// component delete, instance updates, component update, component create, secret delete, secret create, env update.
	mustStage := func(kind, name string, payload map[string]any) {
		t.Helper()
		r := s.do(t, http.MethodPut, fmt.Sprintf("%s/changes/%s/%s", base, kind, name), payload)
		if r.Code != http.StatusOK {
			t.Fatalf("stage %s/%s = %d %s", kind, name, r.Code, r.Body.String())
		}
	}

	mustStage("component", "legacy", map[string]any{"operation": "delete"})
	mustStage("instance", "worker", map[string]any{"operation": "update", "patch": map[string]any{"replicas": 4}})
	mustStage("instance", "api", map[string]any{"operation": "update", "patch": map[string]any{"domains": []string{"api.example.com"}}})
	mustStage("component", "api", map[string]any{"operation": "update", "patch": map[string]any{"port": 9090}})
	mustStage("component", "worker", map[string]any{"operation": "create", "patch": map[string]any{"port": 8081, "position": map[string]any{"x": 10, "y": 20}}})
	mustStage("secret", "OLD_KEY", map[string]any{"operation": "delete"})
	mustStage("secret", "DB_URL", map[string]any{"operation": "create", "value": "postgres://db"})
	mustStage("environment", "staging", map[string]any{
		"operation": "update",
		"patch": map[string]any{
			"displayName": "Staging Live",
			"variables":   []map[string]any{{"name": "ENV", "value": "staging"}},
		},
	})

	s.rec.reset()
	rec = s.do(t, http.MethodPost, base+"/deploy", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("deploy changeset = %d %s", rec.Code, rec.Body.String())
	}
	var deployResp api.DeployChangesetResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &deployResp); err != nil {
		t.Fatal(err)
	}
	if deployResp.Applied != 8 {
		t.Fatalf("applied = %d, want 8", deployResp.Applied)
	}

	// Verify Mutations ran in strict dependency order:
	// environment update -> secret create -> secret delete -> component create -> component update -> instance updates -> component delete -> changeset delete.
	var mutations []string
	for _, op := range s.rec.snapshot() {
		if op.Op == "create" || op.Op == "update" || op.Op == "delete" {
			mutations = append(mutations, op.Op+":"+op.Kind)
		}
	}
	wantOrder := []string{
		"update:environment",
		"update:secret",
		"delete:secret",
		"create:component",
		"update:component",
		"update:instance",
		"update:instance",
		"delete:component",
		"delete:changeset",
	}
	if !slices.Equal(mutations, wantOrder) {
		t.Fatalf("deploy mutation order = %v\nwant                    = %v", mutations, wantOrder)
	}

	// Verify final live state.
	ctx := context.Background()
	envObj, err := s.state.Environments().Get(ctx, "demo", "staging")
	if err != nil || envObj.Spec.DisplayName != "Staging Live" || len(envObj.Spec.Variables) != 1 {
		t.Fatalf("env after deploy = %+v, err=%v", envObj, err)
	}
	envScope := driver.EnvSecretScope("demo", "staging")
	liveKeys, err := s.state.Secrets().ListKeys(ctx, envScope)
	if err != nil || len(liveKeys) != 1 || liveKeys[0].Key != "DB_URL" {
		t.Fatalf("live secret keys after deploy = %+v, err=%v", liveKeys, err)
	}
	ct := s.state.sealedBuckets[secretBucketID(envScope)]["DB_URL"]
	plainDB, err := s.state.sealingRing.Unseal(envScope.AAD("DB_URL"), ct)
	if err != nil || string(plainDB) != "postgres://db" {
		t.Fatalf("unseal deployed DB_URL = %q, err=%v", plainDB, err)
	}
	apiComp, err := s.state.Components().Get(ctx, "demo", "api")
	if err != nil || apiComp.Spec.Port != 9090 {
		t.Fatalf("api comp after deploy = %+v, err=%v", apiComp, err)
	}
	workerComp, err := s.state.Components().Get(ctx, "demo", "worker")
	if err != nil || workerComp.Spec.Port != 8081 || workerComp.Spec.Position == nil || workerComp.Spec.Position.X != 10 {
		t.Fatalf("worker comp after deploy = %+v, err=%v", workerComp, err)
	}
	workerInst, err := s.state.Instances().Get(ctx, "demo", "staging", "worker")
	if err != nil || workerInst.Spec.Replicas == nil || *workerInst.Spec.Replicas != 4 {
		t.Fatalf("worker inst after deploy = %+v, err=%v", workerInst, err)
	}
	apiInst, err := s.state.Instances().Get(ctx, "demo", "staging", "api")
	if err != nil || !slices.Equal(apiInst.Spec.Domains, []string{"api.example.com"}) {
		t.Fatalf("api inst after deploy = %+v, err=%v", apiInst, err)
	}
	if _, err := s.state.Components().Get(ctx, "demo", "legacy"); err == nil {
		t.Fatalf("expected legacy component to be deleted")
	}
	if _, err := s.state.Changesets().Get(ctx, "demo", "staging"); err == nil {
		t.Fatalf("expected Changeset/pending to be deleted after deploy")
	}
	if secs, err := s.state.Changesets().GetStagedSecrets(ctx, "demo", "staging"); err != nil || len(secs) != 0 {
		t.Fatalf("expected companion secrets deleted after deploy, got %+v, err=%v", secs, err)
	}
}

func TestChangesetDeployPartialFailurePreservesRemainingForRetry(t *testing.T) {
	s := newTestServer(
		t,
		admin,
		adminPolicy,
		project("demo"),
		environment("demo", "staging"),
		component("demo", "api"),
	)
	base := "/api/projects/demo/environments/staging/changeset"

	// Stage: env update (1), secret create (2), component update (3).
	if rec := s.do(t, http.MethodPut, base+"/changes/environment/staging", map[string]any{
		"operation": "update",
		"patch":     map[string]any{"displayName": "Updated Staging"},
	}); rec.Code != http.StatusOK {
		t.Fatalf("stage env = %d %s", rec.Code, rec.Body.String())
	}
	if rec := s.do(t, http.MethodPut, base+"/changes/secret/KEY", map[string]any{
		"operation": "create",
		"value":     "val",
	}); rec.Code != http.StatusOK {
		t.Fatalf("stage secret = %d %s", rec.Code, rec.Body.String())
	}
	if rec := s.do(t, http.MethodPut, base+"/changes/component/api", map[string]any{
		"operation": "update",
		"patch":     map[string]any{"port": 7070},
	}); rec.Code != http.StatusOK {
		t.Fatalf("stage comp = %d %s", rec.Code, rec.Body.String())
	}

	// Inject failure on component update (step 3) so env (1) and secret (2) succeed first.
	s.state.failUpdate["component"] = fmt.Errorf("%w: transient conflict", driver.ErrConflict)

	rec := s.do(t, http.MethodPost, base+"/deploy", nil)
	if rec.Code != http.StatusConflict {
		t.Fatalf("partial failure deploy = %d %s, want 409", rec.Code, rec.Body.String())
	}
	var errResp struct {
		Code    string                     `json:"code"`
		Message string                     `json:"message"`
		Details api.DeployChangesetFailure `json:"details"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &errResp); err != nil {
		t.Fatalf("decode failure response: %v (body=%s)", err, rec.Body.String())
	}
	if len(errResp.Details.Applied) != 2 ||
		errResp.Details.Failed.Kind != spec.StagedKindComponent || errResp.Details.Failed.Name != "api" ||
		len(errResp.Details.Remaining) != 1 || errResp.Details.Remaining[0].Name != "api" {
		t.Fatalf("unexpected failure details: %+v", errResp.Details)
	}

	// Changeset/pending now holds ONLY the unapplied component/api item,
	// and already-applied secret s1 has been pruned from companion secrets!
	getRec := s.do(t, http.MethodGet, base, nil)
	cs := decodeChangeset(t, getRec.Body.Bytes())
	if len(cs.Changes) != 1 || cs.Changes[0].Kind != spec.StagedKindComponent || cs.Changes[0].Name != "api" {
		t.Fatalf("remaining changeset = %+v, want only component/api", cs.Changes)
	}
	secs, err := s.state.Changesets().GetStagedSecrets(context.Background(), "demo", "staging")
	if err != nil || len(secs) != 0 {
		t.Fatalf("expected applied secret pruned from companion secret, got %+v err=%v", secs, err)
	}

	// Clear injected error and retry Deploy => applies ONLY the 1 remaining item and deletes Changeset/pending!
	delete(s.state.failUpdate, "component")
	s.rec.reset()
	rec = s.do(t, http.MethodPost, base+"/deploy", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("retry deploy = %d %s", rec.Code, rec.Body.String())
	}
	var retryResp api.DeployChangesetResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &retryResp); err != nil {
		t.Fatal(err)
	}
	if retryResp.Applied != 1 {
		t.Fatalf("retry applied = %d, want 1", retryResp.Applied)
	}
	if s.rec.has(admin.User, "update", "environment") || s.rec.has(admin.User, "create", "secret") {
		t.Fatalf("retry should not have re-applied already applied items: %+v", s.rec.snapshot())
	}
	if _, err := s.state.Changesets().Get(context.Background(), "demo", "staging"); err == nil {
		t.Fatalf("expected Changeset/pending deleted after retry succeeded")
	}
}

func TestChangesetSSEStream(t *testing.T) {
	s := newTestServer(t, admin, adminPolicy, project("demo"), environment("demo", "staging"))
	srv := httptest.NewServer(s.mux)
	defer srv.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL+"/api/sse/projects/demo/environments/staging/changeset", nil)
	if err != nil {
		t.Fatal(err)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("open SSE stream: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("SSE status = %d, want 200", resp.StatusCode)
	}

	events := make(chan api.ChangesetResponse, 8)
	readErr := make(chan error, 1)
	go func() {
		scanner := bufio.NewScanner(resp.Body)
		for scanner.Scan() {
			line := scanner.Text()
			if !strings.HasPrefix(line, "data: ") {
				continue
			}
			var cs api.ChangesetResponse
			if err := json.Unmarshal([]byte(strings.TrimPrefix(line, "data: ")), &cs); err != nil {
				readErr <- err
				return
			}
			events <- cs
		}
		if err := scanner.Err(); err != nil && ctx.Err() == nil {
			readErr <- err
		}
	}()

	nextEvent := func(label string) api.ChangesetResponse {
		t.Helper()
		select {
		case ev := <-events:
			return ev
		case err := <-readErr:
			t.Fatalf("SSE read error (%s): %v", label, err)
		case <-time.After(2 * time.Second):
			t.Fatalf("timed out waiting for SSE event (%s)", label)
		}
		return api.ChangesetResponse{}
	}

	// 1. Initial empty snapshot.
	ev1 := nextEvent("initial")
	if ev1.Name != spec.PendingChangesetName || len(ev1.Changes) != 0 {
		t.Fatalf("initial SSE snapshot = %+v, want empty pending", ev1)
	}

	// 2. Stage a change => live update emitted.
	base := "/api/projects/demo/environments/staging/changeset"
	if rec := s.do(t, http.MethodPut, base+"/changes/environment/staging", map[string]any{
		"operation": "update",
		"patch":     map[string]any{"displayName": "Live SSE"},
	}); rec.Code != http.StatusOK {
		t.Fatalf("stage env = %d %s", rec.Code, rec.Body.String())
	}
	ev2 := nextEvent("after stage")
	if len(ev2.Changes) != 1 || ev2.Changes[0].Kind != spec.StagedKindEnvironment {
		t.Fatalf("SSE update snapshot = %+v, want 1 env change", ev2)
	}

	// 3. Discard changeset => empty snapshot emitted on WatchDeleted.
	if rec := s.do(t, http.MethodDelete, base, nil); rec.Code != http.StatusNoContent {
		t.Fatalf("discard = %d %s", rec.Code, rec.Body.String())
	}
	ev3 := nextEvent("after delete")
	if len(ev3.Changes) != 0 {
		t.Fatalf("SSE delete snapshot = %+v, want empty changes", ev3)
	}
}

func TestChangesetCapabilitiesExposed(t *testing.T) {
	viewerPolicy := testPolicy{
		{Subject: alice.User, Action: rbac.ActionComponentsRead, Level: driver.ScopeProject, Project: "demo"},
		{Subject: alice.User, Action: rbac.ActionChangesetsRead, Level: driver.ScopeEnvironment, Project: "demo", Environment: "staging"},
	}
	sViewer := newTestServer(t, alice, viewerPolicy, project("demo"), environment("demo", "staging"))
	rec := sViewer.do(t, http.MethodGet, "/api/projects/demo/capabilities?environment=staging", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("viewer capabilities = %d %s", rec.Code, rec.Body.String())
	}
	var viewerCaps api.CapabilitiesResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &viewerCaps); err != nil {
		t.Fatal(err)
	}
	if !viewerCaps.Capabilities["changesets.read"] || viewerCaps.Capabilities["changesets.write"] {
		t.Fatalf("viewer changeset capabilities = read:%v write:%v, want true/false",
			viewerCaps.Capabilities["changesets.read"], viewerCaps.Capabilities["changesets.write"])
	}

	sAdmin := newTestServer(t, admin, adminPolicy, project("demo"), environment("demo", "staging"))
	rec = sAdmin.do(t, http.MethodGet, "/api/projects/demo/capabilities?environment=staging", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("admin capabilities = %d %s", rec.Code, rec.Body.String())
	}
	var adminCaps api.CapabilitiesResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &adminCaps); err != nil {
		t.Fatal(err)
	}
	if !adminCaps.Capabilities["changesets.read"] || !adminCaps.Capabilities["changesets.write"] {
		t.Fatalf("admin changeset capabilities = read:%v write:%v, want true/true",
			adminCaps.Capabilities["changesets.read"], adminCaps.Capabilities["changesets.write"])
	}
}

func TestChangesetSelectiveDeploy(t *testing.T) {
	s := newTestServer(t, admin, adminPolicy, project("demo"), environment("demo", "staging"))
	base := "/api/projects/demo/environments/staging/changeset"

	// Stage an environment update and a new component + its instance override.
	if rec := s.do(t, http.MethodPut, base+"/changes/environment/staging", map[string]any{
		"operation": "update",
		"patch":     map[string]any{"displayName": "Staging Live"},
	}); rec.Code != http.StatusOK {
		t.Fatalf("stage env = %d %s", rec.Code, rec.Body.String())
	}
	if rec := s.do(t, http.MethodPut, base+"/changes/component/api", map[string]any{
		"operation": "create",
		"patch": map[string]any{
			"name":   "api",
			"port":   8080,
			"source": map[string]any{"type": "github", "config": map[string]any{"repo": "acme/api", "image": "ghcr.io/acme/api"}},
		},
	}); rec.Code != http.StatusOK {
		t.Fatalf("stage component = %d %s", rec.Code, rec.Body.String())
	}
	if rec := s.do(t, http.MethodPut, base+"/changes/instance/api", map[string]any{
		"operation": "update",
		"patch":     map[string]any{"replicas": 2},
	}); rec.Code != http.StatusOK {
		t.Fatalf("stage instance = %d %s", rec.Code, rec.Body.String())
	}

	// Reject deploying an instance whose newly staged component is excluded.
	if rec := s.do(t, http.MethodPost, base+"/deploy", map[string]any{
		"changes": []map[string]any{{"kind": "instance", "name": "api"}},
	}); rec.Code != http.StatusBadRequest {
		t.Fatalf("deploy dependent instance without component = %d %s, want 400", rec.Code, rec.Body.String())
	}

	// Deploy only the environment update; component + instance stay staged.
	rec := s.do(t, http.MethodPost, base+"/deploy", map[string]any{
		"changes": []map[string]any{{"kind": "environment", "name": "staging"}},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("selective deploy = %d %s", rec.Code, rec.Body.String())
	}
	var resp api.DeployChangesetResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if resp.Applied != 1 || resp.Remaining != 2 {
		t.Fatalf("selective deploy resp = %+v, want applied=1 remaining=2", resp)
	}

	envObj, err := s.state.Environments().Get(t.Context(), "demo", "staging")
	if err != nil || envObj.Spec.DisplayName != "Staging Live" {
		t.Fatalf("env after selective deploy = %+v err=%v", envObj, err)
	}
	if _, err := s.state.Components().Get(t.Context(), "demo", "api"); err == nil {
		t.Fatal("deferred component 'api' should not have been created yet")
	}

	csRec := s.do(t, http.MethodGet, base, nil)
	var cs api.ChangesetResponse
	if err := json.Unmarshal(csRec.Body.Bytes(), &cs); err != nil {
		t.Fatal(err)
	}
	if len(cs.Changes) != 2 {
		t.Fatalf("remaining changeset count = %d, want 2", len(cs.Changes))
	}
}
