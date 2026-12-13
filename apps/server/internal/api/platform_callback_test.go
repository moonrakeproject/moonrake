package api_test

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"connectrpc.com/connect"

	"github.com/moonrakeproject/moonrake/apps/server/internal/api"
	"github.com/moonrakeproject/moonrake/apps/server/internal/pluginrpc"
	"github.com/moonrakeproject/moonrake/apps/server/pkg/pluginv1"
	"github.com/moonrakeproject/moonrake/packages/core/oci"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
)

type callbackTestEnv struct {
	mux     *http.ServeMux
	handler *api.Handler
	state   *fakeState
	now     time.Time
	mu      sync.Mutex
}

func newCallbackTestEnv(t *testing.T, opts []api.Option, items ...any) *callbackTestEnv {
	t.Helper()
	st := newFakeState(nil, items...)
	rt := newFakeRuntime(st.rec)

	env := &callbackTestEnv{
		mux:   http.NewServeMux(),
		state: st,
		now:   time.Date(2026, 12, 12, 12, 0, 0, 0, time.UTC),
	}

	allOpts := []api.Option{
		api.WithPlatformCallbackKey([]byte("test-hmac-signing-key-32-bytes!!")),
		api.WithPlatformClock(func() time.Time {
			env.mu.Lock()
			defer env.mu.Unlock()
			return env.now
		}),
	}
	allOpts = append(allOpts, opts...)

	env.handler = api.New(st, rt, allOpts...)
	// Register with a session middleware that ALWAYS returns 401 so tests prove
	// /internal/plugin-callback/* is strictly outside user session auth.
	rejectSession := func(http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusUnauthorized)
		})
	}
	env.handler.Register(env.mux, rejectSession)
	return env
}

func (e *callbackTestEnv) advance(d time.Duration) {
	e.mu.Lock()
	defer e.mu.Unlock()
	e.now = e.now.Add(d)
}

func (e *callbackTestEnv) doCallback(t *testing.T, method, path, token string, body any) *httptest.ResponseRecorder {
	t.Helper()
	var buf bytes.Buffer
	if body != nil {
		switch v := body.(type) {
		case string:
			buf.WriteString(v)
		default:
			if err := json.NewEncoder(&buf).Encode(body); err != nil {
				t.Fatalf("encode body: %v", err)
			}
		}
	}
	req := httptest.NewRequest(method, path, &buf)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	rec := httptest.NewRecorder()
	e.mux.ServeHTTP(rec, req)
	return rec
}

