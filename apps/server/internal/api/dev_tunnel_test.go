package api_test

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"

	"github.com/moonrakeproject/moonrake/apps/server/internal/api"
	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/packages/core/oci"
	"github.com/moonrakeproject/moonrake/packages/core/rbac"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
)

type tunnelWireFrame struct {
	Type         string              `json:"type"`
	Plugin       string              `json:"plugin,omitempty"`
	Manifest     json.RawMessage     `json:"manifest,omitempty"`
	UIBaseURL    string              `json:"uiBaseUrl,omitempty"`
	UIEntry      string              `json:"uiEntry,omitempty"`
	ID           string              `json:"id,omitempty"`
	Method       string              `json:"method,omitempty"`
	Path         string              `json:"path,omitempty"`
	Headers      map[string][]string `json:"headers,omitempty"`
	Status       int                 `json:"status,omitempty"`
	BodyBase64   string              `json:"bodyBase64,omitempty"`
	Action       string              `json:"action,omitempty"`
	ContextJSON  string              `json:"contextJson,omitempty"`
	PayloadJSON  string              `json:"payloadJson,omitempty"`
	Streaming    bool                `json:"streaming,omitempty"`
	ResultJSON   string              `json:"resultJson,omitempty"`
	Event        string              `json:"event,omitempty"`
	DataJSON     string              `json:"dataJson,omitempty"`
	BinaryBase64 string              `json:"binaryBase64,omitempty"`
	Error        string              `json:"error,omitempty"`
	ErrorCode    string              `json:"errorCode,omitempty"`
}

