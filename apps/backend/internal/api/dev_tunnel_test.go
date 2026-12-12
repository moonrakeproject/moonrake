package api_test

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
	corev1 "k8s.io/api/core/v1"
	apiextensionsv1 "k8s.io/apiextensions-apiserver/pkg/apis/apiextensions/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	k8sfake "k8s.io/client-go/kubernetes/fake"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"

	moonrakev1alpha1 "github.com/moonrakeproject/moonrake/apps/operator/api/v1alpha1"

	"github.com/moonrakeproject/moonrake/apps/backend/internal/api"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/authz"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/authz/authztest"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/kube"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/oci"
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

	aliceID := authz.Identity{User: "oidc:alice", Groups: []string{authz.GroupAuthenticated}, Method: "oidc"}
	bobID := authz.Identity{User: "oidc:bob", Groups: []string{authz.GroupAuthenticated}, Method: "oidc"}

	proj := &moonrakev1alpha1.Project{
		ObjectMeta: metav1.ObjectMeta{Name: "demo"},
		Spec: moonrakev1alpha1.ProjectSpec{
			Variables: []moonrakev1alpha1.EnvVar{{Name: "PROJ_VAR", Value: strPtr("from-project")}},
		},
	}
	envObj := &moonrakev1alpha1.Environment{
		ObjectMeta: metav1.ObjectMeta{Name: "staging", Namespace: "demo"},
		Spec: moonrakev1alpha1.EnvironmentSpec{
			Variables: []moonrakev1alpha1.EnvVar{{Name: "ENV_VAR", Value: strPtr("staging")}},
		},
	}
	comp := &moonrakev1alpha1.Component{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "db",
			Namespace: "demo",
			Labels:    map[string]string{moonrakev1alpha1.LabelPlugin: "dev-pg"},
		},
		Spec: moonrakev1alpha1.ComponentSpec{
			Plugin:        "dev-pg",
			ComponentType: "postgres",
			Settings:      &apiextensionsv1.JSON{Raw: []byte(`{"version":"16","storageGb":20}`)},
		},
	}
	inst := &moonrakev1alpha1.Instance{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "db",
			Namespace: "demo-staging",
			Labels:    map[string]string{moonrakev1alpha1.LabelPlugin: "dev-pg"},
		},
		Spec: moonrakev1alpha1.InstanceSpec{
			Component: "db",
			Settings:  &apiextensionsv1.JSON{Raw: []byte(`{"storageGb":40}`)},
		},
		Status: moonrakev1alpha1.InstanceStatus{
			Phase: moonrakev1alpha1.PhaseRunning,
			ComponentOutputs: map[string]moonrakev1alpha1.OutputValue{
				"host": {Value: "db.demo-staging.svc"},
			},
		},
	}
	outputsSecret := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "db" + moonrakev1alpha1.OutputsSecretSuffix,
			Namespace: "demo-staging",
			Labels:    map[string]string{moonrakev1alpha1.LabelManagedBy: moonrakev1alpha1.ManagedByValue},
		},
		Data: map[string][]byte{"DATABASE_URL": []byte("postgres://secret@db.demo-staging.svc/app")},
	}
	clusterPlugin := &moonrakev1alpha1.Plugin{
		ObjectMeta: metav1.ObjectMeta{Name: "installed-redis"},
		Spec: moonrakev1alpha1.PluginSpec{
			Ref:     "ghcr.io/moonrakeproject/plugin-redis:1.0.0",
			Scope:   moonrakev1alpha1.PluginScope{Type: moonrakev1alpha1.PluginScopeCluster},
			Enabled: boolPtr(true),
		},
		Status: moonrakev1alpha1.PluginStatus{
			Phase:   moonrakev1alpha1.PluginPhaseReady,
			Version: "1.0.0",
		},
	}

	cl := fake.NewClientBuilder().WithScheme(kube.NewScheme()).
		WithObjects(proj, envObj, comp, inst, outputsSecret, clusterPlugin).
		Build()
	cs := k8sfake.NewClientset()
	policy := authztest.Policy{
		// Alice can list/get/create plugins and execute query + tail, but NOT forbidden-action.
		{Subject: aliceID.User, Verb: "list", Group: "moonrake.io", Resource: "plugins", Namespace: authztest.Any},
		{Subject: aliceID.User, Verb: "get", Group: "moonrake.io", Resource: "plugins", Namespace: authztest.Any},
		{Subject: aliceID.User, Verb: "create", Group: "moonrake.io", Resource: "plugins", Namespace: authztest.Any},
		{Subject: aliceID.User, Verb: "execute", Group: "moonrake.io", Resource: "instances", Subresource: "plugin.dev-pg.query", Namespace: "demo-staging"},
		{Subject: aliceID.User, Verb: "execute", Group: "moonrake.io", Resource: "instances", Subresource: "plugin.dev-pg.tail", Namespace: "demo-staging"},
		// Bob can list/get plugins too, so he can check /api/plugins and /dev/ui.
		{Subject: bobID.User, Verb: "list", Group: "moonrake.io", Resource: "plugins", Namespace: authztest.Any},
		{Subject: bobID.User, Verb: "get", Group: "moonrake.io", Resource: "plugins", Namespace: authztest.Any},
	}
	authztest.Install(cs, policy)

	users := kube.UserClientFunc(func(_ context.Context, _ authz.Identity) (*kube.UserClient, error) {
		return &kube.UserClient{Client: cl, Clientset: cs}, nil
	})
	mux := http.NewServeMux()
	authMW := func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			id := aliceID
			if r.Header.Get("X-Test-User") == "bob" {
				id = bobID
			}
			next.ServeHTTP(w, r.WithContext(authz.WithIdentity(r.Context(), id)))
		})
	}
	api.New(cl, users, authz.NewSAR(cs, 0), "moonrake").Register(mux, authMW)

	srv := httptest.NewServer(mux)
	defer srv.Close()

	// Dial the dev tunnel WebSocket as Alice.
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
			{ID: "query", ComponentTypes: []string{"postgres"}, Role: moonrakev1alpha1.PluginActionRoleViewer},
			{ID: "tail", ComponentTypes: []string{"postgres"}, Role: moonrakev1alpha1.PluginActionRoleViewer, Streaming: true},
			{ID: "drop", ComponentTypes: []string{"postgres"}, Role: moonrakev1alpha1.PluginActionRoleAdmin, Mutating: true},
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

	// Start fake local plugin dev server loop handling http_request & action_request frames.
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

	// Path traversal attempts against dev UI proxy are rejected with 400.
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

	// 4. Alice invokes unary action through tunnel and receives real cluster ActionContext.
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

	// 5. RBAC is still enforced before forwarding to the dev tunnel (Alice lacks execute on "drop").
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

	// Verify audit entries were logged for unary (200), denied (403), and streaming (200).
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
	aliceID := authz.Identity{User: "oidc:alice", Groups: []string{authz.GroupAuthenticated}, Method: "oidc"}
	cl := fake.NewClientBuilder().WithScheme(kube.NewScheme()).Build()
	cs := k8sfake.NewClientset()
	policy := authztest.Policy{
		{Subject: aliceID.User, Verb: "list", Group: "moonrake.io", Resource: "plugins", Namespace: authztest.Any},
		{Subject: aliceID.User, Verb: "get", Group: "moonrake.io", Resource: "plugins", Namespace: authztest.Any},
		{Subject: aliceID.User, Verb: "create", Group: "moonrake.io", Resource: "plugins", Namespace: authztest.Any},
	}
	authztest.Install(cs, policy)
	users := kube.UserClientFunc(func(_ context.Context, _ authz.Identity) (*kube.UserClient, error) {
		return &kube.UserClient{Client: cl, Clientset: cs}, nil
	})
	mux := http.NewServeMux()
	authMW := func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			next.ServeHTTP(w, r.WithContext(authz.WithIdentity(r.Context(), aliceID)))
		})
	}
	api.New(cl, users, authz.NewSAR(cs, 0), "moonrake").Register(mux, authMW)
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
	aliceID := authz.Identity{User: "oidc:alice", Groups: []string{authz.GroupAuthenticated}, Method: "oidc"}
	bobID := authz.Identity{User: "oidc:bob", Groups: []string{authz.GroupAuthenticated}, Method: "oidc"}

	proj := project("demo")
	envObj := environment("demo", "staging")
	otherProj := project("secret")
	otherEnv := environment("secret", "prod")
	comp := pluginComponent("demo", "db", "dev-only", "postgres")
	inst := instance("demo", "staging", "db", moonrakev1alpha1.InstanceStatus{})
	otherComp := pluginComponent("secret", "db", "dev-only", "postgres")
	otherInst := instance("secret", "prod", "db", moonrakev1alpha1.InstanceStatus{})

	cl := fake.NewClientBuilder().WithScheme(kube.NewScheme()).
		WithObjects(proj, envObj, otherProj, otherEnv, comp, inst, otherComp, otherInst).
		Build()
	cs := k8sfake.NewClientset()
	// Alice has NO execute instances/plugin.dev-only.* SAR rules (no Plugin CR/ClusterRole exists yet),
	// only create plugins + environment viewer/editor access in demo-staging.
	policy := authztest.Policy{
		{Subject: aliceID.User, Verb: "create", Group: "moonrake.io", Resource: "plugins", Namespace: authztest.Any},
		{Subject: aliceID.User, Verb: "get", Group: "moonrake.io", Resource: "plugins", Namespace: authztest.Any},
		{Subject: aliceID.User, Verb: "list", Group: "moonrake.io", Resource: "components", Namespace: "demo"},
		{Subject: aliceID.User, Verb: "list", Group: "moonrake.io", Resource: "instances", Namespace: "demo-staging"},
		{Subject: aliceID.User, Verb: "update", Group: "moonrake.io", Resource: "instances", Namespace: "demo-staging"},
		// Bob also has editor access in demo-staging, but does NOT own Alice's dev tunnel.
		{Subject: bobID.User, Verb: "list", Group: "moonrake.io", Resource: "instances", Namespace: "demo-staging"},
		{Subject: bobID.User, Verb: "update", Group: "moonrake.io", Resource: "instances", Namespace: "demo-staging"},
	}
	authztest.Install(cs, policy)

	users := kube.UserClientFunc(func(_ context.Context, _ authz.Identity) (*kube.UserClient, error) {
		return &kube.UserClient{Client: cl, Clientset: cs}, nil
	})
	mux := http.NewServeMux()
	authMW := func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			id := aliceID
			if r.Header.Get("X-Test-User") == "bob" {
				id = bobID
			}
			next.ServeHTTP(w, r.WithContext(authz.WithIdentity(r.Context(), id)))
		})
	}
	api.New(cl, users, authz.NewSAR(cs, 0), "moonrake").Register(mux, authMW)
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
			{ID: "inspect", ComponentTypes: []string{"postgres"}, Role: moonrakev1alpha1.PluginActionRoleViewer},
			{ID: "mutate", ComponentTypes: []string{"postgres"}, Role: moonrakev1alpha1.PluginActionRoleEditor, Mutating: true},
			{ID: "nuke", ComponentTypes: []string{"postgres"}, Role: moonrakev1alpha1.PluginActionRoleAdmin, Mutating: true},
			{ID: "flood", ComponentTypes: []string{"postgres"}, Role: moonrakev1alpha1.PluginActionRoleViewer, Streaming: true},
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

	// 1. Capabilities endpoint matches dev-only owner role checks.
	capResp := doAs(ctx, "alice", http.MethodGet, "/api/projects/demo/capabilities?environment=staging", "")
	var caps api.CapabilitiesResponse
	if err := json.NewDecoder(capResp.Body).Decode(&caps); err != nil {
		t.Fatalf("decode caps: %v", err)
	}
	_ = capResp.Body.Close()
	if !caps.Actions["dev-only.inspect"] || !caps.Actions["dev-only.mutate"] || caps.Actions["dev-only.nuke"] {
		t.Fatalf("unexpected dev-only caps: %+v", caps.Actions)
	}

	// 2. Owner Alice can invoke viewer & editor actions without a generated ClusterRole,
	//    but is denied admin action and environments she cannot access.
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

	// 3. Slow SSE consumer must NOT deadlock the WebSocket reader goroutine for other requests.
	slowCtx, slowCancel := context.WithCancel(ctx)
	defer slowCancel()
	slowResp := doAs(slowCtx, "alice", http.MethodPost, "/api/projects/demo/environments/staging/components/db/actions/dev-only/flood", `{}`)
	defer func() { _ = slowResp.Body.Close() }()
	// Intentionally DO NOT read slowResp.Body while the plugin floods 120 events (>64 channel cap).
	select {
	case <-floodStarted:
	case <-time.After(5 * time.Second):
		t.Fatal("plugin flood blocked; WebSocket reader goroutine deadlocked")
	}

	// A concurrent UI asset request on the same tunnel must succeed promptly.
	uiCtx, uiCancel := context.WithTimeout(ctx, 3*time.Second)
	defer uiCancel()
	uiResp := doAs(uiCtx, "alice", http.MethodGet, "/api/plugins/dev-only/dev/ui/entry.js", "")
	uiBody, _ := io.ReadAll(uiResp.Body)
	_ = uiResp.Body.Close()
	if uiResp.StatusCode != http.StatusOK || string(uiBody) != "ok-not-deadlocked" {
		t.Fatalf("concurrent dev ui while slow stream stalled = %d %q", uiResp.StatusCode, string(uiBody))
	}
}