func TestPlatformCallbackTokenAuthAndCapabilities(t *testing.T) {
	inst := spec.Instance{
		Name:        "db",
		Project:     "demo",
		Environment: "staging",
		Spec:        spec.InstanceSpec{Component: "db"},
	}
	env := newCallbackTestEnv(t, nil, inst)

	baseClaims := api.PlatformTokenClaims{
		Project:      "demo",
		Environment:  "staging",
		Namespace:    "demo-staging",
		Component:    "db",
		Plugin:       "postgres",
		Capabilities: []spec.PluginCapability{spec.PluginCapabilityComponentRead},
	}
	validReadTok, err := env.handler.MintPlatformToken(baseClaims)
	if err != nil {
		t.Fatalf("MintPlatformToken: %v", err)
	}

	// 1. Missing bearer token -> 401.
	if rec := env.doCallback(t, http.MethodGet, "/internal/plugin-callback/component/status", "", nil); rec.Code != http.StatusUnauthorized {
		t.Fatalf("missing token = %d, want 401", rec.Code)
	}

	// 2. Non-Bearer Authorization -> 401.
	req := httptest.NewRequest(http.MethodGet, "/internal/plugin-callback/component/status", nil)
	req.Header.Set("Authorization", "Basic abc")
	rec := httptest.NewRecorder()
	env.mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("non-bearer = %d, want 401", rec.Code)
	}

	// 3. Tampered payload -> 401.
	parts := strings.Split(validReadTok, ".")
	tamperedPayload := base64.RawURLEncoding.EncodeToString([]byte(`{"project":"demo","environment":"staging","namespace":"demo-staging","component":"other","plugin":"postgres","capabilities":["component:read"],"exp":9999999999}`))
	if rec := env.doCallback(t, http.MethodGet, "/internal/plugin-callback/component/status", tamperedPayload+"."+parts[1], nil); rec.Code != http.StatusUnauthorized {
		t.Fatalf("tampered payload = %d, want 401", rec.Code)
	}

	// 4. Tampered signature -> 401.
	badSig := parts[1]
	if badSig[0] == 'a' {
		badSig = "b" + badSig[1:]
	} else {
		badSig = "a" + badSig[1:]
	}
	if rec := env.doCallback(t, http.MethodGet, "/internal/plugin-callback/component/status", parts[0]+"."+badSig, nil); rec.Code != http.StatusUnauthorized {
		t.Fatalf("tampered sig = %d, want 401", rec.Code)
	}

	// 5. Token signed with a different key -> 401.
	otherHandler := api.New(env.state, nil, api.WithPlatformCallbackKey([]byte("different-signing-key-32-bytes!!")))
	wrongKeyTok, err := otherHandler.MintPlatformToken(baseClaims)
	if err != nil {
		t.Fatalf("mint with other key: %v", err)
	}
	if rec := env.doCallback(t, http.MethodGet, "/internal/plugin-callback/component/status", wrongKeyTok, nil); rec.Code != http.StatusUnauthorized {
		t.Fatalf("wrong key = %d, want 401", rec.Code)
	}

	// 6. Valid read token succeeds on component:read endpoint, gets 403 on write & jobs endpoints.
	if rec := env.doCallback(t, http.MethodGet, "/internal/plugin-callback/component/status", validReadTok, nil); rec.Code != http.StatusOK {
		t.Fatalf("valid read token on status = %d %s, want 200", rec.Code, rec.Body.String())
	}
	for _, tc := range []struct {
		method string
		path   string
		body   any
	}{
		{http.MethodPatch, "/internal/plugin-callback/component/settings", map[string]any{"x": 1}},
		{http.MethodPost, "/internal/plugin-callback/component/rollback", map[string]any{"revision": 1}},
		{http.MethodPost, "/internal/plugin-callback/jobs", map[string]any{"image": "busybox:1.36"}},
		{http.MethodGet, "/internal/plugin-callback/jobs", nil},
	} {
		if rec := env.doCallback(t, tc.method, tc.path, validReadTok, tc.body); rec.Code != http.StatusForbidden {
			t.Fatalf("read-only token on %s %s = %d %s, want 403", tc.method, tc.path, rec.Code, rec.Body.String())
		}
	}

	// 7. Jobs-only token gets 403 on component:read and component:write endpoints.
	jobsClaims := baseClaims
	jobsClaims.Capabilities = []spec.PluginCapability{spec.PluginCapabilityJobsRun}
	jobsTok, err := env.handler.MintPlatformToken(jobsClaims)
	if err != nil {
		t.Fatalf("mint jobs token: %v", err)
	}
	if rec := env.doCallback(t, http.MethodGet, "/internal/plugin-callback/component/status", jobsTok, nil); rec.Code != http.StatusForbidden {
		t.Fatalf("jobs-only token on status = %d, want 403", rec.Code)
	}
	if rec := env.doCallback(t, http.MethodGet, "/internal/plugin-callback/component/revisions", jobsTok, nil); rec.Code != http.StatusForbidden {
		t.Fatalf("jobs-only token on revisions = %d, want 403", rec.Code)
	}

	// 8. Expired token -> 401.
	env.advance(6 * time.Minute)
	if rec := env.doCallback(t, http.MethodGet, "/internal/plugin-callback/component/status", validReadTok, nil); rec.Code != http.StatusUnauthorized {
		t.Fatalf("expired token = %d %s, want 401", rec.Code, rec.Body.String())
	}
}