func TestDevTunnelIsolationUIProxyAndActions(t *testing.T) {
	audits := installAuditCapture(t)

	aliceID := spec.Identity{User: "oidc:alice", Groups: []string{spec.GroupAuthenticated}, Method: "oidc"}
	bobID := spec.Identity{User: "oidc:bob", Groups: []string{spec.GroupAuthenticated}, Method: "oidc"}

	proj := spec.Project{
		Name: "demo",
		Spec: spec.ProjectSpec{
			Variables: []spec.EnvVar{{Name: "PROJ_VAR", Value: strPtr("from-project")}},
		},
	}
	envObj := spec.Environment{
		Name:    "staging",
		Project: "demo",
		Spec: spec.EnvironmentSpec{
			Variables: []spec.EnvVar{{Name: "ENV_VAR", Value: strPtr("staging")}},
		},
	}
	comp := spec.Component{
		Name:    "db",
		Project: "demo",
		Labels:  map[string]string{"moonrake.io/plugin": "dev-pg"},
		Spec: spec.ComponentSpec{
			Plugin:        "dev-pg",
			ComponentType: "postgres",
			Settings:      json.RawMessage(`{"version":"16","storageGb":20}`),
		},
	}
	inst := spec.Instance{
		Name:        "db",
		Project:     "demo",
		Environment: "staging",
		Labels:      map[string]string{"moonrake.io/plugin": "dev-pg"},
		Spec: spec.InstanceSpec{
			Component: "db",
			Settings:  json.RawMessage(`{"storageGb":40}`),
		},
		Status: spec.InstanceStatus{
			Phase: spec.PhaseRunning,
			ComponentOutputs: map[string]spec.OutputValue{
				"host": {Value: "db.demo-staging.svc"},
			},
		},
	}
	outputsSeed := componentOutputsSeed{
		Project:     "demo",
		Environment: "staging",
		Component:   "db",
		Data:        map[string][]byte{"DATABASE_URL": []byte("postgres://secret@db.demo-staging.svc/app")},
	}
	clusterPlugin := spec.Plugin{
		Name: "installed-redis",
		Spec: spec.PluginSpec{
			Ref:     "ghcr.io/moonrakeproject/plugin-redis:1.0.0",
			Scope:   spec.PluginScope{Type: spec.PluginScopeCluster},
			Enabled: boolPtr(true),
		},
		Status: spec.PluginStatus{
			Phase:   spec.PluginPhaseReady,
			Version: "1.0.0",
		},
	}

	policy := testPolicy{
		{Subject: aliceID.User, Action: rbac.ActionPluginsRead},
		{Subject: aliceID.User, Action: rbac.ActionPluginsCreate},
		{Subject: aliceID.User, Action: rbac.PluginAction("dev-pg", "query"), Level: driver.ScopeEnvironment, Project: "demo", Environment: "staging"},
		{Subject: aliceID.User, Action: rbac.PluginAction("dev-pg", "tail"), Level: driver.ScopeEnvironment, Project: "demo", Environment: "staging"},
		{Subject: bobID.User, Action: rbac.ActionPluginsRead},
	}

	st := newFakeState(policy, proj, envObj, comp, inst, outputsSeed, clusterPlugin)
	rt := newFakeRuntime(st.rec)

	mux := http.NewServeMux()
	authMW := func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			id := aliceID
			if r.Header.Get("X-Test-User") == "bob" {
				id = bobID
			}
			next.ServeHTTP(w, r.WithContext(spec.WithIdentity(r.Context(), id)))
		})
	}
	api.New(st, rt).Register(mux, authMW)

	srv := httptest.NewServer(mux)
	defer srv.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/api/dev/plugins/tunnel"
	conn, _, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{
		HTTPHeader: http.Header{"X-Test-User": {"alice"}},
	})
	if err != nil {
		t.Fatalf("dial dev tunnel: %v", err)
	}

	manifest := &oci.Manifest{
		Name:             "dev-pg",
		DisplayName:      "Dev Postgres",
		Version:          "0.0.1-dev",
		PluginAPIVersion: "1.0",
		UIEntry:          "entry.js",
		ComponentTypes: []oci.ComponentTypeManifest{{
			ID:             "postgres",
			DisplayName:    "PostgreSQL",
			SchemaVersion:  1,
			SettingsSchema: json.RawMessage(`{"type":"object"}`),
		}},
		Panels: []oci.PanelManifest{{
			ID:             "explorer",
			Title:          "Explorer",
			ComponentTypes: []string{"postgres"},
		}},
		Actions: []oci.ActionManifest{
			{ID: "query", ComponentTypes: []string{"postgres"}, Role: spec.PluginActionRoleViewer},
			{ID: "tail", ComponentTypes: []string{"postgres"}, Role: spec.PluginActionRoleViewer, Streaming: true},
			{ID: "drop", ComponentTypes: []string{"postgres"}, Role: spec.PluginActionRoleAdmin, Mutating: true},
		},
	}
	manifestBytes, err := json.Marshal(manifest)
	if err != nil {
		t.Fatal(err)
	}
	if err := wsjson.Write(ctx, conn, tunnelWireFrame{
		Type:      "register",
		Plugin:    "dev-pg",
		Manifest:  manifestBytes,
		UIBaseURL: "http://127.0.0.1:5173",
	}); err != nil {
		t.Fatalf("write register: %v", err)
	}

	var ack tunnelWireFrame
	if err := wsjson.Read(ctx, conn, &ack); err != nil {
		t.Fatalf("read register ack: %v", err)
	}
	if ack.Type != "registered" || ack.Plugin != "dev-pg" {
		t.Fatalf("unexpected ack: %+v", ack)
	}

	var (
		mu              sync.Mutex
		seenUIPath      string
		seenActionCtx   map[string]any
		seenPayload     string
		receivedActions []string
	)
	loopDone := make(chan struct{})
	go func() {
		defer close(loopDone)
		for {
			var frame tunnelWireFrame
			if err := wsjson.Read(ctx, conn, &frame); err != nil {
				return
			}
			switch frame.Type {
			case "http_request":
				mu.Lock()
				seenUIPath = frame.Path
				mu.Unlock()
				_ = wsjson.Write(ctx, conn, tunnelWireFrame{
					Type:   "http_response",
					ID:     frame.ID,
					Status: http.StatusOK,
					Headers: map[string][]string{
						"Content-Type":  {"application/javascript; charset=utf-8"},
						"Cache-Control": {"public, max-age=3600"},
					},
					BodyBase64: base64.StdEncoding.EncodeToString([]byte(`export const panel = "dev-hmr-ok";`)),
				})
			case "action_request":
				mu.Lock()
				receivedActions = append(receivedActions, frame.Action)
				seenPayload = frame.PayloadJSON
				_ = json.Unmarshal([]byte(frame.ContextJSON), &seenActionCtx)
				mu.Unlock()

				if frame.Streaming {
					_ = wsjson.Write(ctx, conn, tunnelWireFrame{
						Type:     "action_event",
						ID:       frame.ID,
						Event:    "started",
						DataJSON: `{"line":"hello from dev"}`,
					})
					_ = wsjson.Write(ctx, conn, tunnelWireFrame{
						Type:         "action_event",
						ID:           frame.ID,
						Event:        "chunk",
						BinaryBase64: base64.StdEncoding.EncodeToString([]byte("raw-bytes")),
					})
					_ = wsjson.Write(ctx, conn, tunnelWireFrame{
						Type: "action_done",
						ID:   frame.ID,
					})
				} else {
					_ = wsjson.Write(ctx, conn, tunnelWireFrame{
						Type:       "action_response",
						ID:         frame.ID,
						ResultJSON: `{"from":"dev-tunnel","rows":3}`,
					})
				}
			}
		}
	}()

	doAs := func(user, method, path, body string) *http.Response {
		t.Helper()
		var bodyReader io.Reader
		if body != "" {
			bodyReader = strings.NewReader(body)
		}
		req, err := http.NewRequestWithContext(ctx, method, srv.URL+path, bodyReader)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("X-Test-User", user)
		if body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		resp, err := srv.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		return resp
	}

	// 1. Alice sees both installed-redis and dev-pg (marked dev: true).
	resp := doAs("alice", http.MethodGet, "/api/plugins", "")
	var alicePlugins []api.PluginResponse
	if err := json.NewDecoder(resp.Body).Decode(&alicePlugins); err != nil {
		t.Fatalf("decode alice plugins: %v", err)
	}
	_ = resp.Body.Close()
	if len(alicePlugins) != 2 || alicePlugins[0].Name != "dev-pg" || !alicePlugins[0].Dev || alicePlugins[0].Status.UIEntry != "entry.js" || alicePlugins[1].Name != "installed-redis" || alicePlugins[1].Dev {
		t.Fatalf("alice plugins = %+v", alicePlugins)
	}

	// 2. Bob does NOT see Alice's dev plugin!
	resp = doAs("bob", http.MethodGet, "/api/plugins", "")
	var bobPlugins []api.PluginResponse
	if err := json.NewDecoder(resp.Body).Decode(&bobPlugins); err != nil {
		t.Fatalf("decode bob plugins: %v", err)
	}
	_ = resp.Body.Close()
	if len(bobPlugins) != 1 || bobPlugins[0].Name != "installed-redis" {
		t.Fatalf("bob should not see alice's dev plugin, got %+v", bobPlugins)
	}

	// 3. Alice fetches entry.js and nested Vite chunks via tunnel (always Cache-Control: no-store); Bob gets 404.
	for _, uiTC := range []struct {
		reqPath  string
		wantPath string
	}{
		{"/api/plugins/dev-pg/dev/ui/entry.js?t=42", "/entry.js?t=42"},
		{"/api/plugins/dev-pg/dev/ui/assets/explorer-chunk.js", "/assets/explorer-chunk.js"},
	} {
		resp = doAs("alice", http.MethodGet, uiTC.reqPath, "")
		uiBytes, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK || string(uiBytes) != `export const panel = "dev-hmr-ok";` {
			t.Fatalf("alice dev ui (%s) = %d %q", uiTC.reqPath, resp.StatusCode, string(uiBytes))
		}
		if cc := resp.Header.Get("Cache-Control"); cc != "no-store" {
			t.Fatalf("dev ui (%s) Cache-Control = %q, want no-store", uiTC.reqPath, cc)
		}
		mu.Lock()
		gotUIPath := seenUIPath
		mu.Unlock()
		if gotUIPath != uiTC.wantPath {
			t.Fatalf("tunnel received ui path %q, want %q", gotUIPath, uiTC.wantPath)
		}
	}

	badDevUI := doAs("alice", http.MethodGet, "/api/plugins/dev-pg/dev/ui/%2e%2e/secret.js", "")
	_ = badDevUI.Body.Close()
	if badDevUI.StatusCode != http.StatusBadRequest {
		t.Fatalf("dev ui traversal = %d, want 400", badDevUI.StatusCode)
	}

	bobUIResp := doAs("bob", http.MethodGet, "/api/plugins/dev-pg/dev/ui/entry.js", "")
	_ = bobUIResp.Body.Close()
	if bobUIResp.StatusCode != http.StatusNotFound {
		t.Fatalf("bob dev ui = %d, want 404", bobUIResp.StatusCode)
	}

	// 4. Alice invokes unary action through tunnel and receives real ActionContext.
	resp = doAs("alice", http.MethodPost, "/api/projects/demo/environments/staging/components/db/actions/dev-pg/query", `{"sql":"SELECT 1"}`)
	actionBody, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(actionBody), `"dev-tunnel"`) {
		t.Fatalf("unary dev action = %d %s", resp.StatusCode, string(actionBody))
	}
	mu.Lock()
	if seenPayload != `{"sql":"SELECT 1"}` {
		t.Fatalf("seenPayload = %q", seenPayload)
	}
	if seenActionCtx["project"] != "demo" || seenActionCtx["environment"] != "staging" || seenActionCtx["namespace"] != "demo-staging" ||
		seenActionCtx["component"] != "db" || seenActionCtx["componentType"] != "postgres" {
		t.Fatalf("seenActionCtx = %+v", seenActionCtx)
	}
	outputsMap, _ := seenActionCtx["outputs"].(map[string]any)
	if outputsMap["host"] != "db.demo-staging.svc" || outputsMap["DATABASE_URL"] != "postgres://secret@db.demo-staging.svc/app" {
		t.Fatalf("expected real cluster outputs + secret in ActionContext, got %+v", outputsMap)
	}
	settingsMap, _ := seenActionCtx["settings"].(map[string]any)
	if settingsMap["version"] != "16" || settingsMap["storageGb"] != float64(40) {
		t.Fatalf("expected merged settings in ActionContext, got %+v", settingsMap)
	}
	mu.Unlock()

	// 5. RBAC is still enforced before forwarding to the dev tunnel.
	denyResp := doAs("alice", http.MethodPost, "/api/projects/demo/environments/staging/components/db/actions/dev-pg/drop", `{}`)
	_ = denyResp.Body.Close()
	if denyResp.StatusCode != http.StatusForbidden {
		t.Fatalf("unauthorized dev action = %d, want 403", denyResp.StatusCode)
	}

	// 6. Alice invokes streaming action through tunnel and receives SSE events.
	streamResp := doAs("alice", http.MethodPost, "/api/projects/demo/environments/staging/components/db/actions/dev-pg/tail", `{}`)
	if streamResp.StatusCode != http.StatusOK || !strings.Contains(streamResp.Header.Get("Content-Type"), "text/event-stream") {
		b, _ := io.ReadAll(streamResp.Body)
		_ = streamResp.Body.Close()
		t.Fatalf("streaming dev action = %d (%s) %s", streamResp.StatusCode, streamResp.Header.Get("Content-Type"), string(b))
	}
	var sseLines []string
	scanner := bufio.NewScanner(streamResp.Body)
	for scanner.Scan() {
		sseLines = append(sseLines, scanner.Text())
	}
	_ = streamResp.Body.Close()
	sseJoined := strings.Join(sseLines, "\n")
	if !strings.Contains(sseJoined, "event: started") || !strings.Contains(sseJoined, "hello from dev") || !strings.Contains(sseJoined, base64.StdEncoding.EncodeToString([]byte("raw-bytes"))) {
		t.Fatalf("unexpected SSE stream output:\n%s", sseJoined)
	}

	actionAudits := audits.pluginActionAudits()
	if len(actionAudits) < 3 {
		t.Fatalf("expected >= 3 plugin_action audit entries, got %d: %+v", len(actionAudits), actionAudits)
	}

	// 7. Disconnect WebSocket and verify immediate cleanup.
	_ = conn.Close(websocket.StatusNormalClosure, "done")
	<-loopDone

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		r := doAs("alice", http.MethodGet, "/api/plugins", "")
		var list []api.PluginResponse
		_ = json.NewDecoder(r.Body).Decode(&list)
		_ = r.Body.Close()
		if len(list) == 1 && list[0].Name == "installed-redis" {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}

	afterUI := doAs("alice", http.MethodGet, "/api/plugins/dev-pg/dev/ui/entry.js", "")
	_ = afterUI.Body.Close()
	if afterUI.StatusCode != http.StatusNotFound {
		t.Fatalf("dev ui after disconnect = %d, want 404", afterUI.StatusCode)
	}
}

