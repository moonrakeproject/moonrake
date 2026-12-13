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

func TestChangesetDeployEnforcesInstanceSubresourceRBAC(t *testing.T) {
	base := "/api/projects/demo/environments/staging/changeset"
	initialReplicas := int32(2)

	seedInstance := func() spec.Instance {
		r := initialReplicas
		return spec.Instance{
			Name:        "api",
			Project:     "demo",
			Environment: "staging",
			Spec: spec.InstanceSpec{
				Component: "api",
				Provider:  "k8s",
				Replicas:  &r,
				Resources: &spec.Resources{CPU: "100m"},
				Domains:   []string{"initial.example.com"},
				Settings:  json.RawMessage(`{"k":"v"}`),
			},
		}
	}

	envRule := func(action string, resource ...string) testRule {
		res := ""
		if len(resource) > 0 {
			res = resource[0]
		}
		return testRule{
			Subject:     alice.User,
			Action:      action,
			Level:       driver.ScopeEnvironment,
			Project:     "demo",
			Environment: "staging",
			Resource:    res,
		}
	}

	tests := []struct {
		name   string
		patch  map[string]any
		policy testPolicy
		want   int
		verify func(t *testing.T, inst spec.Instance)
	}{
		{
			name:  "release denied without instances.deploy even with instances.write and instances.scale",
			patch: map[string]any{"release": map[string]any{"type": "track"}},
			policy: testPolicy{
				envRule(rbac.ActionChangesetsWrite),
				envRule(rbac.ActionInstancesWrite),
				envRule(rbac.ActionInstancesScale),
			},
			want: http.StatusForbidden,
			verify: func(t *testing.T, inst spec.Instance) {
				if inst.Spec.Release != nil {
					t.Fatalf("expected release untouched, got %+v", inst.Spec.Release)
				}
			},
		},
		{
			name:  "release allowed with instances.deploy on matching instance",
			patch: map[string]any{"release": map[string]any{"type": "track"}},
			policy: testPolicy{
				envRule(rbac.ActionChangesetsWrite),
				envRule(rbac.ActionInstancesDeploy, "api"),
			},
			want: http.StatusOK,
			verify: func(t *testing.T, inst spec.Instance) {
				if inst.Spec.Release == nil || inst.Spec.Release.Type != spec.ReleaseTrack {
					t.Fatalf("expected release=track, got %+v", inst.Spec.Release)
				}
			},
		},
		{
			name:  "release denied when instances.deploy is scoped to a different instance",
			patch: map[string]any{"release": map[string]any{"type": "track"}},
			policy: testPolicy{
				envRule(rbac.ActionChangesetsWrite),
				envRule(rbac.ActionInstancesDeploy, "other"),
			},
			want: http.StatusForbidden,
			verify: func(t *testing.T, inst spec.Instance) {
				if inst.Spec.Release != nil {
					t.Fatalf("expected release untouched, got %+v", inst.Spec.Release)
				}
			},
		},
		{
			name:  "replicas denied without instances.scale even with instances.write and instances.deploy",
			patch: map[string]any{"replicas": 5},
			policy: testPolicy{
				envRule(rbac.ActionChangesetsWrite),
				envRule(rbac.ActionInstancesWrite),
				envRule(rbac.ActionInstancesDeploy),
			},
			want: http.StatusForbidden,
			verify: func(t *testing.T, inst spec.Instance) {
				if inst.Spec.Replicas == nil || *inst.Spec.Replicas != initialReplicas {
					t.Fatalf("expected replicas=%d untouched, got %v", initialReplicas, inst.Spec.Replicas)
				}
			},
		},
		{
			name:  "replicas allowed with instances.scale",
			patch: map[string]any{"replicas": 5},
			policy: testPolicy{
				envRule(rbac.ActionChangesetsWrite),
				envRule(rbac.ActionInstancesScale, "api"),
			},
			want: http.StatusOK,
			verify: func(t *testing.T, inst spec.Instance) {
				if inst.Spec.Replicas == nil || *inst.Spec.Replicas != 5 {
					t.Fatalf("expected replicas=5, got %v", inst.Spec.Replicas)
				}
			},
		},
		{
			name:  "clearReplicas denied without instances.scale",
			patch: map[string]any{"clearReplicas": true},
			policy: testPolicy{
				envRule(rbac.ActionChangesetsWrite),
				envRule(rbac.ActionInstancesWrite),
				envRule(rbac.ActionInstancesDeploy),
			},
			want: http.StatusForbidden,
			verify: func(t *testing.T, inst spec.Instance) {
				if inst.Spec.Replicas == nil || *inst.Spec.Replicas != initialReplicas {
					t.Fatalf("expected replicas=%d untouched, got %v", initialReplicas, inst.Spec.Replicas)
				}
			},
		},
		{
			name:  "clearReplicas allowed with instances.scale",
			patch: map[string]any{"clearReplicas": true},
			policy: testPolicy{
				envRule(rbac.ActionChangesetsWrite),
				envRule(rbac.ActionInstancesScale, "api"),
			},
			want: http.StatusOK,
			verify: func(t *testing.T, inst spec.Instance) {
				if inst.Spec.Replicas != nil {
					t.Fatalf("expected replicas cleared, got %d", *inst.Spec.Replicas)
				}
			},
		},
		{
			name:  "domains denied without instances.write even with deploy and scale",
			patch: map[string]any{"domains": []string{"evil.example.com"}},
			policy: testPolicy{
				envRule(rbac.ActionChangesetsWrite),
				envRule(rbac.ActionInstancesDeploy),
				envRule(rbac.ActionInstancesScale),
			},
			want: http.StatusForbidden,
			verify: func(t *testing.T, inst spec.Instance) {
				if !slices.Equal(inst.Spec.Domains, []string{"initial.example.com"}) {
					t.Fatalf("expected domains untouched, got %v", inst.Spec.Domains)
				}
			},
		},
		{
			name:  "env denied without instances.write",
			patch: map[string]any{"env": []map[string]any{{"name": "A", "value": "1"}}},
			policy: testPolicy{
				envRule(rbac.ActionChangesetsWrite),
				envRule(rbac.ActionInstancesDeploy),
				envRule(rbac.ActionInstancesScale),
			},
			want: http.StatusForbidden,
			verify: func(t *testing.T, inst spec.Instance) {
				if len(inst.Spec.Env) != 0 {
					t.Fatalf("expected env untouched, got %+v", inst.Spec.Env)
				}
			},
		},
		{
			name:  "provider denied without instances.write",
			patch: map[string]any{"provider": "aws"},
			policy: testPolicy{
				envRule(rbac.ActionChangesetsWrite),
				envRule(rbac.ActionInstancesDeploy),
				envRule(rbac.ActionInstancesScale),
			},
			want: http.StatusForbidden,
			verify: func(t *testing.T, inst spec.Instance) {
				if inst.Spec.Provider != "k8s" {
					t.Fatalf("expected provider untouched, got %q", inst.Spec.Provider)
				}
			},
		},
		{
			name:  "resources denied without instances.write",
			patch: map[string]any{"resources": map[string]any{"cpu": "500m"}},
			policy: testPolicy{
				envRule(rbac.ActionChangesetsWrite),
				envRule(rbac.ActionInstancesDeploy),
				envRule(rbac.ActionInstancesScale),
			},
			want: http.StatusForbidden,
			verify: func(t *testing.T, inst spec.Instance) {
				if inst.Spec.Resources == nil || inst.Spec.Resources.CPU != "100m" {
					t.Fatalf("expected resources untouched, got %+v", inst.Spec.Resources)
				}
			},
		},
		{
			name:  "clearResources denied without instances.write",
			patch: map[string]any{"clearResources": true},
			policy: testPolicy{
				envRule(rbac.ActionChangesetsWrite),
				envRule(rbac.ActionInstancesDeploy),
				envRule(rbac.ActionInstancesScale),
			},
			want: http.StatusForbidden,
			verify: func(t *testing.T, inst spec.Instance) {
				if inst.Spec.Resources == nil || inst.Spec.Resources.CPU != "100m" {
					t.Fatalf("expected resources untouched, got %+v", inst.Spec.Resources)
				}
			},
		},
		{
			name:  "clearSettings denied without instances.write",
			patch: map[string]any{"clearSettings": true},
			policy: testPolicy{
				envRule(rbac.ActionChangesetsWrite),
				envRule(rbac.ActionInstancesDeploy),
				envRule(rbac.ActionInstancesScale),
			},
			want: http.StatusForbidden,
			verify: func(t *testing.T, inst spec.Instance) {
				if string(inst.Spec.Settings) != `{"k":"v"}` {
					t.Fatalf("expected settings untouched, got %s", string(inst.Spec.Settings))
				}
			},
		},
		{
			name:  "config fields allowed with instances.write",
			patch: map[string]any{"domains": []string{"updated.example.com"}, "clearResources": true, "clearSettings": true},
			policy: testPolicy{
				envRule(rbac.ActionChangesetsWrite),
				envRule(rbac.ActionInstancesWrite, "api"),
			},
			want: http.StatusOK,
			verify: func(t *testing.T, inst spec.Instance) {
				if !slices.Equal(inst.Spec.Domains, []string{"updated.example.com"}) || inst.Spec.Resources != nil || len(inst.Spec.Settings) != 0 {
					t.Fatalf("unexpected updated instance spec: %+v", inst.Spec)
				}
			},
		},
		{
			name: "combined patch requires all matching permissions",
			patch: map[string]any{
				"release":  map[string]any{"type": "track"},
				"replicas": 4,
				"domains":  []string{"combo.example.com"},
			},
			policy: testPolicy{
				envRule(rbac.ActionChangesetsWrite),
				envRule(rbac.ActionInstancesWrite),
				envRule(rbac.ActionInstancesDeploy),
				// Missing ActionInstancesScale
			},
			want: http.StatusForbidden,
			verify: func(t *testing.T, inst spec.Instance) {
				if inst.Spec.Release != nil || *inst.Spec.Replicas != initialReplicas || !slices.Equal(inst.Spec.Domains, []string{"initial.example.com"}) {
					t.Fatalf("expected instance completely untouched on combined 403, got %+v", inst.Spec)
				}
			},
		},
		{
			name: "combined patch succeeds when all matching permissions granted",
			patch: map[string]any{
				"release":  map[string]any{"type": "track"},
				"replicas": 4,
				"domains":  []string{"combo.example.com"},
			},
			policy: testPolicy{
				envRule(rbac.ActionChangesetsWrite),
				envRule(rbac.ActionInstancesWrite, "api"),
				envRule(rbac.ActionInstancesDeploy, "api"),
				envRule(rbac.ActionInstancesScale, "api"),
			},
			want: http.StatusOK,
			verify: func(t *testing.T, inst spec.Instance) {
				if inst.Spec.Release == nil || inst.Spec.Release.Type != spec.ReleaseTrack ||
					inst.Spec.Replicas == nil || *inst.Spec.Replicas != 4 ||
					!slices.Equal(inst.Spec.Domains, []string{"combo.example.com"}) {
					t.Fatalf("unexpected combined updated instance: %+v", inst.Spec)
				}
			},
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			s := newTestServer(
				t,
				alice,
				tc.policy,
				project("demo"),
				environment("demo", "staging"),
				component("demo", "api"),
				seedInstance(),
			)
			stageRec := s.do(t, http.MethodPut, base+"/changes/instance/api", map[string]any{
				"operation": "update",
				"patch":     tc.patch,
			})
			if stageRec.Code != http.StatusOK {
				t.Fatalf("stage instance change = %d %s", stageRec.Code, stageRec.Body.String())
			}

			deployRec := s.do(t, http.MethodPost, base+"/deploy", nil)
			if deployRec.Code != tc.want {
				t.Fatalf("deploy = %d %s, want %d", deployRec.Code, deployRec.Body.String(), tc.want)
			}

			inst, err := s.state.Instances().Get(context.Background(), "demo", "staging", "api")
			if err != nil {
				t.Fatalf("get instance: %v", err)
			}
			tc.verify(t, inst)

			if tc.want == http.StatusForbidden {
				// Staged changeset must remain intact when deploy is rejected.
				cs, err := s.state.Changesets().Get(context.Background(), "demo", "staging")
				if err != nil || len(cs.Changes) != 1 {
					t.Fatalf("expected changeset preserved on 403, got cs=%+v err=%v", cs, err)
				}
			}
		})
	}

	// Pre-flight check must reject an unauthorized instance change before applying
	// earlier-priority changes (like environment updates) in the same changeset.
	t.Run("preflight blocks earlier changes when instance subresource permission is missing", func(t *testing.T) {
		policy := testPolicy{
			envRule(rbac.ActionChangesetsWrite),
			envRule(rbac.ActionEnvironmentsUpdate),
			envRule(rbac.ActionInstancesWrite),
			// Missing ActionInstancesDeploy
		}
		s := newTestServer(
			t,
			alice,
			policy,
			project("demo"),
			environment("demo", "staging"),
			component("demo", "api"),
			seedInstance(),
		)
		if rec := s.do(t, http.MethodPut, base+"/changes/environment/staging", map[string]any{
			"operation": "update",
			"patch":     map[string]any{"displayName": "Mutated"},
		}); rec.Code != http.StatusOK {
			t.Fatalf("stage env = %d %s", rec.Code, rec.Body.String())
		}
		if rec := s.do(t, http.MethodPut, base+"/changes/instance/api", map[string]any{
			"operation": "update",
			"patch":     map[string]any{"release": map[string]any{"type": "track"}},
		}); rec.Code != http.StatusOK {
			t.Fatalf("stage instance = %d %s", rec.Code, rec.Body.String())
		}

		rec := s.do(t, http.MethodPost, base+"/deploy", nil)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("deploy = %d %s, want 403", rec.Code, rec.Body.String())
		}
		var errResp struct {
			Details api.DeployChangesetFailure `json:"details"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &errResp); err != nil {
			t.Fatalf("decode error details: %v", err)
		}
		if len(errResp.Details.Applied) != 0 ||
			errResp.Details.Failed.Kind != spec.StagedKindInstance ||
			errResp.Details.Failed.Name != "api" ||
			len(errResp.Details.Remaining) != 2 {
			t.Fatalf("unexpected preflight failure details: %+v", errResp.Details)
		}

		// Neither environment nor instance was mutated, and both staged changes remain.
		envObj, err := s.state.Environments().Get(context.Background(), "demo", "staging")
		if err != nil {
			t.Fatalf("get env: %v", err)
		}
		if envObj.Spec.DisplayName == "Mutated" {
			t.Fatalf("expected environment not to be mutated when preflight failed")
		}
		inst, err := s.state.Instances().Get(context.Background(), "demo", "staging", "api")
		if err != nil {
			t.Fatalf("get instance: %v", err)
		}
		if inst.Spec.Release != nil {
			t.Fatalf("expected instance release untouched, got %+v", inst.Spec.Release)
		}
		cs, err := s.state.Changesets().Get(context.Background(), "demo", "staging")
		if err != nil || len(cs.Changes) != 2 {
			t.Fatalf("expected both staged changes preserved, got cs=%+v err=%v", cs, err)
		}
	})
}

func TestChangesetStagedNewSecretMergesKeysAndDeploys(t *testing.T) {
	s := newTestServer(t, admin, adminPolicy, project("demo"), environment("demo", "staging"))
	base := "/api/projects/demo/environments/staging/changeset"

	// 1. Stage creation of a new secret key.
	rec := s.do(t, http.MethodPut, base+"/changes/secret/FIRST_KEY", map[string]any{
		"operation": "create",
		"value":     "val-1",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("stage first key = %d %s", rec.Code, rec.Body.String())
	}

	// 2. Stage creation of a second key.
	rec = s.do(t, http.MethodPut, base+"/changes/secret/SECOND_KEY", map[string]any{
		"operation": "create",
		"value":     "val-2",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("stage second key = %d %s", rec.Code, rec.Body.String())
	}
	cs := decodeChangeset(t, rec.Body.Bytes())
	if len(cs.Changes) != 2 {
		t.Fatalf("expected 2 staged secret creates, got %+v", cs.Changes)
	}

	// 3. Overwrite FIRST_KEY via operation=update while keeping operation=create and SECOND_KEY intact.
	rec = s.do(t, http.MethodPut, base+"/changes/secret/FIRST_KEY", map[string]any{
		"operation": "update",
		"value":     "val-1-updated",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("overwrite first key = %d %s", rec.Code, rec.Body.String())
	}
	cs = decodeChangeset(t, rec.Body.Bytes())
	if len(cs.Changes) != 2 {
		t.Fatalf("expected 2 staged changes after key overwrite, got %+v", cs.Changes)
	}
	for _, ch := range cs.Changes {
		if ch.Name == "FIRST_KEY" && ch.Operation != spec.StagedChangeCreate {
			t.Fatalf("expected operation=create for FIRST_KEY after overwrite, got %+v", ch)
		}
	}

	// 4. Deploy changeset and verify live secrets are created with both keys and expected decrypted values.
	deployRec := s.do(t, http.MethodPost, base+"/deploy", nil)
	if deployRec.Code != http.StatusOK {
		t.Fatalf("deploy changeset = %d %s", deployRec.Code, deployRec.Body.String())
	}
	var deployResp api.DeployChangesetResponse
	if err := json.Unmarshal(deployRec.Body.Bytes(), &deployResp); err != nil {
		t.Fatalf("decode deploy response: %v", err)
	}
	if deployResp.Applied != 2 {
		t.Fatalf("applied = %d, want 2", deployResp.Applied)
	}

	ctx := context.Background()
	envScope := driver.EnvSecretScope("demo", "staging")
	liveKeys, err := s.state.Secrets().ListKeys(ctx, envScope)
	if err != nil {
		t.Fatalf("list deployed secret keys: %v", err)
	}
	if len(liveKeys) != 2 {
		t.Fatalf("deployed secret keys = %+v, want 2 keys", liveKeys)
	}
	bucket := s.state.sealedBuckets[secretBucketID(envScope)]
	plain1, err := s.state.sealingRing.Unseal(envScope.AAD("FIRST_KEY"), bucket["FIRST_KEY"])
	if err != nil || string(plain1) != "val-1-updated" {
		t.Fatalf("unseal FIRST_KEY = %q err=%v, want val-1-updated", plain1, err)
	}
	plain2, err := s.state.sealingRing.Unseal(envScope.AAD("SECOND_KEY"), bucket["SECOND_KEY"])
	if err != nil || string(plain2) != "val-2" {
		t.Fatalf("unseal SECOND_KEY = %q err=%v, want val-2", plain2, err)
	}
	if _, err := s.state.Changesets().Get(ctx, "demo", "staging"); err == nil {
		t.Fatalf("expected pending changeset deleted after deploy")
	}
}

func TestChangesetStagedInstanceMergePreservesProviderAndDeploys(t *testing.T) {
	pgPlugin := spec.Plugin{
		Name: "postgres",
		Spec: spec.PluginSpec{
			Ref:     "ghcr.io/moonrakeproject/plugin-postgres:1.0.0",
			Scope:   spec.PluginScope{Type: spec.PluginScopeCluster},
			Enabled: boolPtr(true),
		},
		Status: spec.PluginStatus{
			Phase:   spec.PluginPhaseReady,
			Version: "1.0.0",
			ComponentTypes: []spec.PluginComponentTypeSummary{{
				ID:          "postgres",
				DisplayName: "PostgreSQL",
				Providers: []spec.PluginProviderSummary{
					{ID: "aws-rds", DisplayName: "AWS RDS", Available: true},
					{ID: "gcp-sql", DisplayName: "Cloud SQL", Available: true},
				},
			}},
		},
	}
	dbComp := spec.Component{
		Name:    "db",
		Project: "demo",
		Labels:  map[string]string{"moonrake.io/plugin": "postgres"},
		Spec: spec.ComponentSpec{
			Plugin:        "postgres",
			ComponentType: "postgres",
		},
	}
	s := newTestServer(
		t,
		admin,
		adminPolicy,
		project("demo"),
		environment("demo", "staging"),
		pgPlugin,
		dbComp,
		instance("demo", "staging", "db", spec.InstanceStatus{}),
	)
	base := "/api/projects/demo/environments/staging/changeset"

	// 1. Stage initial instance change without provider.
	rec := s.do(t, http.MethodPut, base+"/changes/instance/db", map[string]any{
		"operation": "update",
		"patch":     map[string]any{"replicas": 2},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("stage replicas = %d %s", rec.Code, rec.Body.String())
	}

	// 2. Stage subsequent update setting provider with surrounding whitespace.
	rec = s.do(t, http.MethodPut, base+"/changes/instance/db", map[string]any{
		"operation": "update",
		"patch":     map[string]any{"provider": "  aws-rds  "},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("stage provider = %d %s", rec.Code, rec.Body.String())
	}
	cs := decodeChangeset(t, rec.Body.Bytes())
	if len(cs.Changes) != 1 {
		t.Fatalf("expected 1 merged instance change, got %+v", cs.Changes)
	}
	var merged struct {
		Provider *string  `json:"provider"`
		Replicas *int32   `json:"replicas"`
		Domains  []string `json:"domains"`
	}
	if err := json.Unmarshal(cs.Changes[0].Patch, &merged); err != nil {
		t.Fatalf("decode merged patch: %v", err)
	}
	if merged.Provider == nil || *merged.Provider != "aws-rds" {
		t.Fatalf("merged provider = %v, want %q", merged.Provider, "aws-rds")
	}
	if merged.Replicas == nil || *merged.Replicas != 2 {
		t.Fatalf("merged replicas = %v, want 2", merged.Replicas)
	}

	// 3. Stage another update omitting provider; previously staged provider must be preserved.
	rec = s.do(t, http.MethodPut, base+"/changes/instance/db", map[string]any{
		"operation": "update",
		"patch":     map[string]any{"domains": []string{"db.staging.example.com"}},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("stage domains = %d %s", rec.Code, rec.Body.String())
	}
	cs = decodeChangeset(t, rec.Body.Bytes())
	merged = struct {
		Provider *string  `json:"provider"`
		Replicas *int32   `json:"replicas"`
		Domains  []string `json:"domains"`
	}{}
	if err := json.Unmarshal(cs.Changes[0].Patch, &merged); err != nil {
		t.Fatalf("decode merged patch after domains: %v", err)
	}
	if merged.Provider == nil || *merged.Provider != "aws-rds" {
		t.Fatalf("provider after unrelated merge = %v, want %q", merged.Provider, "aws-rds")
	}

	// 4. Deploy changeset and confirm live instance receives provider, replicas, and domains.
	deployRec := s.do(t, http.MethodPost, base+"/deploy", nil)
	if deployRec.Code != http.StatusOK {
		t.Fatalf("deploy = %d %s", deployRec.Code, deployRec.Body.String())
	}
	inst, err := s.state.Instances().Get(context.Background(), "demo", "staging", "db")
	if err != nil {
		t.Fatalf("get instance after deploy: %v", err)
	}
	if inst.Spec.Provider != "aws-rds" {
		t.Fatalf("deployed instance provider = %q, want %q", inst.Spec.Provider, "aws-rds")
	}
	if inst.Spec.Replicas == nil || *inst.Spec.Replicas != 2 {
		t.Fatalf("deployed instance replicas = %v, want 2", inst.Spec.Replicas)
	}
	if !slices.Equal(inst.Spec.Domains, []string{"db.staging.example.com"}) {
		t.Fatalf("deployed instance domains = %v, want [db.staging.example.com]", inst.Spec.Domains)
	}

	// 5. Stage initial provider with whitespace, then explicitly clear it with empty string, and deploy.
	rec = s.do(t, http.MethodPut, base+"/changes/instance/db", map[string]any{
		"operation": "update",
		"patch":     map[string]any{"provider": "  gcp-sql  "},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("stage initial trimmed provider = %d %s", rec.Code, rec.Body.String())
	}
	cs = decodeChangeset(t, rec.Body.Bytes())
	var firstPatch struct {
		Provider *string `json:"provider"`
	}
	if err := json.Unmarshal(cs.Changes[0].Patch, &firstPatch); err != nil {
		t.Fatalf("decode first provider patch: %v", err)
	}
	if firstPatch.Provider == nil || *firstPatch.Provider != "gcp-sql" {
		t.Fatalf("first staged provider = %v, want %q", firstPatch.Provider, "gcp-sql")
	}

	rec = s.do(t, http.MethodPut, base+"/changes/instance/db", map[string]any{
		"operation": "update",
		"patch":     map[string]any{"provider": ""},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("stage clear provider = %d %s", rec.Code, rec.Body.String())
	}
	deployRec = s.do(t, http.MethodPost, base+"/deploy", nil)
	if deployRec.Code != http.StatusOK {
		t.Fatalf("deploy clear provider = %d %s", deployRec.Code, deployRec.Body.String())
	}
	inst, err = s.state.Instances().Get(context.Background(), "demo", "staging", "db")
	if err != nil {
		t.Fatalf("get instance after clear deploy: %v", err)
	}
	if inst.Spec.Provider != "" {
		t.Fatalf("deployed instance provider after clear = %q, want empty", inst.Spec.Provider)
	}
}

func TestChangesetDeployConcurrentStagingPreserved(t *testing.T) {
	base := "/api/projects/demo/environments/staging/changeset"

	t.Run("unchanged resourceVersion deletes changeset cleanly", func(t *testing.T) {
		s := newTestServer(t, admin, adminPolicy, project("demo"), environment("demo", "staging"))
		if rec := s.do(t, http.MethodPut, base+"/changes/component/worker", map[string]any{
			"operation": "create",
			"patch":     map[string]any{"port": 8080},
		}); rec.Code != http.StatusOK {
			t.Fatalf("stage worker = %d %s", rec.Code, rec.Body.String())
		}

		rec := s.do(t, http.MethodPost, base+"/deploy", nil)
		if rec.Code != http.StatusOK {
			t.Fatalf("deploy = %d %s", rec.Code, rec.Body.String())
		}
		var resp api.DeployChangesetResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
			t.Fatal(err)
		}
		if resp.Applied != 1 {
			t.Fatalf("applied = %d, want 1", resp.Applied)
		}
		if _, err := s.state.Changesets().Get(context.Background(), "demo", "staging"); err == nil {
			t.Fatalf("expected changeset deleted when resourceVersion was unchanged")
		}
	})

	t.Run("concurrent new non-secret change staged during deploy is preserved", func(t *testing.T) {
		s := newTestServer(t, admin, adminPolicy, project("demo"), environment("demo", "staging"))
		if rec := s.do(t, http.MethodPut, base+"/changes/component/worker", map[string]any{
			"operation": "create",
			"patch":     map[string]any{"port": 8080},
		}); rec.Code != http.StatusOK {
			t.Fatalf("stage worker = %d %s", rec.Code, rec.Body.String())
		}

		// Stage a new environment edit while component/worker is being deployed.
		s.state.onCreateComponent = func(spec.Component) {
			rec := s.do(t, http.MethodPut, base+"/changes/environment/staging", map[string]any{
				"operation": "update",
				"patch":     map[string]any{"displayName": "Concurrent Staging"},
			})
			if rec.Code != http.StatusOK {
				t.Errorf("concurrent stage env = %d %s", rec.Code, rec.Body.String())
			}
		}

		rec := s.do(t, http.MethodPost, base+"/deploy", nil)
		if rec.Code != http.StatusOK {
			t.Fatalf("deploy = %d %s", rec.Code, rec.Body.String())
		}
		var resp api.DeployChangesetResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
			t.Fatal(err)
		}
		if resp.Applied != 1 {
			t.Fatalf("applied = %d, want 1", resp.Applied)
		}

		// Deployed component exists; only the concurrently staged env change remains.
		ctx := context.Background()
		if _, err := s.state.Components().Get(ctx, "demo", "worker"); err != nil {
			t.Fatalf("expected worker created: %v", err)
		}
		remaining, err := s.state.Changesets().Get(ctx, "demo", "staging")
		if err != nil {
			t.Fatalf("expected changeset preserved with concurrent edit: %v", err)
		}
		if len(remaining.Changes) != 1 || remaining.Changes[0].Kind != spec.StagedKindEnvironment || remaining.Changes[0].Name != "staging" {
			t.Fatalf("remaining changes = %+v, want only environment/staging", remaining.Changes)
		}

		// Subsequent deploy applies the preserved concurrent edit and deletes the changeset.
		s.state.onCreateComponent = nil
		rec = s.do(t, http.MethodPost, base+"/deploy", nil)
		if rec.Code != http.StatusOK {
			t.Fatalf("second deploy = %d %s", rec.Code, rec.Body.String())
		}
		envObj, err := s.state.Environments().Get(ctx, "demo", "staging")
		if err != nil || envObj.Spec.DisplayName != "Concurrent Staging" {
			t.Fatalf("env after second deploy = %+v, err=%v", envObj, err)
		}
		if _, err := s.state.Changesets().Get(ctx, "demo", "staging"); err == nil {
			t.Fatalf("expected changeset deleted after second deploy")
		}
	})

	t.Run("concurrent new secret staged during non-secret deploy preserves secret values", func(t *testing.T) {
		s := newTestServer(t, admin, adminPolicy, project("demo"), environment("demo", "staging"))
		if rec := s.do(t, http.MethodPut, base+"/changes/component/worker", map[string]any{
			"operation": "create",
			"patch":     map[string]any{"port": 8080},
		}); rec.Code != http.StatusOK {
			t.Fatalf("stage worker = %d %s", rec.Code, rec.Body.String())
		}

		s.state.onCreateComponent = func(spec.Component) {
			rec := s.do(t, http.MethodPut, base+"/changes/secret/API_TOKEN", map[string]any{
				"operation": "create",
				"value":     "keep-me",
			})
			if rec.Code != http.StatusOK {
				t.Errorf("concurrent stage secret = %d %s", rec.Code, rec.Body.String())
			}
		}

		rec := s.do(t, http.MethodPost, base+"/deploy", nil)
		if rec.Code != http.StatusOK {
			t.Fatalf("deploy = %d %s", rec.Code, rec.Body.String())
		}

		ctx := context.Background()
		envScope := driver.EnvSecretScope("demo", "staging")
		remaining, err := s.state.Changesets().Get(ctx, "demo", "staging")
		if err != nil {
			t.Fatalf("expected changeset preserved: %v", err)
		}
		if len(remaining.Changes) != 1 || remaining.Changes[0].Kind != spec.StagedKindSecret || remaining.Changes[0].Name != "API_TOKEN" {
			t.Fatalf("remaining changes = %+v, want only secret/API_TOKEN", remaining.Changes)
		}
		stagedSecrets, err := s.state.Changesets().GetStagedSecrets(ctx, "demo", "staging")
		if err != nil {
			t.Fatalf("GetStagedSecrets: %v", err)
		}
		plain, err := s.state.sealingRing.Unseal(envScope.AAD("API_TOKEN"), stagedSecrets["env__API_TOKEN"])
		if err != nil || string(plain) != "keep-me" {
			t.Fatalf("unseal staged API_TOKEN = %q err=%v, want keep-me", plain, err)
		}

		// Subsequent deploy creates live secret from preserved staged values.
		s.state.onCreateComponent = nil
		if rec := s.do(t, http.MethodPost, base+"/deploy", nil); rec.Code != http.StatusOK {
			t.Fatalf("second deploy = %d %s", rec.Code, rec.Body.String())
		}
		bucket := s.state.sealedBuckets[secretBucketID(envScope)]
		livePlain, err := s.state.sealingRing.Unseal(envScope.AAD("API_TOKEN"), bucket["API_TOKEN"])
		if err != nil || string(livePlain) != "keep-me" {
			t.Fatalf("live secret after second deploy = %q, err=%v", livePlain, err)
		}
	})

	t.Run("concurrent new secret staged during secret deploy prunes deployed secret and preserves concurrent secret", func(t *testing.T) {
		s := newTestServer(t, admin, adminPolicy, project("demo"), environment("demo", "staging"))
		if rec := s.do(t, http.MethodPut, base+"/changes/secret/OLD", map[string]any{
			"operation": "create",
			"value":     "v1",
		}); rec.Code != http.StatusOK {
			t.Fatalf("stage OLD = %d %s", rec.Code, rec.Body.String())
		}
		if rec := s.do(t, http.MethodPut, base+"/changes/component/worker", map[string]any{
			"operation": "create",
			"patch":     map[string]any{"port": 8080},
		}); rec.Code != http.StatusOK {
			t.Fatalf("stage worker = %d %s", rec.Code, rec.Body.String())
		}

		s.state.onCreateComponent = func(spec.Component) {
			rec := s.do(t, http.MethodPut, base+"/changes/secret/NEW", map[string]any{
				"operation": "create",
				"value":     "v2",
			})
			if rec.Code != http.StatusOK {
				t.Errorf("concurrent stage secret = %d %s", rec.Code, rec.Body.String())
			}
		}

		rec := s.do(t, http.MethodPost, base+"/deploy", nil)
		if rec.Code != http.StatusOK {
			t.Fatalf("deploy = %d %s", rec.Code, rec.Body.String())
		}

		ctx := context.Background()
		envScope := driver.EnvSecretScope("demo", "staging")
		bucket := s.state.sealedBuckets[secretBucketID(envScope)]
		liveOld, err := s.state.sealingRing.Unseal(envScope.AAD("OLD"), bucket["OLD"])
		if err != nil || string(liveOld) != "v1" {
			t.Fatalf("live OLD = %q, err=%v", liveOld, err)
		}
		remaining, err := s.state.Changesets().Get(ctx, "demo", "staging")
		if err != nil {
			t.Fatalf("expected changeset preserved: %v", err)
		}
		if len(remaining.Changes) != 1 || remaining.Changes[0].Kind != spec.StagedKindSecret || remaining.Changes[0].Name != "NEW" {
			t.Fatalf("remaining changes = %+v, want only secret/NEW", remaining.Changes)
		}
		stagedSecrets, err := s.state.Changesets().GetStagedSecrets(ctx, "demo", "staging")
		if err != nil {
			t.Fatalf("GetStagedSecrets: %v", err)
		}
		plainNew, err := s.state.sealingRing.Unseal(envScope.AAD("NEW"), stagedSecrets["env__NEW"])
		if len(stagedSecrets) != 1 || err != nil || string(plainNew) != "v2" {
			t.Fatalf("stagedSecrets = %+v, unseal=%q err=%v, want only NEW=v2 (OLD pruned)", stagedSecrets, plainNew, err)
		}
	})

	t.Run("concurrent update to same kind and name is preserved", func(t *testing.T) {
		s := newTestServer(t, admin, adminPolicy, project("demo"), environment("demo", "staging"))
		if rec := s.do(t, http.MethodPut, base+"/changes/component/worker", map[string]any{
			"operation": "create",
			"patch":     map[string]any{"port": 8080},
		}); rec.Code != http.StatusOK {
			t.Fatalf("stage worker = %d %s", rec.Code, rec.Body.String())
		}

		s.state.onCreateComponent = func(spec.Component) {
			// Advance timestamp beyond coarse clocks and modify the same component/worker entry.
			time.Sleep(2 * time.Millisecond)
			rec := s.do(t, http.MethodPut, base+"/changes/component/worker", map[string]any{
				"operation": "update",
				"patch":     map[string]any{"port": 9090},
			})
			if rec.Code != http.StatusOK {
				t.Errorf("concurrent update worker = %d %s", rec.Code, rec.Body.String())
			}
		}

		rec := s.do(t, http.MethodPost, base+"/deploy", nil)
		if rec.Code != http.StatusOK {
			t.Fatalf("deploy = %d %s", rec.Code, rec.Body.String())
		}

		ctx := context.Background()
		remaining, err := s.state.Changesets().Get(ctx, "demo", "staging")
		if err != nil {
			t.Fatalf("expected updated worker change preserved: %v", err)
		}
		if len(remaining.Changes) != 1 || remaining.Changes[0].Kind != spec.StagedKindComponent || remaining.Changes[0].Name != "worker" {
			t.Fatalf("remaining changes = %+v, want updated component/worker", remaining.Changes)
		}
		var patchDoc struct {
			Port int `json:"port"`
		}
		if err := json.Unmarshal(remaining.Changes[0].Patch, &patchDoc); err != nil {
			t.Fatalf("unmarshal remaining patch: %v", err)
		}
		if patchDoc.Port != 9090 {
			t.Fatalf("remaining component/worker port = %d, want 9090", patchDoc.Port)
		}
	})

	t.Run("concurrent secret value update to same secret name is preserved", func(t *testing.T) {
		s := newTestServer(t, admin, adminPolicy, project("demo"), environment("demo", "staging"))
		if rec := s.do(t, http.MethodPut, base+"/changes/secret/KEY", map[string]any{
			"operation": "create",
			"value":     "v1",
		}); rec.Code != http.StatusOK {
			t.Fatalf("stage KEY = %d %s", rec.Code, rec.Body.String())
		}
		if rec := s.do(t, http.MethodPut, base+"/changes/component/worker", map[string]any{
			"operation": "create",
			"patch":     map[string]any{"port": 8080},
		}); rec.Code != http.StatusOK {
			t.Fatalf("stage worker = %d %s", rec.Code, rec.Body.String())
		}

		s.state.onCreateComponent = func(spec.Component) {
			rec := s.do(t, http.MethodPut, base+"/changes/secret/KEY", map[string]any{
				"operation": "update",
				"value":     "v2",
			})
			if rec.Code != http.StatusOK {
				t.Errorf("concurrent update KEY = %d %s", rec.Code, rec.Body.String())
			}
		}

		rec := s.do(t, http.MethodPost, base+"/deploy", nil)
		if rec.Code != http.StatusOK {
			t.Fatalf("deploy = %d %s", rec.Code, rec.Body.String())
		}

		ctx := context.Background()
		envScope := driver.EnvSecretScope("demo", "staging")
		bucket := s.state.sealedBuckets[secretBucketID(envScope)]
		liveV1, err := s.state.sealingRing.Unseal(envScope.AAD("KEY"), bucket["KEY"])
		if err != nil || string(liveV1) != "v1" {
			t.Fatalf("live KEY = %q, err=%v, want v1", liveV1, err)
		}
		remaining, err := s.state.Changesets().Get(ctx, "demo", "staging")
		if err != nil {
			t.Fatalf("expected updated secret/KEY preserved: %v", err)
		}
		if len(remaining.Changes) != 1 || remaining.Changes[0].Kind != spec.StagedKindSecret || remaining.Changes[0].Name != "KEY" {
			t.Fatalf("remaining changes = %+v, want only secret/KEY", remaining.Changes)
		}
		stagedSecrets, err := s.state.Changesets().GetStagedSecrets(ctx, "demo", "staging")
		if err != nil {
			t.Fatalf("GetStagedSecrets: %v", err)
		}
		stagedV2, err := s.state.sealingRing.Unseal(envScope.AAD("KEY"), stagedSecrets["env__KEY"])
		if err != nil || string(stagedV2) != "v2" {
			t.Fatalf("staged KEY = %q, err=%v, want v2", stagedV2, err)
		}

		// Redeploy applies the updated secret value and deletes the changeset.
		s.state.onCreateComponent = nil
		if rec := s.do(t, http.MethodPost, base+"/deploy", nil); rec.Code != http.StatusOK {
			t.Fatalf("second deploy = %d %s", rec.Code, rec.Body.String())
		}
		bucket = s.state.sealedBuckets[secretBucketID(envScope)]
		liveV2, err := s.state.sealingRing.Unseal(envScope.AAD("KEY"), bucket["KEY"])
		if err != nil || string(liveV2) != "v2" {
			t.Fatalf("live KEY after second deploy = %q, err=%v, want v2", liveV2, err)
		}
	})

	t.Run("concurrent discard during deploy returns 200 without error", func(t *testing.T) {
		s := newTestServer(t, admin, adminPolicy, project("demo"), environment("demo", "staging"))
		if rec := s.do(t, http.MethodPut, base+"/changes/component/worker", map[string]any{
			"operation": "create",
			"patch":     map[string]any{"port": 8080},
		}); rec.Code != http.StatusOK {
			t.Fatalf("stage worker = %d %s", rec.Code, rec.Body.String())
		}

		s.state.onCreateComponent = func(spec.Component) {
			rec := s.do(t, http.MethodDelete, base, nil)
			if rec.Code != http.StatusNoContent {
				t.Errorf("concurrent discard = %d %s", rec.Code, rec.Body.String())
			}
		}

		rec := s.do(t, http.MethodPost, base+"/deploy", nil)
		if rec.Code != http.StatusOK {
			t.Fatalf("deploy after concurrent discard = %d %s, want 200", rec.Code, rec.Body.String())
		}
		var resp api.DeployChangesetResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
			t.Fatal(err)
		}
		if resp.Applied != 1 {
			t.Fatalf("applied = %d, want 1", resp.Applied)
		}
		if _, err := s.state.Components().Get(context.Background(), "demo", "worker"); err != nil {
			t.Fatalf("expected worker created: %v", err)
		}
		if _, err := s.state.Changesets().Get(context.Background(), "demo", "staging"); err == nil {
			t.Fatalf("expected changeset to remain deleted")
		}
	})

	t.Run("reconcile retries on ErrConflict and preserves both concurrent edits", func(t *testing.T) {
		s := newTestServer(t, admin, adminPolicy, project("demo"), environment("demo", "staging"))
		if rec := s.do(t, http.MethodPut, base+"/changes/component/worker", map[string]any{
			"operation": "create",
			"patch":     map[string]any{"port": 8080},
		}); rec.Code != http.StatusOK {
			t.Fatalf("stage worker = %d %s", rec.Code, rec.Body.String())
		}

		s.state.onCreateComponent = func(spec.Component) {
			// First concurrent edit triggers the non-delete reconcile path.
			if rec := s.do(t, http.MethodPut, base+"/changes/environment/staging", map[string]any{
				"operation": "update",
				"patch":     map[string]any{"displayName": "Edit One"},
			}); rec.Code != http.StatusOK {
				t.Errorf("concurrent edit 1 = %d %s", rec.Code, rec.Body.String())
			}
			// Inject a second concurrent edit right before reconcile's Upsert to force ErrConflict.
			s.state.onBeforeChangesetUpsert = func(spec.Changeset) {
				s.state.onBeforeChangesetUpsert = nil
				if rec := s.do(t, http.MethodPut, base+"/changes/secret/LATE", map[string]any{
					"operation": "create",
					"value":     "yes",
				}); rec.Code != http.StatusOK {
					t.Errorf("concurrent edit 2 = %d %s", rec.Code, rec.Body.String())
				}
			}
		}

		rec := s.do(t, http.MethodPost, base+"/deploy", nil)
		if rec.Code != http.StatusOK {
			t.Fatalf("deploy with upsert conflict retry = %d %s, want 200", rec.Code, rec.Body.String())
		}

		ctx := context.Background()
		envScope := driver.EnvSecretScope("demo", "staging")
		remaining, err := s.state.Changesets().Get(ctx, "demo", "staging")
		if err != nil {
			t.Fatalf("expected changeset preserved: %v", err)
		}
		if len(remaining.Changes) != 2 {
			t.Fatalf("remaining changes = %+v, want 2 concurrent edits", remaining.Changes)
		}
		stagedSecrets, err := s.state.Changesets().GetStagedSecrets(ctx, "demo", "staging")
		if err != nil {
			t.Fatalf("GetStagedSecrets: %v", err)
		}
		plainLate, err := s.state.sealingRing.Unseal(envScope.AAD("LATE"), stagedSecrets["env__LATE"])
		if err != nil || string(plainLate) != "yes" {
			t.Fatalf("staged LATE = %q, err=%v, want yes", plainLate, err)
		}
	})

	t.Run("partial deploy failure preserves both unapplied and concurrently staged changes", func(t *testing.T) {
		s := newTestServer(
			t,
			admin,
			adminPolicy,
			project("demo"),
			environment("demo", "staging"),
			component("demo", "api"),
		)
		if rec := s.do(t, http.MethodPut, base+"/changes/component/worker", map[string]any{
			"operation": "create",
			"patch":     map[string]any{"port": 8080},
		}); rec.Code != http.StatusOK {
			t.Fatalf("stage worker = %d %s", rec.Code, rec.Body.String())
		}
		if rec := s.do(t, http.MethodPut, base+"/changes/component/api", map[string]any{
			"operation": "update",
			"patch":     map[string]any{"port": 9090},
		}); rec.Code != http.StatusOK {
			t.Fatalf("stage api = %d %s", rec.Code, rec.Body.String())
		}

		s.state.onCreateComponent = func(spec.Component) {
			if rec := s.do(t, http.MethodPut, base+"/changes/environment/staging", map[string]any{
				"operation": "update",
				"patch":     map[string]any{"displayName": "During Partial Failure"},
			}); rec.Code != http.StatusOK {
				t.Errorf("concurrent stage env = %d %s", rec.Code, rec.Body.String())
			}
		}
		s.state.failUpdate["component"] = fmt.Errorf("%w: transient conflict", driver.ErrConflict)

		rec := s.do(t, http.MethodPost, base+"/deploy", nil)
		if rec.Code != http.StatusConflict {
			t.Fatalf("partial failure deploy = %d %s, want 409", rec.Code, rec.Body.String())
		}

		remaining, err := s.state.Changesets().Get(context.Background(), "demo", "staging")
		if err != nil {
			t.Fatalf("expected remaining changeset preserved: %v", err)
		}
		if len(remaining.Changes) != 2 {
			t.Fatalf("remaining changes = %+v, want component/api + environment/staging", remaining.Changes)
		}
		names := []string{
			remaining.Changes[0].Kind + "/" + remaining.Changes[0].Name,
			remaining.Changes[1].Kind + "/" + remaining.Changes[1].Name,
		}
		slices.Sort(names)
		want := []string{"component/api", "environment/staging"}
		if !slices.Equal(names, want) {
			t.Fatalf("remaining change keys = %v, want %v", names, want)
		}
	})
}