func TestPlatformCallbackComponentStatusAndRevisions(t *testing.T) {
	startedAt := time.Date(2026, 12, 12, 11, 30, 0, 0, time.UTC)
	rev1Time := time.Date(2026, 12, 11, 10, 0, 0, 0, time.UTC)
	rev2Time := time.Date(2026, 12, 12, 10, 0, 0, 0, time.UTC)

	inst := spec.Instance{
		Name:        "db",
		Project:     "demo",
		Environment: "staging",
		Spec:        spec.InstanceSpec{Component: "db"},
		Status: spec.InstanceStatus{
			Phase: spec.PhaseRunning,
			Runtime: &spec.WorkloadStatus{
				Revision:          2,
				Image:             "postgres:16.4",
				DesiredReplicas:   2,
				ReadyReplicas:     2,
				AvailableReplicas: 2,
				UpdatedReplicas:   2,
				Replicas: []spec.ReplicaStatus{{
					Name:      "db-0",
					Phase:     "Running",
					Ready:     true,
					Restarts:  1,
					Image:     "postgres:16.4",
					StartedAt: &startedAt,
				}},
			},
			Revisions: []spec.InstanceRevisionSummary{
				{
					Revision:  1,
					Image:     "postgres:15.8",
					Settings:  json.RawMessage(`{"version":"15","storageGb":20}`),
					CreatedAt: rev1Time,
				},
				{
					Revision:  2,
					Image:     "postgres:16.4",
					Settings:  json.RawMessage(`{"version":"16","storageGb":40}`),
					CreatedAt: rev2Time,
				},
			},
		},
	}
	env := newCallbackTestEnv(t, nil, inst)

	tok, err := env.handler.MintPlatformToken(api.PlatformTokenClaims{
		Project:      "demo",
		Environment:  "staging",
		Namespace:    "demo-staging",
		Component:    "db",
		Plugin:       "postgres",
		Capabilities: []spec.PluginCapability{spec.PluginCapabilityComponentRead},
	})
	if err != nil {
		t.Fatal(err)
	}

	// GET /component/status
	rec := env.doCallback(t, http.MethodGet, "/internal/plugin-callback/component/status", tok, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d %s, want 200", rec.Code, rec.Body.String())
	}
	var statusResp struct {
		Revision          int32  `json:"revision"`
		Image             string `json:"image"`
		DesiredReplicas   int32  `json:"desiredReplicas"`
		ReadyReplicas     int32  `json:"readyReplicas"`
		AvailableReplicas int32  `json:"availableReplicas"`
		UpdatedReplicas   int32  `json:"updatedReplicas"`
		Pods              []struct {
			Name      string `json:"name"`
			Phase     string `json:"phase"`
			Ready     bool   `json:"ready"`
			Restarts  int32  `json:"restarts"`
			Image     string `json:"image"`
			StartedAt string `json:"startedAt"`
		} `json:"pods"`
	}
	if err := json.NewDecoder(rec.Body).Decode(&statusResp); err != nil {
		t.Fatalf("decode status: %v", err)
	}
	if statusResp.Revision != 2 || statusResp.Image != "postgres:16.4" || statusResp.DesiredReplicas != 2 || statusResp.ReadyReplicas != 2 || len(statusResp.Pods) != 1 {
		t.Fatalf("unexpected status: %+v", statusResp)
	}
	if statusResp.Pods[0].Name != "db-0" || !statusResp.Pods[0].Ready || statusResp.Pods[0].Restarts != 1 || statusResp.Pods[0].StartedAt != "2026-12-12T11:30:00Z" {
		t.Fatalf("unexpected pod summary: %+v", statusResp.Pods[0])
	}

	// GET /component/revisions
	rec = env.doCallback(t, http.MethodGet, "/internal/plugin-callback/component/revisions", tok, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("revisions = %d %s, want 200", rec.Code, rec.Body.String())
	}
	var revs []struct {
		Revision  int32          `json:"revision"`
		Image     string         `json:"image"`
		Settings  map[string]any `json:"settings"`
		CreatedAt string         `json:"createdAt"`
	}
	if err := json.NewDecoder(rec.Body).Decode(&revs); err != nil {
		t.Fatalf("decode revisions: %v", err)
	}
	if len(revs) != 2 || revs[0].Revision != 1 || revs[0].Settings["version"] != "15" || revs[1].Revision != 2 || revs[1].CreatedAt != "2026-12-12T10:00:00Z" {
		t.Fatalf("unexpected revisions: %+v", revs)
	}

	// Missing instance returns 404.
	missingTok, _ := env.handler.MintPlatformToken(api.PlatformTokenClaims{
		Project:      "demo",
		Environment:  "staging",
		Namespace:    "demo-staging",
		Component:    "missing",
		Plugin:       "postgres",
		Capabilities: []spec.PluginCapability{spec.PluginCapabilityComponentRead},
	})
	if rec := env.doCallback(t, http.MethodGet, "/internal/plugin-callback/component/status", missingTok, nil); rec.Code != http.StatusNotFound {
		t.Fatalf("missing instance status = %d, want 404", rec.Code)
	}
}