func TestDevTunnelRegisterAcceptsTopLevelUIEntryFallback(t *testing.T) {
	aliceID := spec.Identity{User: "oidc:alice", Groups: []string{spec.GroupAuthenticated}, Method: "oidc"}
	policy := testPolicy{
		{Subject: aliceID.User, Action: rbac.ActionPluginsRead},
		{Subject: aliceID.User, Action: rbac.ActionPluginsCreate},
	}
	st := newFakeState(policy)
	rt := newFakeRuntime(st.rec)

	mux := http.NewServeMux()
	authMW := func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			next.ServeHTTP(w, r.WithContext(spec.WithIdentity(r.Context(), aliceID)))
		})
	}
	api.New(st, rt).Register(mux, authMW)
	srv := httptest.NewServer(mux)
	defer srv.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/api/dev/plugins/tunnel"
	conn, _, err := websocket.Dial(ctx, wsURL, nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer func() {
		_ = conn.Close(websocket.StatusNormalClosure, "done")
	}()

	manifestBytes := json.RawMessage(`{
		"name": "dev-fallback",
		"version": "0.1.0-dev",
		"pluginApiVersion": "1.0",
		"panels": [{"id": "overview", "title": "Overview", "componentTypes": ["*"]}]
	}`)
	if err := wsjson.Write(ctx, conn, tunnelWireFrame{
		Type:     "register",
		Plugin:   "dev-fallback",
		Manifest: manifestBytes,
		UIEntry:  "entry.js",
	}); err != nil {
		t.Fatalf("write register: %v", err)
	}

	var ack tunnelWireFrame
	if err := wsjson.Read(ctx, conn, &ack); err != nil {
		t.Fatalf("read ack: %v", err)
	}
	if ack.Type != "registered" || ack.Plugin != "dev-fallback" {
		t.Fatalf("ack = %+v", ack)
	}

	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL+"/api/plugins/dev-fallback", nil)
	resp, err := srv.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	var got api.PluginResponse
	if err := json.NewDecoder(resp.Body).Decode(&got); err != nil {
		t.Fatal(err)
	}
	if got.Status.UIEntry != "entry.js" || len(got.Status.Panels) != 1 || got.Status.Panels[0].ID != "overview" {
		t.Fatalf("got dev plugin = %+v", got)
	}
}

func TestDevTunnelOwnerAuthzWithoutClusterRoleAndSlowStreamIsolation(t *testing.T) {
	aliceID := spec.Identity{User: "oidc:alice", Groups: []string{spec.GroupAuthenticated}, Method: "oidc"}
	bobID := spec.Identity{User: "oidc:bob", Groups: []string{spec.GroupAuthenticated}, Method: "oidc"}

	items := []any{
		project("demo"),
		environment("demo", "staging"),
		project("secret"),
		environment("secret", "prod"),
		pluginComponent("demo", "db", "dev-only", "postgres"),
		instance("demo", "staging", "db", spec.InstanceStatus{}),
		pluginComponent("secret", "db", "dev-only", "postgres"),
		instance("secret", "prod", "db", spec.InstanceStatus{}),
	}

	policy := testPolicy{
		{Subject: aliceID.User, Action: rbac.ActionPluginsCreate},
		{Subject: aliceID.User, Action: rbac.ActionPluginsRead},
		{Subject: aliceID.User, Action: rbac.ActionComponentsRead, Level: driver.ScopeProject, Project: "demo"},
		{Subject: aliceID.User, Action: rbac.ActionInstancesRead, Level: driver.ScopeEnvironment, Project: "demo", Environment: "staging"},
		{Subject: aliceID.User, Action: rbac.ActionInstancesWrite, Level: driver.ScopeEnvironment, Project: "demo", Environment: "staging"},
		{Subject: bobID.User, Action: rbac.ActionInstancesRead, Level: driver.ScopeEnvironment, Project: "demo", Environment: "staging"},
		{Subject: bobID.User, Action: rbac.ActionInstancesWrite, Level: driver.ScopeEnvironment, Project: "demo", Environment: "staging"},
	}

	st := newFakeState(policy, items...)
	rt := newFakeRuntime(st.rec)

	mux := http.NewServeMux()
	authMW := func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			id := aliceID
			if r.Header.Get("X-Test-User") == "bob" {
				id = bobID
			}
			next.ServeHTTP(w, r.WithContext(spec.WithIdentity(r.Context(), id)))
		})
	}
	api.New(st, rt).Register(mux, authMW)
	srv := httptest.NewServer(mux)
	defer srv.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/api/dev/plugins/tunnel"
	conn, _, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{
		HTTPHeader: http.Header{"X-Test-User": {"alice"}},
	})
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer func() { _ = conn.Close(websocket.StatusNormalClosure, "done") }()

	manifest := &oci.Manifest{
		Name:             "dev-only",
		Version:          "0.0.1-dev",
		PluginAPIVersion: "1.0",
		UIEntry:          "entry.js",
		Actions: []oci.ActionManifest{
			{ID: "inspect", ComponentTypes: []string{"postgres"}, Role: spec.PluginActionRoleViewer},
			{ID: "mutate", ComponentTypes: []string{"postgres"}, Role: spec.PluginActionRoleEditor, Mutating: true},
			{ID: "nuke", ComponentTypes: []string{"postgres"}, Role: spec.PluginActionRoleAdmin, Mutating: true},
			{ID: "flood", ComponentTypes: []string{"postgres"}, Role: spec.PluginActionRoleViewer, Streaming: true},
		},
	}
	manifestBytes, _ := json.Marshal(manifest)
	if err := wsjson.Write(ctx, conn, tunnelWireFrame{
		Type:     "register",
		Plugin:   "dev-only",
		Manifest: manifestBytes,
	}); err != nil {
		t.Fatalf("write register: %v", err)
	}
	var ack tunnelWireFrame
	if err := wsjson.Read(ctx, conn, &ack); err != nil {
		t.Fatalf("read ack: %v", err)
	}

	var writeMu sync.Mutex
	writeFrame := func(f tunnelWireFrame) error {
		writeMu.Lock()
		defer writeMu.Unlock()
		return wsjson.Write(ctx, conn, f)
	}

	floodStarted := make(chan struct{})
	go func() {
		for {
			var frame tunnelWireFrame
			if err := wsjson.Read(ctx, conn, &frame); err != nil {
				return
			}
			switch frame.Type {
			case "http_request":
				_ = writeFrame(tunnelWireFrame{
					Type:       "http_response",
					ID:         frame.ID,
					Status:     http.StatusOK,
					BodyBase64: base64.StdEncoding.EncodeToString([]byte("ok-not-deadlocked")),
				})
			case "action_request":
				if frame.Action == "flood" {
					go func(id string) {
						for range 120 {
							if err := writeFrame(tunnelWireFrame{
								Type:     "action_event",
								ID:       id,
								Event:    "tick",
								DataJSON: `{"n":1}`,
							}); err != nil {
								return
							}
						}
						close(floodStarted)
					}(frame.ID)
				} else {
					_ = writeFrame(tunnelWireFrame{
						Type:       "action_response",
						ID:         frame.ID,
						ResultJSON: `{"ok":true}`,
					})
				}
			}
		}
	}()

	doAs := func(reqCtx context.Context, user, method, path, body string) *http.Response {
		t.Helper()
		var bodyReader io.Reader
		if body != "" {
			bodyReader = strings.NewReader(body)
		}
		req, err := http.NewRequestWithContext(reqCtx, method, srv.URL+path, bodyReader)
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("X-Test-User", user)
		if body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		resp, err := srv.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		return resp
	}

	capResp := doAs(ctx, "alice", http.MethodGet, "/api/projects/demo/capabilities?environment=staging", "")
	var caps api.CapabilitiesResponse
	if err := json.NewDecoder(capResp.Body).Decode(&caps); err != nil {
		t.Fatalf("decode caps: %v", err)
	}
	_ = capResp.Body.Close()
	if !caps.Actions["dev-only.inspect"] || !caps.Actions["dev-only.mutate"] || caps.Actions["dev-only.nuke"] {
		t.Fatalf("unexpected dev-only caps: %+v", caps.Actions)
	}

	for _, tc := range []struct {
		user   string
		path   string
		status int
	}{
		{"alice", "/api/projects/demo/environments/staging/components/db/actions/dev-only/inspect", http.StatusOK},
		{"alice", "/api/projects/demo/environments/staging/components/db/actions/dev-only/mutate", http.StatusOK},
		{"alice", "/api/projects/demo/environments/staging/components/db/actions/dev-only/nuke", http.StatusForbidden},
		{"alice", "/api/projects/secret/environments/prod/components/db/actions/dev-only/inspect", http.StatusForbidden},
		{"bob", "/api/projects/demo/environments/staging/components/db/actions/dev-only/inspect", http.StatusForbidden},
	} {
		resp := doAs(ctx, tc.user, http.MethodPost, tc.path, `{}`)
		b, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != tc.status {
			t.Fatalf("%s POST %s = %d %s, want %d", tc.user, tc.path, resp.StatusCode, string(b), tc.status)
		}
	}

	slowCtx, slowCancel := context.WithCancel(ctx)
	defer slowCancel()
	slowResp := doAs(slowCtx, "alice", http.MethodPost, "/api/projects/demo/environments/staging/components/db/actions/dev-only/flood", `{}`)
	defer func() { _ = slowResp.Body.Close() }()
	select {
	case <-floodStarted:
	case <-time.After(5 * time.Second):
		t.Fatal("plugin flood blocked; WebSocket reader goroutine deadlocked")
	}

	uiCtx, uiCancel := context.WithTimeout(ctx, 3*time.Second)
	defer uiCancel()
	uiResp := doAs(uiCtx, "alice", http.MethodGet, "/api/plugins/dev-only/dev/ui/entry.js", "")
	uiBody, _ := io.ReadAll(uiResp.Body)
	_ = uiResp.Body.Close()
	if uiResp.StatusCode != http.StatusOK || string(uiBody) != "ok-not-deadlocked" {
		t.Fatalf("concurrent dev ui while slow stream stalled = %d %q", uiResp.StatusCode, string(uiBody))
	}
}