func TestPlatformCallbackSettingsPatchAndRollback(t *testing.T) {
	digest := "sha256:" + strings.Repeat("c", 64)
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
		Spec: spec.ComponentSpec{
			Plugin:        "postgres",
			ComponentType: "postgres",
			SchemaVersion: 2,
			Settings:      json.RawMessage(`{"version":"16","storageGb":20,"backup":{"enabled":true,"retentionDays":7}}`),
		},
	}
	rev1Time := time.Date(2026, 12, 11, 10, 0, 0, 0, time.UTC)
	inst := spec.Instance{
		Name:        "db",
		Project:     "demo",
		Environment: "staging",
		Spec: spec.InstanceSpec{
			Component: "db",
			Settings:  json.RawMessage(`{"storageGb":40,"backup":{"retentionDays":14}}`),
		},
		Status: spec.InstanceStatus{
			Revisions: []spec.InstanceRevisionSummary{{
				Revision:  1,
				Image:     "postgres:15",
				Settings:  json.RawMessage(`{"version":"15","storageGb":25}`),
				CreatedAt: rev1Time,
			}},
		},
	}

	env := newCallbackTestEnv(t, []api.Option{api.WithPluginRegistry(reg)}, pgPlugin, comp, inst)
	writeTok, err := env.handler.MintPlatformToken(api.PlatformTokenClaims{
		Project:      "demo",
		Environment:  "staging",
		Namespace:    "demo-staging",
		Component:    "db",
		Plugin:       "postgres",
		Capabilities: []spec.PluginCapability{spec.PluginCapabilityComponentWrite},
	})
	if err != nil {
		t.Fatal(err)
	}

	// 1. Invalid patch (violates component JSON Schema) -> 400.
	rec := env.doCallback(t, http.MethodPatch, "/internal/plugin-callback/component/settings", writeTok, map[string]any{
		"storageGb": 9999,
	})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("schema-violating settings patch = %d %s, want 400", rec.Code, rec.Body.String())
	}

	// 2. Valid nested patch merges into Instance.Spec.Settings without clobbering sibling fields.
	rec = env.doCallback(t, http.MethodPatch, "/internal/plugin-callback/component/settings", writeTok, map[string]any{
		"backup": map[string]any{"enabled": false},
	})
	if rec.Code != http.StatusNoContent {
		t.Fatalf("valid settings patch = %d %s, want 204", rec.Code, rec.Body.String())
	}

	updated, err := env.state.Instances().Get(context.Background(), "demo", "staging", "db")
	if err != nil {
		t.Fatal(err)
	}
	var merged map[string]any
	if err := json.Unmarshal(updated.Spec.Settings, &merged); err != nil {
		t.Fatalf("unmarshal updated settings: %v", err)
	}
	backup, _ := merged["backup"].(map[string]any)
	if merged["storageGb"] != float64(40) || backup["retentionDays"] != float64(14) || backup["enabled"] != false {
		t.Fatalf("unexpected merged instance settings: %+v", merged)
	}

	// 3. Rollback to non-existent revision -> 404.
	if rec := env.doCallback(t, http.MethodPost, "/internal/plugin-callback/component/rollback", writeTok, map[string]any{
		"revision": 99,
	}); rec.Code != http.StatusNotFound {
		t.Fatalf("rollback missing revision = %d %s, want 404", rec.Code, rec.Body.String())
	}

	// 4. Rollback to invalid revision 0 -> 400.
	if rec := env.doCallback(t, http.MethodPost, "/internal/plugin-callback/component/rollback", writeTok, map[string]any{
		"revision": 0,
	}); rec.Code != http.StatusBadRequest {
		t.Fatalf("rollback rev 0 = %d %s, want 400", rec.Code, rec.Body.String())
	}

	// 5. Rollback to revision 1 replaces Instance.Spec.Settings and returns target summary.
	rec = env.doCallback(t, http.MethodPost, "/internal/plugin-callback/component/rollback", writeTok, map[string]any{
		"revision": 1,
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("rollback rev 1 = %d %s, want 200", rec.Code, rec.Body.String())
	}
	var rbResp struct {
		Revision  int32          `json:"revision"`
		Image     string         `json:"image"`
		Settings  map[string]any `json:"settings"`
		CreatedAt string         `json:"createdAt"`
	}
	if err := json.NewDecoder(rec.Body).Decode(&rbResp); err != nil {
		t.Fatalf("decode rollback: %v", err)
	}
	if rbResp.Revision != 1 || rbResp.Image != "postgres:15" || rbResp.Settings["version"] != "15" || rbResp.Settings["storageGb"] != float64(25) {
		t.Fatalf("unexpected rollback response: %+v", rbResp)
	}

	rolledBack, err := env.state.Instances().Get(context.Background(), "demo", "staging", "db")
	if err != nil {
		t.Fatal(err)
	}
	var rbSettings map[string]any
	if err := json.Unmarshal(rolledBack.Spec.Settings, &rbSettings); err != nil {
		t.Fatal(err)
	}
	if rbSettings["version"] != "15" || rbSettings["storageGb"] != float64(25) {
		t.Fatalf("instance settings after rollback = %+v", rbSettings)
	}
	if _, hasOldBackup := rbSettings["backup"]; hasOldBackup {
		t.Fatalf("rollback should replace Instance.Spec.Settings, not keep stale keys: %+v", rbSettings)
	}
}