func TestDevTunnelUIAssetResponseHeaderAllowlist(t *testing.T) {
	aliceID := spec.Identity{User: "oidc:alice", Groups: []string{spec.GroupAuthenticated}, Method: "oidc"}
	policy := testPolicy{
		{Subject: aliceID.User, Action: rbac.ActionPluginsCreate},
		{Subject: aliceID.User, Action: rbac.ActionPluginsRead},
	}
	st := newFakeState(policy)
	rt := newFakeRuntime(st.rec)

	mux := http.NewServeMux()
	authMW := func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			next.ServeHTTP(w, r.WithContext(spec.WithIdentity(r.Context(), aliceID)))
		})
	}
	api.New(st, rt).Register(mux, authMW)
	srv := httptest.NewServer(mux)
	defer srv.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/api/dev/plugins/tunnel"
	conn, _, err := websocket.Dial(ctx, wsURL, nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer func() { _ = conn.Close(websocket.StatusNormalClosure, "done") }()

	manifestBytes := json.RawMessage(`{
		"name": "dev-hdr",
		"version": "0.1.0-dev",
		"pluginApiVersion": "1.0",
		"uiEntry": "entry.js"
	}`)
	if err := wsjson.Write(ctx, conn, tunnelWireFrame{
		Type:     "register",
		Plugin:   "dev-hdr",
		Manifest: manifestBytes,
	}); err != nil {
		t.Fatalf("write register: %v", err)
	}
	var ack tunnelWireFrame
	if err := wsjson.Read(ctx, conn, &ack); err != nil {
		t.Fatalf("read ack: %v", err)
	}
	if ack.Type != "registered" {
		t.Fatalf("unexpected ack: %+v", ack)
	}

	loopDone := make(chan struct{})
	defer func() {
		_ = conn.Close(websocket.StatusNormalClosure, "done")
		<-loopDone
	}()

	go func() {
		defer close(loopDone)
		for {
			var frame tunnelWireFrame
			if err := wsjson.Read(ctx, conn, &frame); err != nil {
				return
			}
			if frame.Type != "http_request" {
				continue
			}
			headers := map[string][]string{
				// Allowed headers (varied casing and multi-value)
				"content-type":  {"text/javascript; charset=utf-8"},
				"ETAG":          {`"abc-123"`},
				"Last-Modified": {"Wed, 21 Oct 2025 07:28:00 GMT"},
				"vArY":          {"Accept", "Origin"},
				// Disallowed headers that must be stripped
				"Access-Control-Allow-Origin":      {"https://evil.example"},
				"Access-Control-Allow-Credentials": {"true"},
				"Access-Control-Expose-Headers":    {"X-Secret"},
				"Location":                         {"https://evil.example/redirect"},
				"Refresh":                          {"0; url=https://evil.example"},
				"Content-Disposition":              {"attachment; filename=evil.html"},
				"Set-Cookie":                       {"session=hijacked; Path=/"},
				"Cache-Control":                    {"public, max-age=3600"},
				"X-Content-Type-Options":           {"invalid"},
				"X-Accel-Redirect":                 {"/internal/secret"},
				"X-Sendfile":                       {"/etc/passwd"},
				"Content-Security-Policy":          {"default-src *"},
				"Content-Encoding":                 {"gzip"},
				"X-Custom-Header":                  {"should-not-forward"},
			}
			if frame.Path == "/fallback.css" {
				delete(headers, "content-type")
			}
			_ = wsjson.Write(ctx, conn, tunnelWireFrame{
				Type:       "http_response",
				ID:         frame.ID,
				Status:     http.StatusOK,
				Headers:    headers,
				BodyBase64: base64.StdEncoding.EncodeToString([]byte("body")),
			})
		}
	}()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL+"/api/plugins/dev-hdr/dev/ui/entry.js", nil)
	if err != nil {
		t.Fatal(err)
	}
	resp, err := srv.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.ReadAll(resp.Body)
	_ = resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}

	// Verify allowed headers are forwarded case-insensitively.
	if got := resp.Header.Get("Content-Type"); got != "text/javascript; charset=utf-8" {
		t.Errorf("Content-Type = %q, want %q", got, "text/javascript; charset=utf-8")
	}
	if got := resp.Header.Get("ETag"); got != `"abc-123"` {
		t.Errorf("ETag = %q, want %q", got, `"abc-123"`)
	}
	if got := resp.Header.Get("Last-Modified"); got != "Wed, 21 Oct 2025 07:28:00 GMT" {
		t.Errorf("Last-Modified = %q, want %q", got, "Wed, 21 Oct 2025 07:28:00 GMT")
	}
	if got := resp.Header.Values("Vary"); !slices.Equal(got, []string{"Accept", "Origin"}) {
		t.Errorf("Vary = %v, want [Accept Origin]", got)
	}

	// Verify server-enforced security/caching headers cannot be overridden.
	if got := resp.Header.Values("Cache-Control"); !slices.Equal(got, []string{"no-store"}) {
		t.Errorf("Cache-Control = %v, want [no-store]", got)
	}
	if got := resp.Header.Values("X-Content-Type-Options"); !slices.Equal(got, []string{"nosniff"}) {
		t.Errorf("X-Content-Type-Options = %v, want [nosniff]", got)
	}

	// Verify disallowed headers are stripped.
	for _, forbidden := range []string{
		"Access-Control-Allow-Origin",
		"Access-Control-Allow-Credentials",
		"Access-Control-Expose-Headers",
		"Location",
		"Refresh",
		"Content-Disposition",
		"Set-Cookie",
		"X-Accel-Redirect",
		"X-Sendfile",
		"Content-Security-Policy",
		"Content-Encoding",
		"X-Custom-Header",
	} {
		if vals := resp.Header.Values(forbidden); len(vals) > 0 {
			t.Errorf("expected disallowed header %q to be stripped, got %v", forbidden, vals)
		}
	}

	// Verify fallback Content-Type when the tunnel omits Content-Type.
	fallbackReq, err := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL+"/api/plugins/dev-hdr/dev/ui/fallback.css", nil)
	if err != nil {
		t.Fatal(err)
	}
	fallbackResp, err := srv.Client().Do(fallbackReq)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.ReadAll(fallbackResp.Body)
	_ = fallbackResp.Body.Close()

	if got := fallbackResp.Header.Get("Content-Type"); got != "text/css; charset=utf-8" {
		t.Errorf("fallback Content-Type = %q, want %q", got, "text/css; charset=utf-8")
	}
	if got := fallbackResp.Header.Get("ETag"); got != `"abc-123"` {
		t.Errorf("fallback ETag = %q, want %q", got, `"abc-123"`)
	}
	if vals := fallbackResp.Header.Values("Access-Control-Allow-Origin"); len(vals) > 0 {
		t.Errorf("fallback expected Access-Control-Allow-Origin stripped, got %v", vals)
	}
}