func TestPlatformCallbackProviderEffectiveSettingsSchema(t *testing.T) {
	digest := "sha256:" + strings.Repeat("f", 64)
	pgPlugin := postgresPluginWithProviders(digest)
	reg := &stubPluginRegistry{
		assets: map[string]*oci.CachedArtifact{
			mustRefWithDigest(t, pgPlugin.Spec.Ref, digest): postgresProviderSchemaAssets(digest),
		},
	}

	cases := []struct {
		name           string
		compProvider   string
		instSpecProv   string
		instStatusProv string
		compSettings   string
		instSettings   string
		validPatch     map[string]any
		invalidPatch   map[string]any
		expectField    string
		expectVal      float64
	}{
		{
			name:           "pinned Status.Provider uses provider schema",
			instStatusProv: "cnpg",
			compSettings:   `{"version":"16"}`,
			instSettings:   `{"instances":2}`,
			validPatch:     map[string]any{"instances": 4, "poolerMode": "transaction"},
			invalidPatch:   map[string]any{"storageGb": 40},
			expectField:    "instances",
			expectVal:      4,
		},
		{
			name:         "Spec.Provider uses provider schema",
			instSpecProv: "cnpg",
			compSettings: `{"version":"16"}`,
			instSettings: `{"instances":2}`,
			validPatch:   map[string]any{"instances": 6},
			invalidPatch: map[string]any{"storageGb": 40},
			expectField:  "instances",
			expectVal:    6,
		},
		{
			name:         "inherited Component.Spec.Provider uses provider schema",
			compProvider: "cnpg",
			compSettings: `{"version":"16","instances":2}`,
			validPatch:   map[string]any{"instances": 5},
			invalidPatch: map[string]any{"storageGb": 40},
			expectField:  "instances",
			expectVal:    5,
		},
		{
			name:         "provider without override falls back to base schema",
			compProvider: "builtin",
			compSettings: `{"version":"16","storageGb":20}`,
			validPatch:   map[string]any{"storageGb": 60},
			invalidPatch: map[string]any{"instances": 3},
			expectField:  "storageGb",
			expectVal:    60,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			comp := spec.Component{
				Name:    "db",
				Project: "demo",
				Spec: spec.ComponentSpec{
					Plugin:        "postgres",
					ComponentType: "postgres",
					Provider:      tc.compProvider,
					SchemaVersion: 2,
					Settings:      json.RawMessage(tc.compSettings),
				},
			}
			inst := spec.Instance{
				Name:        "db",
				Project:     "demo",
				Environment: "staging",
				Spec: spec.InstanceSpec{
					Component: "db",
					Provider:  tc.instSpecProv,
					Settings:  json.RawMessage(tc.instSettings),
				},
				Status: spec.InstanceStatus{
					Provider: tc.instStatusProv,
				},
			}
			env := newCallbackTestEnv(t, []api.Option{api.WithPluginRegistry(reg)}, pgPlugin, comp, inst)
			writeTok, err := env.handler.MintPlatformToken(api.PlatformTokenClaims{
				Project:      "demo",
				Environment:  "staging",
				Namespace:    "demo-staging",
				Component:    "db",
				Plugin:       "postgres",
				Capabilities: []spec.PluginCapability{spec.PluginCapabilityComponentWrite},
			})
			if err != nil {
				t.Fatal(err)
			}

			// Invalid patch against effective provider schema -> 400.
			rec := env.doCallback(t, http.MethodPatch, "/internal/plugin-callback/component/settings", writeTok, tc.invalidPatch)
			if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "settings validation failed") {
				t.Fatalf("invalid callback patch = %d %s, want 400 settings validation failed", rec.Code, rec.Body.String())
			}

			// Valid patch against effective provider schema -> 204 and persisted.
			rec = env.doCallback(t, http.MethodPatch, "/internal/plugin-callback/component/settings", writeTok, tc.validPatch)
			if rec.Code != http.StatusNoContent {
				t.Fatalf("valid callback patch = %d %s, want 204", rec.Code, rec.Body.String())
			}

			updated, err := env.state.Instances().Get(context.Background(), "demo", "staging", "db")
			if err != nil {
				t.Fatal(err)
			}
			var got map[string]any
			if err := json.Unmarshal(updated.Spec.Settings, &got); err != nil {
				t.Fatalf("unmarshal updated settings: %v", err)
			}
			if got[tc.expectField] != tc.expectVal {
				t.Fatalf("updated settings[%q] = %v, want %v (full=%+v)", tc.expectField, got[tc.expectField], tc.expectVal, got)
			}
		})
	}
}

func TestPlatformCallbackJobsCreateAndListTasks(t *testing.T) {
	olderTime := time.Date(2026, 12, 12, 11, 0, 0, 0, time.UTC)
	startedTime := time.Date(2026, 12, 12, 11, 1, 0, 0, time.UTC)
	completedTime := time.Date(2026, 12, 12, 11, 2, 0, 0, time.UTC)

	existingTask := spec.Task{
		Name:        "backup-old",
		Project:     "demo",
		Environment: "staging",
		CreatedAt:   olderTime,
		Spec: spec.TaskSpec{
			Component: "db",
			Plugin:    "postgres",
			Image:     "postgres:16",
			Labels:    map[string]string{"type": "backup"},
		},
		Status: spec.TaskStatus{
			Phase:       spec.TaskPhaseSucceeded,
			JobName:     "backup-old-job",
			StartedAt:   &startedTime,
			CompletedAt: &completedTime,
			Succeeded:   1,
			Message:     "backup complete",
		},
	}
	otherCompTask := spec.Task{
		Name:        "other-comp-task",
		Project:     "demo",
		Environment: "staging",
		CreatedAt:   olderTime,
		Spec: spec.TaskSpec{
			Component: "other-db",
			Plugin:    "postgres",
			Image:     "postgres:16",
		},
	}
	otherPluginTask := spec.Task{
		Name:        "other-plugin-task",
		Project:     "demo",
		Environment: "staging",
		CreatedAt:   olderTime,
		Spec: spec.TaskSpec{
			Component: "db",
			Plugin:    "monitor",
			Image:     "busybox:1.36",
		},
	}

	env := newCallbackTestEnv(t, nil, existingTask, otherCompTask, otherPluginTask)
	jobsTok, err := env.handler.MintPlatformToken(api.PlatformTokenClaims{
		Project:      "demo",
		Environment:  "staging",
		Namespace:    "demo-staging",
		Component:    "db",
		Plugin:       "postgres",
		Capabilities: []spec.PluginCapability{spec.PluginCapabilityJobsRun},
	})
	if err != nil {
		t.Fatal(err)
	}

	// 1. Empty image rejected with 400.
	if rec := env.doCallback(t, http.MethodPost, "/internal/plugin-callback/jobs", jobsTok, map[string]any{
		"name": "bad-job",
	}); rec.Code != http.StatusBadRequest {
		t.Fatalf("empty image = %d %s, want 400", rec.Code, rec.Body.String())
	}

	// 2. Create a named Task with full spec.
	ttl := int32(3600)
	rec := env.doCallback(t, http.MethodPost, "/internal/plugin-callback/jobs", jobsTok, map[string]any{
		"name":                    "backup-now",
		"image":                   "postgres:16.4",
		"command":                 []string{"pg_dump"},
		"args":                    []string{"--format=custom"},
		"env":                     map[string]string{"PGDATABASE": "app"},
		"secretEnv":               map[string]string{"PGPASSWORD": "password"},
		"labels":                  map[string]string{"trigger": "manual"},
		"ttlSecondsAfterFinished": ttl,
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("create job = %d %s, want 201", rec.Code, rec.Body.String())
	}
	var created struct {
		Name      string            `json:"name"`
		Phase     string            `json:"phase"`
		Labels    map[string]string `json:"labels"`
		CreatedAt string            `json:"createdAt"`
	}
	if err := json.NewDecoder(rec.Body).Decode(&created); err != nil {
		t.Fatalf("decode created job: %v", err)
	}
	if created.Name != "backup-now" || created.Phase != "Pending" || created.Labels["trigger"] != "manual" || created.CreatedAt == "" {
		t.Fatalf("unexpected created job info: %+v", created)
	}

	storedTask, err := env.state.Tasks().Get(context.Background(), "demo", "staging", "backup-now")
	if err != nil {
		t.Fatalf("get created Task: %v", err)
	}
	if storedTask.Spec.Component != "db" || storedTask.Spec.Plugin != "postgres" || storedTask.Spec.Image != "postgres:16.4" {
		t.Fatalf("unexpected Task spec: %+v", storedTask.Spec)
	}
	if storedTask.Spec.Env["PGDATABASE"] != "app" || storedTask.Spec.SecretEnv["PGPASSWORD"] != "password" ||
		storedTask.Spec.TTLSecondsAfterFinished == nil || *storedTask.Spec.TTLSecondsAfterFinished != ttl {
		t.Fatalf("unexpected Task env/ttl: %+v", storedTask.Spec)
	}

	// 3. Create an unnamed Task -> auto-generated name.
	env.advance(10 * time.Second)
	rec = env.doCallback(t, http.MethodPost, "/internal/plugin-callback/jobs", jobsTok, map[string]any{
		"image": "postgres:16.4",
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("create auto-named job = %d %s, want 201", rec.Code, rec.Body.String())
	}
	var autoCreated struct {
		Name string `json:"name"`
	}
	if err := json.NewDecoder(rec.Body).Decode(&autoCreated); err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(autoCreated.Name, "db-") {
		t.Fatalf("expected auto-generated task name starting with db-, got %q", autoCreated.Name)
	}

	// 4. List jobs -> returns ONLY matching component + plugin tasks sorted newest first.
	rec = env.doCallback(t, http.MethodGet, "/internal/plugin-callback/jobs", jobsTok, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("list jobs = %d %s, want 200", rec.Code, rec.Body.String())
	}
	var jobs []struct {
		Name        string            `json:"name"`
		Phase       string            `json:"phase"`
		JobName     string            `json:"jobName"`
		Labels      map[string]string `json:"labels"`
		CreatedAt   string            `json:"createdAt"`
		StartedAt   string            `json:"startedAt"`
		CompletedAt string            `json:"completedAt"`
		Succeeded   int32             `json:"succeeded"`
		Message     string            `json:"message"`
	}
	if err := json.NewDecoder(rec.Body).Decode(&jobs); err != nil {
		t.Fatalf("decode jobs list: %v", err)
	}
	if len(jobs) != 3 {
		t.Fatalf("expected 3 matching tasks, got %d: %+v", len(jobs), jobs)
	}
	if jobs[0].Name != autoCreated.Name || jobs[1].Name != "backup-now" || jobs[2].Name != "backup-old" {
		t.Fatalf("expected newest-first order [%s, backup-now, backup-old], got [%s, %s, %s]",
			autoCreated.Name, jobs[0].Name, jobs[1].Name, jobs[2].Name)
	}
	if jobs[2].Phase != "Succeeded" || jobs[2].JobName != "backup-old-job" || jobs[2].Succeeded != 1 ||
		jobs[2].StartedAt != "2026-12-12T11:01:00Z" || jobs[2].CompletedAt != "2026-12-12T11:02:00Z" || jobs[2].Message != "backup complete" {
		t.Fatalf("unexpected existing task info: %+v", jobs[2])
	}
}

func TestActionContextMintsScopedPlatformCallbackCredentials(t *testing.T) {
	var (
		mu      sync.Mutex
		gotURL  string
		gotTok  string
		gotCode int
	)
	backend := &testPluginBackend{}
	pluginSrv := startActionPluginServer(t, backend)

	pgWithCaps := readyPostgresPlugin(pluginSrv.URL)
	pgWithCaps.Spec.ApprovedCapabilities = []spec.PluginCapability{
		spec.PluginCapabilityComponentRead,
	}
	pgNoCaps := readyPostgresPlugin(pluginSrv.URL)
	pgNoCaps.Name = "readonly-ui"

	inst := spec.Instance{
		Name:        "db",
		Project:     "demo",
		Environment: "staging",
		Spec:        spec.InstanceSpec{Component: "db"},
		Status: spec.InstanceStatus{
			Runtime: &spec.WorkloadStatus{Revision: 7, Image: "postgres:16"},
		},
	}
	items := []any{
		project("demo"),
		environment("demo", "staging"),
		pluginComponent("demo", "db", "postgres", "postgres"),
		inst,
		pgWithCaps,
		pgNoCaps,
	}
	proxy := pluginrpc.NewProxy(pluginrpc.TokenFunc(func(context.Context, string) (string, error) {
		return "plugin-secret", nil
	}))

	s := newTestServerWithOpts(t, admin, adminPolicy, []api.Option{
		api.WithActionProxy(proxy),
	}, items...)
	apiSrv := httptest.NewServer(s.mux)
	defer apiSrv.Close()

	backend.invokeResp = func(ctx context.Context, req *connect.Request[pluginv1.InvokeActionRequest]) (*connect.Response[pluginv1.InvokeActionResponse], error) {
		actx := req.Msg.GetContext()
		mu.Lock()
		gotURL = actx.GetPlatformUrl()
		gotTok = actx.GetPlatformToken()
		mu.Unlock()

		if actx.GetPlatformUrl() != "" && actx.GetPlatformToken() != "" {
			cbReq, err := http.NewRequestWithContext(ctx, http.MethodGet, actx.GetPlatformUrl()+"/component/status", nil)
			if err != nil {
				return nil, err
			}
			cbReq.Header.Set("Authorization", "Bearer "+actx.GetPlatformToken())
			cbResp, err := http.DefaultClient.Do(cbReq)
			if err != nil {
				return nil, err
			}
			defer func() { _ = cbResp.Body.Close() }()
			mu.Lock()
			gotCode = cbResp.StatusCode
			mu.Unlock()
		}
		return connect.NewResponse(&pluginv1.InvokeActionResponse{ResultJson: `{"ok":true}`}), nil
	}

	req, _ := http.NewRequest(http.MethodPost, apiSrv.URL+"/api/projects/demo/environments/staging/components/db/actions/postgres/query", strings.NewReader(`{}`))
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST action: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("POST action status = %d, want 200", resp.StatusCode)
	}

	mu.Lock()
	u, tok, code := gotURL, gotTok, gotCode
	mu.Unlock()
	if u != apiSrv.URL+"/internal/plugin-callback" {
		t.Fatalf("PlatformUrl = %q, want %q", u, apiSrv.URL+"/internal/plugin-callback")
	}
	if tok == "" {
		t.Fatal("expected non-empty PlatformToken")
	}
	if code != http.StatusOK {
		t.Fatalf("plugin callback /component/status = %d, want 200", code)
	}

	// Plugin with NO approved capabilities receives empty PlatformUrl & PlatformToken.
	mu.Lock()
	gotURL, gotTok, gotCode = "", "", 0
	mu.Unlock()

	s.state.seed(pluginComponent("demo", "ui", "readonly-ui", "postgres"))
	s.state.seed(instance("demo", "staging", "ui", spec.InstanceStatus{}))

	req2, _ := http.NewRequest(http.MethodPost, apiSrv.URL+"/api/projects/demo/environments/staging/components/ui/actions/readonly-ui/query", strings.NewReader(`{}`))
	req2.Header.Set("Content-Type", "application/json")
	resp2, err := http.DefaultClient.Do(req2)
	if err != nil {
		t.Fatalf("POST no-caps action: %v", err)
	}
	_ = resp2.Body.Close()
	if resp2.StatusCode != http.StatusOK {
		t.Fatalf("POST no-caps action = %d, want 200", resp2.StatusCode)
	}
	mu.Lock()
	u2, tok2 := gotURL, gotTok
	mu.Unlock()
	if u2 != "" || tok2 != "" {
		t.Fatalf("expected empty PlatformUrl & PlatformToken when plugin has no capabilities, got url=%q tok=%q", u2, tok2)
	}
}
