package api_test

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"connectrpc.com/connect"
	corev1 "k8s.io/api/core/v1"
	apiextensionsv1 "k8s.io/apiextensions-apiserver/pkg/apis/apiextensions/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"sigs.k8s.io/controller-runtime/pkg/client"

	moonrakev1alpha1 "github.com/moonrakeproject/moonrake/apps/operator/api/v1alpha1"

	"github.com/moonrakeproject/moonrake/apps/backend/internal/api"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/authz/authztest"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/pluginrpc"
	"github.com/moonrakeproject/moonrake/apps/backend/pkg/pluginv1"
	"github.com/moonrakeproject/moonrake/apps/backend/pkg/pluginv1/pluginv1connect"
)

// auditCaptureHandler captures slog records emitted during tests.
type auditCaptureHandler struct {
	mu      sync.Mutex
	records []map[string]any
}

func (h *auditCaptureHandler) Enabled(context.Context, slog.Level) bool { return true }

func (h *auditCaptureHandler) Handle(_ context.Context, r slog.Record) error {
	entry := map[string]any{"msg": r.Message}
	r.Attrs(func(a slog.Attr) bool {
		entry[a.Key] = a.Value.Any()
		return true
	})
	h.mu.Lock()
	h.records = append(h.records, entry)
	h.mu.Unlock()
	return nil
}

func (h *auditCaptureHandler) WithAttrs([]slog.Attr) slog.Handler { return h }
func (h *auditCaptureHandler) WithGroup(string) slog.Handler      { return h }

func (h *auditCaptureHandler) pluginActionAudits() []map[string]any {
	h.mu.Lock()
	defer h.mu.Unlock()
	var out []map[string]any
	for _, r := range h.records {
		if r["msg"] == "audit" && r["type"] == "plugin_action" {
			out = append(out, r)
		}
	}
	return out
}

func installAuditCapture(t *testing.T) *auditCaptureHandler {
	t.Helper()
	prev := slog.Default()
	capture := &auditCaptureHandler{}
	slog.SetDefault(slog.New(capture))
	t.Cleanup(func() { slog.SetDefault(prev) })
	return capture
}

type testPluginBackend struct {
	pluginv1connect.UnimplementedPluginServiceHandler
	mu         sync.Mutex
	calls      int32
	lastToken  string
	lastReq    *pluginv1.InvokeActionRequest
	invokeResp func(context.Context, *connect.Request[pluginv1.InvokeActionRequest]) (*connect.Response[pluginv1.InvokeActionResponse], error)
	streamResp func(context.Context, *connect.Request[pluginv1.InvokeActionRequest], *connect.ServerStream[pluginv1.StreamActionResponse]) error
}

func (b *testPluginBackend) Health(
	_ context.Context,
	_ *connect.Request[pluginv1.HealthRequest],
) (*connect.Response[pluginv1.HealthResponse], error) {
	return connect.NewResponse(&pluginv1.HealthResponse{Status: "ok"}), nil
}

func (b *testPluginBackend) InvokeAction(
	ctx context.Context,
	req *connect.Request[pluginv1.InvokeActionRequest],
) (*connect.Response[pluginv1.InvokeActionResponse], error) {
	atomic.AddInt32(&b.calls, 1)
	b.mu.Lock()
	b.lastToken = req.Header().Get(pluginrpc.TokenHeader)
	b.lastReq = req.Msg
	fn := b.invokeResp
	b.mu.Unlock()
	if fn != nil {
		return fn(ctx, req)
	}
	return connect.NewResponse(&pluginv1.InvokeActionResponse{
		ResultJson: `{"rows":[{"id":1,"name":"moonrake"}]}`,
	}), nil
}

func (b *testPluginBackend) StreamAction(
	ctx context.Context,
	req *connect.Request[pluginv1.InvokeActionRequest],
	stream *connect.ServerStream[pluginv1.StreamActionResponse],
) error {
	atomic.AddInt32(&b.calls, 1)
	b.mu.Lock()
	b.lastToken = req.Header().Get(pluginrpc.TokenHeader)
	b.lastReq = req.Msg
	fn := b.streamResp
	b.mu.Unlock()
	if fn != nil {
		return fn(ctx, req, stream)
	}
	events := []*pluginv1.StreamActionResponse{
		{Event: "started", DataJson: `{"backupId":"bkp-1"}`},
		{Event: "chunk", BinaryChunk: []byte("pg-dump-binary-data")},
		{Event: "completed", DataJson: `{"bytes":19}`},
	}
	for _, ev := range events {
		if err := stream.Send(ev); err != nil {
			return err
		}
	}
	return nil
}

func startActionPluginServer(t *testing.T, backend pluginv1connect.PluginServiceHandler) *httptest.Server {
	t.Helper()
	mux := http.NewServeMux()
	path, h := pluginv1connect.NewPluginServiceHandler(backend)
	mux.Handle(path, h)
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv
}

func strPtr(s string) *string { return &s }
func boolPtr(b bool) *bool    { return &b }

func pluginComponent(project, name, pluginName, componentType string) *moonrakev1alpha1.Component {
	return &moonrakev1alpha1.Component{
		ObjectMeta: metav1.ObjectMeta{
			Name:      name,
			Namespace: project,
			Labels:    map[string]string{moonrakev1alpha1.LabelPlugin: pluginName},
		},
		Spec: moonrakev1alpha1.ComponentSpec{
			Plugin:        pluginName,
			ComponentType: componentType,
		},
	}
}

func readyPostgresPlugin(endpoint string) *moonrakev1alpha1.Plugin {
	return &moonrakev1alpha1.Plugin{
		ObjectMeta: metav1.ObjectMeta{Name: "postgres"},
		Spec: moonrakev1alpha1.PluginSpec{
			Ref:     "ghcr.io/moonrakeproject/plugin-postgres:1.0.0",
			Scope:   moonrakev1alpha1.PluginScope{Type: moonrakev1alpha1.PluginScopeCluster},
			Enabled: boolPtr(true),
		},
		Status: moonrakev1alpha1.PluginStatus{
			Phase:           moonrakev1alpha1.PluginPhaseReady,
			Version:         "1.0.0",
			BackendEndpoint: endpoint,
			ComponentTypes:  []moonrakev1alpha1.PluginComponentTypeSummary{{ID: "postgres"}},
			Actions: []moonrakev1alpha1.PluginActionSummary{
				{ID: "query", ComponentTypes: []string{"postgres"}, Role: moonrakev1alpha1.PluginActionRoleViewer},
				{ID: "truncate", ComponentTypes: []string{"postgres"}, Role: moonrakev1alpha1.PluginActionRoleEditor, Mutating: true},
				{ID: "dump", ComponentTypes: []string{"postgres"}, Role: moonrakev1alpha1.PluginActionRoleViewer, Streaming: true},
			},
		},
	}
}

func TestPluginActionUnaryRoundTripContextAndAudit(t *testing.T) {
	audits := installAuditCapture(t)
	backend := &testPluginBackend{}
	srv := startActionPluginServer(t, backend)

	proj := &moonrakev1alpha1.Project{
		ObjectMeta: metav1.ObjectMeta{Name: "demo"},
		Spec: moonrakev1alpha1.ProjectSpec{
			Variables: []moonrakev1alpha1.EnvVar{
				{Name: "SHARED", Value: strPtr("from-project")},
				{Name: "OVERRIDE_ME", Value: strPtr("project-val")},
			},
		},
	}
	envObj := &moonrakev1alpha1.Environment{
		ObjectMeta: metav1.ObjectMeta{Name: "staging", Namespace: "demo"},
		Spec: moonrakev1alpha1.EnvironmentSpec{
			Variables: []moonrakev1alpha1.EnvVar{
				{Name: "OVERRIDE_ME", Value: strPtr("env-val")},
				{Name: "ENV_ONLY", Value: strPtr("staging")},
			},
		},
	}
	comp := &moonrakev1alpha1.Component{
		ObjectMeta: metav1.ObjectMeta{Name: "db", Namespace: "demo"},
		Spec: moonrakev1alpha1.ComponentSpec{
			Plugin:        "postgres",
			ComponentType: "postgres",
			Settings:      &apiextensionsv1.JSON{Raw: []byte(`{"version":"16","storage":{"sizeGb":20,"class":"gp3"}}`)},
			Env: []moonrakev1alpha1.EnvVar{
				{Name: "OVERRIDE_ME", Value: strPtr("component-val")},
				{Name: "API_HOST", ValueFrom: &moonrakev1alpha1.EnvVarSource{
					ComponentRef: &moonrakev1alpha1.ComponentRef{Name: "api", Output: moonrakev1alpha1.OutputHost},
				}},
			},
		},
	}
	inst := &moonrakev1alpha1.Instance{
		ObjectMeta: metav1.ObjectMeta{Name: "db", Namespace: "demo-staging"},
		Spec: moonrakev1alpha1.InstanceSpec{
			Component: "db",
			Settings:  &apiextensionsv1.JSON{Raw: []byte(`{"storage":{"sizeGb":50}}`)},
			Env: []moonrakev1alpha1.EnvVar{
				{Name: "INSTANCE_FLAG", Value: strPtr("enabled")},
				{Name: "PGPASSWORD", Value: strPtr("user-env-must-not-be-overwritten")},
			},
		},
		Status: moonrakev1alpha1.InstanceStatus{
			Outputs: &moonrakev1alpha1.Outputs{
				Host:        "db.demo-staging.svc",
				Port:        5432,
				InternalURL: "http://db.demo-staging.svc:5432",
			},
			ComponentOutputs: map[string]moonrakev1alpha1.OutputValue{
				"database": {Value: "appdb"},
				"password": {Sensitive: true},
			},
		},
	}
	apiInst := &moonrakev1alpha1.Instance{
		ObjectMeta: metav1.ObjectMeta{Name: "api", Namespace: "demo-staging"},
		Spec:       moonrakev1alpha1.InstanceSpec{Component: "api"},
		Status: moonrakev1alpha1.InstanceStatus{
			Outputs: &moonrakev1alpha1.Outputs{Host: "api.demo-staging.svc"},
		},
	}
	// Operator-managed <instance>-outputs Secret (readable even for viewer without secrets RBAC!).
	outputsSecret := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "db" + moonrakev1alpha1.OutputsSecretSuffix,
			Namespace: "demo-staging",
			Labels:    map[string]string{moonrakev1alpha1.LabelManagedBy: moonrakev1alpha1.ManagedByValue},
		},
		Data: map[string][]byte{
			"PGPASSWORD":   []byte("super-secret-pg-pass"),
			"DATABASE_URL": []byte("postgres://app:super-secret-pg-pass@db.demo-staging.svc:5432/appdb"),
		},
	}
	tokenSecret := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{
			Name:      pluginrpc.TokenSecretName,
			Namespace: moonrakev1alpha1.PluginNamespace("postgres"),
		},
		Data: map[string][]byte{
			pluginrpc.TokenSecretKey: []byte("plugin-shared-token-123"),
		},
	}

	// Viewer has ONLY execute on instances/plugin.postgres.query (NO secrets RBAC!).
	viewerPolicy := authztest.Policy{
		{
			Subject:     "oidc:alice",
			Verb:        "execute",
			Group:       "moonrake.io",
			Resource:    "instances",
			Subresource: "plugin.postgres.query",
			Namespace:   "demo-staging",
		},
	}

	objs := []client.Object{proj, envObj, comp, inst, apiInst, outputsSecret, tokenSecret, readyPostgresPlugin(srv.URL)}
	var proxy *pluginrpc.Proxy
	ts := newTestServerWithOpts(t, alice, viewerPolicy, []api.Option{
		// Wire real pluginrpc.Proxy after client is created by using TokenFunc against tokenSecret below.
	}, objs...)
	_ = ts
	// Re-create with real KubeTokenProvider backed by the same fake k8s client.
	proxy = pluginrpc.NewProxy(&pluginrpc.KubeTokenProvider{Reader: ts.cl})
	s := newTestServerWithOpts(t, alice, viewerPolicy, []api.Option{
		api.WithActionProxy(proxy),
	}, objs...)

	rec := s.do(t, http.MethodPost, "/api/projects/demo/environments/staging/components/db/actions/postgres/query", map[string]any{
		"sql": "SELECT 1",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("POST action = %d %s, want 200", rec.Code, rec.Body.String())
	}

	// Verify response framing.
	var body struct {
		Result struct {
			Rows []map[string]any `json:"rows"`
		} `json:"result"`
	}
	if err := json.NewDecoder(rec.Body).Decode(&body); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if len(body.Result.Rows) != 1 || body.Result.Rows[0]["name"] != "moonrake" {
		t.Fatalf("unexpected result: %+v", body)
	}

	// Verify X-Moonrake-Plugin-Token and ActionContext received by plugin backend.
	backend.mu.Lock()
	gotToken := backend.lastToken
	gotReq := backend.lastReq
	backend.mu.Unlock()

	if gotToken != "plugin-shared-token-123" {
		t.Fatalf("plugin token = %q, want %q", gotToken, "plugin-shared-token-123")
	}
	if gotReq == nil || gotReq.GetAction() != "query" {
		t.Fatalf("req = %+v", gotReq)
	}
	actx := gotReq.GetContext()
	if actx.GetProject() != "demo" || actx.GetEnvironment() != "staging" || actx.GetNamespace() != "demo-staging" ||
		actx.GetComponent() != "db" || actx.GetComponentType() != "postgres" {
		t.Fatalf("unexpected action context coordinates: %+v", actx)
	}
	if actx.GetActor().GetUser() != "oidc:alice" || !slices.Equal(actx.GetActor().GetGroups(), alice.Groups) {
		t.Fatalf("unexpected actor: %+v", actx.GetActor())
	}
	// Deep-merged settings: version="16", storage.sizeGb=50 (overridden), storage.class="gp3" (preserved).
	settings := actx.GetSettings().AsMap()
	storage, _ := settings["storage"].(map[string]any)
	if settings["version"] != "16" || storage["sizeGb"] != float64(50) || storage["class"] != "gp3" {
		t.Fatalf("unexpected merged settings: %+v", settings)
	}
	// Variables contain strictly environment variables (never overwritten by Outputs).
	vars := actx.GetVariables()
	if vars["SHARED"] != "from-project" || vars["ENV_ONLY"] != "staging" ||
		vars["OVERRIDE_ME"] != "component-val" || vars["INSTANCE_FLAG"] != "enabled" ||
		vars["API_HOST"] != "api.demo-staging.svc" ||
		vars["PGPASSWORD"] != "user-env-must-not-be-overwritten" {
		t.Fatalf("unexpected variables: %+v", vars)
	}
	if _, leaked := vars["DATABASE_URL"]; leaked {
		t.Fatalf("outputs must not leak into variables: %+v", vars)
	}
	// Outputs include status.outputs, non-sensitive componentOutputs, and <instance>-outputs Secret.
	outs := actx.GetOutputs()
	if outs["host"] != "db.demo-staging.svc" || outs["port"] != "5432" ||
		outs["internalUrl"] != "http://db.demo-staging.svc:5432" ||
		outs["database"] != "appdb" ||
		outs["PGPASSWORD"] != "super-secret-pg-pass" ||
		outs["DATABASE_URL"] != "postgres://app:super-secret-pg-pass@db.demo-staging.svc:5432/appdb" {
		t.Fatalf("unexpected outputs: %+v", outs)
	}

	// Verify structured audit log entry.
	entries := audits.pluginActionAudits()
	if len(entries) != 1 {
		t.Fatalf("audit entries = %d, want 1 (%+v)", len(entries), entries)
	}
	a := entries[0]
	if a["actor"] != "oidc:alice" || a["method"] != "oidc" || a["project"] != "demo" ||
		a["environment"] != "staging" || a["component"] != "db" ||
		a["plugin"] != "postgres" || a["action"] != "query" ||
		a["status"] != int64(http.StatusOK) {
		t.Fatalf("unexpected audit entry: %+v", a)
	}
	if _, ok := a["durationMs"]; !ok {
		t.Fatalf("audit entry missing durationMs: %+v", a)
	}
}

func TestKubeOutputsReaderIgnoresUnmanagedSecrets(t *testing.T) {
	unmanaged := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "db" + moonrakev1alpha1.OutputsSecretSuffix,
			Namespace: "demo-staging",
		},
		Data: map[string][]byte{"SECRET_KEY": []byte("must-not-leak")},
	}
	s := newTestServer(t, alice, nil, unmanaged)
	reader := api.KubeOutputsReader{Reader: s.cl}
	got, err := reader.ReadInstanceOutputs(context.Background(), "demo-staging", "db")
	if err != nil {
		t.Fatalf("ReadInstanceOutputs err = %v", err)
	}
	if len(got) != 0 {
		t.Fatalf("unmanaged secret leaked: %+v", got)
	}
}

func TestPluginActionStreamSSERoundTrip(t *testing.T) {
	audits := installAuditCapture(t)
	backend := &testPluginBackend{}
	srv := startActionPluginServer(t, backend)

	tokenSecret := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{
			Name:      pluginrpc.TokenSecretName,
			Namespace: moonrakev1alpha1.PluginNamespace("postgres"),
		},
		Data: map[string][]byte{pluginrpc.TokenSecretKey: []byte("stream-tok")},
	}
	objs := []client.Object{
		project("demo"), environment("demo", "staging"),
		pluginComponent("demo", "db", "postgres", "postgres"),
		instance("demo", "staging", "db", moonrakev1alpha1.InstanceStatus{}),
		tokenSecret,
		readyPostgresPlugin(srv.URL),
	}
	policy := authztest.Policy{
		{
			Subject:     "oidc:alice",
			Verb:        "execute",
			Group:       "moonrake.io",
			Resource:    "instances",
			Subresource: "plugin.postgres.dump",
			Namespace:   "demo-staging",
		},
	}
	base := newTestServer(t, alice, policy, objs...)
	proxy := pluginrpc.NewProxy(&pluginrpc.KubeTokenProvider{Reader: base.cl})
	s := newTestServerWithOpts(t, alice, policy, []api.Option{api.WithActionProxy(proxy)}, objs...)

	httpSrv := httptest.NewServer(s.mux)
	t.Cleanup(httpSrv.Close)

	req, _ := http.NewRequest(http.MethodPost, httpSrv.URL+"/api/projects/demo/environments/staging/components/db/actions/postgres/dump", strings.NewReader(`{"format":"custom"}`))
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST streaming action: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}
	if ct := resp.Header.Get("Content-Type"); !strings.HasPrefix(ct, "text/event-stream") {
		t.Fatalf("Content-Type = %q, want text/event-stream", ct)
	}
	if cc := resp.Header.Get("Cache-Control"); cc != "no-cache" {
		t.Fatalf("Cache-Control = %q, want no-cache", cc)
	}
	if xab := resp.Header.Get("X-Accel-Buffering"); xab != "no" {
		t.Fatalf("X-Accel-Buffering = %q, want no", xab)
	}

	type sseFrame struct {
		event string
		data  string
	}
	var frames []sseFrame
	var cur sseFrame
	scanner := bufio.NewScanner(resp.Body)
	for scanner.Scan() {
		line := scanner.Text()
		switch {
		case strings.HasPrefix(line, "event: "):
			cur.event = strings.TrimPrefix(line, "event: ")
		case strings.HasPrefix(line, "data: "):
			cur.data = strings.TrimPrefix(line, "data: ")
		case line == "":
			if cur.event != "" || cur.data != "" {
				frames = append(frames, cur)
				cur = sseFrame{}
			}
		}
	}
	if err := scanner.Err(); err != nil {
		t.Fatalf("scan SSE: %v", err)
	}
	if len(frames) != 3 {
		t.Fatalf("got %d SSE frames, want 3: %+v", len(frames), frames)
	}
	if frames[0].event != "started" || !strings.Contains(frames[0].data, `"backupId":"bkp-1"`) {
		t.Fatalf("frame[0] = %+v", frames[0])
	}
	if frames[1].event != "chunk" {
		t.Fatalf("frame[1] = %+v", frames[1])
	}
	var chunkPayload struct {
		BinaryBase64 string `json:"binaryBase64"`
	}
	if err := json.Unmarshal([]byte(frames[1].data), &chunkPayload); err != nil {
		t.Fatalf("decode chunk frame: %v", err)
	}
	decoded, err := base64.StdEncoding.DecodeString(chunkPayload.BinaryBase64)
	if err != nil || string(decoded) != "pg-dump-binary-data" {
		t.Fatalf("decoded binary chunk = %q (err=%v)", string(decoded), err)
	}
	if frames[2].event != "completed" || !strings.Contains(frames[2].data, `"bytes":19`) {
		t.Fatalf("frame[2] = %+v", frames[2])
	}

	entries := audits.pluginActionAudits()
	if len(entries) != 1 || entries[0]["action"] != "dump" || entries[0]["status"] != int64(http.StatusOK) {
		t.Fatalf("unexpected streaming audit entries: %+v", entries)
	}
}

func TestPluginActionRBACDenyAuditsAndDoesNotCallBackend(t *testing.T) {
	audits := installAuditCapture(t)
	backend := &testPluginBackend{}
	srv := startActionPluginServer(t, backend)

	objs := []client.Object{
		project("demo"), environment("demo", "staging"),
		component("demo", "db"),
		instance("demo", "staging", "db", moonrakev1alpha1.InstanceStatus{}),
		readyPostgresPlugin(srv.URL),
	}
	// Viewer may run postgres.query, NOT editor action postgres.truncate.
	viewerPolicy := authztest.Policy{
		{
			Subject:     "oidc:alice",
			Verb:        "execute",
			Group:       "moonrake.io",
			Resource:    "instances",
			Subresource: "plugin.postgres.query",
			Namespace:   "demo-staging",
		},
	}
	proxy := pluginrpc.NewProxy(pluginrpc.TokenFunc(func(context.Context, string) (string, error) {
		return "tok", nil
	}))
	s := newTestServerWithOpts(t, alice, viewerPolicy, []api.Option{api.WithActionProxy(proxy)}, objs...)

	rec := s.do(t, http.MethodPost, "/api/projects/demo/environments/staging/components/db/actions/postgres/truncate", map[string]any{
		"table": "users",
	})
	if rec.Code != http.StatusForbidden {
		t.Fatalf("denied action = %d %s, want 403", rec.Code, rec.Body.String())
	}
	if atomic.LoadInt32(&backend.calls) != 0 {
		t.Fatalf("plugin backend was called %d times on denied request, want 0", atomic.LoadInt32(&backend.calls))
	}

	entries := audits.pluginActionAudits()
	if len(entries) != 1 {
		t.Fatalf("audit entries = %d, want 1 (%+v)", len(entries), entries)
	}
	a := entries[0]
	if a["actor"] != "oidc:alice" || a["plugin"] != "postgres" || a["action"] != "truncate" ||
		a["status"] != int64(http.StatusForbidden) {
		t.Fatalf("unexpected denial audit entry: %+v", a)
	}
}

func TestPluginActionFaultIsolationCircuitBreakerAndErrorMapping(t *testing.T) {
	audits := installAuditCapture(t)
	now := time.Date(2026, 12, 11, 12, 0, 0, 0, time.UTC)
	var mu sync.Mutex
	clock := func() time.Time {
		mu.Lock()
		defer mu.Unlock()
		return now
	}
	advance := func(d time.Duration) {
		mu.Lock()
		defer mu.Unlock()
		now = now.Add(d)
	}

	backend := &testPluginBackend{}
	srv := startActionPluginServer(t, backend)

	objs := []client.Object{
		project("demo"), environment("demo", "staging"),
		pluginComponent("demo", "db", "postgres", "postgres"),
		instance("demo", "staging", "db", moonrakev1alpha1.InstanceStatus{}),
		readyPostgresPlugin(srv.URL),
	}
	proxy := pluginrpc.NewProxy(pluginrpc.TokenFunc(func(context.Context, string) (string, error) {
		return "tok", nil
	}), pluginrpc.Options{
		FailureThreshold: 3,
		Cooldown:         15 * time.Second,
		Now:              clock,
	})
	s := newTestServerWithOpts(t, admin, adminPolicy, []api.Option{api.WithActionProxy(proxy)}, objs...)
	actionPath := "/api/projects/demo/environments/staging/components/db/actions/postgres/query"

	// Connect application error mapping (400, 403, 404).
	for _, tc := range []struct {
		code connect.Code
		want int
	}{
		{connect.CodeInvalidArgument, http.StatusBadRequest},
		{connect.CodeNotFound, http.StatusNotFound},
		{connect.CodePermissionDenied, http.StatusForbidden},
	} {
		backend.mu.Lock()
		backend.invokeResp = func(context.Context, *connect.Request[pluginv1.InvokeActionRequest]) (*connect.Response[pluginv1.InvokeActionResponse], error) {
			return nil, connect.NewError(tc.code, errors.New("plugin error"))
		}
		backend.mu.Unlock()
		rec := s.do(t, http.MethodPost, actionPath, map[string]any{"sql": "SELECT 1"})
		if rec.Code != tc.want {
			t.Fatalf("connect %v = %d %s, want %d", tc.code, rec.Code, rec.Body.String(), tc.want)
		}
	}

	// Stop the mock plugin server -> 503 PLUGIN_UNAVAILABLE and circuit breaker opens after 3 failures.
	srv.Close()
	for i := range 3 {
		rec := s.do(t, http.MethodPost, actionPath, map[string]any{"sql": "SELECT 1"})
		if rec.Code != http.StatusServiceUnavailable {
			t.Fatalf("stopped server attempt %d = %d %s, want 503", i+1, rec.Code, rec.Body.String())
		}
		var errBody struct {
			Error struct {
				Code    string `json:"code"`
				Plugin  string `json:"plugin"`
				Message string `json:"message"`
			} `json:"error"`
		}
		if err := json.NewDecoder(rec.Body).Decode(&errBody); err != nil {
			t.Fatalf("decode 503 body: %v", err)
		}
		if errBody.Error.Code != "PLUGIN_UNAVAILABLE" || errBody.Error.Plugin != "postgres" || errBody.Error.Message == "" {
			t.Fatalf("unexpected 503 error payload: %+v", errBody)
		}
	}
	if proxy.BreakerState("postgres") != pluginrpc.StateOpen {
		t.Fatalf("breaker state = %s, want open", proxy.BreakerState("postgres"))
	}

	// Start a replacement healthy server and update Plugin.Status.BackendEndpoint to simulate recovery.
	recoveredBackend := &testPluginBackend{}
	recoveredSrv := startActionPluginServer(t, recoveredBackend)
	var pg moonrakev1alpha1.Plugin
	if err := s.cl.Get(context.Background(), client.ObjectKey{Name: "postgres"}, &pg); err != nil {
		t.Fatal(err)
	}
	pg.Status.BackendEndpoint = recoveredSrv.URL
	if err := s.cl.Status().Update(context.Background(), &pg); err != nil {
		t.Fatal(err)
	}

	// While cooldown has NOT elapsed, breaker fast-fails without touching recoveredSrv!
	rec := s.do(t, http.MethodPost, actionPath, map[string]any{"sql": "SELECT 1"})
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("open breaker request = %d, want 503", rec.Code)
	}
	if atomic.LoadInt32(&recoveredBackend.calls) != 0 {
		t.Fatalf("recovered backend called while breaker open: %d", atomic.LoadInt32(&recoveredBackend.calls))
	}

	// Advance past cooldown -> half-open probe succeeds and breaker closes cleanly!
	advance(15 * time.Second)
	rec = s.do(t, http.MethodPost, actionPath, map[string]any{"sql": "SELECT 1"})
	if rec.Code != http.StatusOK {
		t.Fatalf("post-cooldown recovery = %d %s, want 200", rec.Code, rec.Body.String())
	}
	if proxy.BreakerState("postgres") != pluginrpc.StateClosed {
		t.Fatalf("breaker state after recovery = %s, want closed", proxy.BreakerState("postgres"))
	}

	// Confirm 503 and 200 audit logs were recorded.
	var saw503, saw200 bool
	for _, a := range audits.pluginActionAudits() {
		if a["status"] == int64(http.StatusServiceUnavailable) {
			saw503 = true
		}
		if a["status"] == int64(http.StatusOK) {
			saw200 = true
		}
	}
	if !saw503 || !saw200 {
		t.Fatalf("expected both 503 and 200 audit logs, got %+v", audits.pluginActionAudits())
	}
}

func TestCapabilitiesIncludesInScopePluginActions(t *testing.T) {
	pg := readyPostgresPlugin("http://postgres.moonrake-plugin-postgres.svc:8080")
	redis := &moonrakev1alpha1.Plugin{
		ObjectMeta: metav1.ObjectMeta{Name: "redis"},
		Spec: moonrakev1alpha1.PluginSpec{
			Ref:     "ghcr.io/moonrakeproject/plugin-redis:1.0.0",
			Scope:   moonrakev1alpha1.PluginScope{Type: moonrakev1alpha1.PluginScopeProjects, Projects: []string{"demo"}},
			Enabled: boolPtr(true),
		},
		Status: moonrakev1alpha1.PluginStatus{
			Phase:   moonrakev1alpha1.PluginPhaseReady,
			Actions: []moonrakev1alpha1.PluginActionSummary{{ID: "flush"}},
		},
	}
	otherProjectPlugin := &moonrakev1alpha1.Plugin{
		ObjectMeta: metav1.ObjectMeta{Name: "billing"},
		Spec: moonrakev1alpha1.PluginSpec{
			Ref:     "ghcr.io/moonrakeproject/plugin-billing:1.0.0",
			Scope:   moonrakev1alpha1.PluginScope{Type: moonrakev1alpha1.PluginScopeProjects, Projects: []string{"other"}},
			Enabled: boolPtr(true),
		},
		Status: moonrakev1alpha1.PluginStatus{
			Phase:   moonrakev1alpha1.PluginPhaseReady,
			Actions: []moonrakev1alpha1.PluginActionSummary{{ID: "charge"}},
		},
	}
	disabledPlugin := &moonrakev1alpha1.Plugin{
		ObjectMeta: metav1.ObjectMeta{Name: "disabled-p"},
		Spec: moonrakev1alpha1.PluginSpec{
			Ref:     "ghcr.io/moonrakeproject/plugin-disabled:1.0.0",
			Scope:   moonrakev1alpha1.PluginScope{Type: moonrakev1alpha1.PluginScopeCluster},
			Enabled: boolPtr(false),
		},
		Status: moonrakev1alpha1.PluginStatus{
			Phase:   moonrakev1alpha1.PluginPhasePending,
			Actions: []moonrakev1alpha1.PluginActionSummary{{ID: "ping"}},
		},
	}

	policy := authztest.Policy{
		{Subject: "oidc:alice", Verb: "list", Group: "moonrake.io", Resource: "components", Namespace: "demo"},
		{Subject: "oidc:alice", Verb: "update", Group: "moonrake.io", Resource: "instances", Subresource: "deploy", Namespace: "demo-staging"},
		{Subject: "oidc:alice", Verb: "execute", Group: "moonrake.io", Resource: "instances", Subresource: "plugin.postgres.query", Namespace: "demo-staging"},
		{Subject: "oidc:alice", Verb: "execute", Group: "moonrake.io", Resource: "instances", Subresource: "plugin.postgres.dump", Namespace: "demo-staging"},
	}

	s := newTestServer(t, alice, policy,
		project("demo"), environment("demo", "staging"),
		pg, redis, otherProjectPlugin, disabledPlugin,
	)

	// With ?environment=staging -> includes in-scope plugin actions.
	rec := s.do(t, http.MethodGet, "/api/projects/demo/capabilities?environment=staging", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET capabilities = %d %s", rec.Code, rec.Body.String())
	}
	var resp api.CapabilitiesResponse
	if err := json.NewDecoder(rec.Body).Decode(&resp); err != nil {
		t.Fatalf("decode capabilities: %v (body=%s)", err, rec.Body.String())
	}
	if !resp.Capabilities["instances.deploy"] || resp.Capabilities["instances.update"] {
		t.Fatalf("core capabilities = %+v", resp.Capabilities)
	}
	if !resp.Actions["postgres.query"] || !resp.Actions["postgres.dump"] {
		t.Fatalf("expected postgres.query and postgres.dump allowed, got %+v", resp.Actions)
	}
	if allowed, exists := resp.Actions["postgres.truncate"]; !exists || allowed {
		t.Fatalf("expected postgres.truncate=false, got exists=%v allowed=%v (%+v)", exists, allowed, resp.Actions)
	}
	if allowed, exists := resp.Actions["redis.flush"]; !exists || allowed {
		t.Fatalf("expected redis.flush=false, got exists=%v allowed=%v (%+v)", exists, allowed, resp.Actions)
	}
	if _, exists := resp.Actions["billing.charge"]; exists {
		t.Fatalf("out-of-scope plugin action should not appear: %+v", resp.Actions)
	}
	if _, exists := resp.Actions["disabled-p.ping"]; exists {
		t.Fatalf("disabled plugin action should not appear: %+v", resp.Actions)
	}

	// Without ?environment=... -> actions omitted.
	rec = s.do(t, http.MethodGet, "/api/projects/demo/capabilities", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET capabilities (no env) = %d %s", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), `"actions"`) {
		t.Fatalf("expected actions omitted without environment query param, got %s", rec.Body.String())
	}
}

func TestPluginActionValidationEdgeCases(t *testing.T) {
	backend := &testPluginBackend{}
	srv := startActionPluginServer(t, backend)

	outOfScope := &moonrakev1alpha1.Plugin{
		ObjectMeta: metav1.ObjectMeta{Name: "other-only"},
		Spec: moonrakev1alpha1.PluginSpec{
			Ref:     "ghcr.io/moonrakeproject/plugin-other:1.0.0",
			Scope:   moonrakev1alpha1.PluginScope{Type: moonrakev1alpha1.PluginScopeProjects, Projects: []string{"other"}},
			Enabled: boolPtr(true),
		},
		Status: moonrakev1alpha1.PluginStatus{
			Phase:           moonrakev1alpha1.PluginPhaseReady,
			BackendEndpoint: srv.URL,
			Actions:         []moonrakev1alpha1.PluginActionSummary{{ID: "ping"}},
		},
	}
	degraded := &moonrakev1alpha1.Plugin{
		ObjectMeta: metav1.ObjectMeta{Name: "degraded"},
		Spec: moonrakev1alpha1.PluginSpec{
			Ref:     "ghcr.io/moonrakeproject/plugin-degraded:1.0.0",
			Scope:   moonrakev1alpha1.PluginScope{Type: moonrakev1alpha1.PluginScopeCluster},
			Enabled: boolPtr(true),
		},
		Status: moonrakev1alpha1.PluginStatus{
			Phase:           moonrakev1alpha1.PluginPhaseDegraded,
			BackendEndpoint: srv.URL,
			Actions:         []moonrakev1alpha1.PluginActionSummary{{ID: "ping"}},
		},
	}

	objs := []client.Object{
		project("demo"), environment("demo", "staging"),
		pluginComponent("demo", "db", "postgres", "postgres"),
		instance("demo", "staging", "db", moonrakev1alpha1.InstanceStatus{}),
		readyPostgresPlugin(srv.URL),
		outOfScope,
		degraded,
	}
	proxy := pluginrpc.NewProxy(nil)
	s := newTestServerWithOpts(t, admin, adminPolicy, []api.Option{api.WithActionProxy(proxy)}, objs...)

	if rec := s.do(t, http.MethodPost, "/api/projects/demo/environments/staging/components/db/actions/other-only/ping", nil); rec.Code != http.StatusNotFound {
		t.Fatalf("out-of-scope plugin = %d %s, want 404", rec.Code, rec.Body.String())
	}
	if rec := s.do(t, http.MethodPost, "/api/projects/demo/environments/staging/components/db/actions/degraded/ping", nil); rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("degraded plugin = %d %s, want 503", rec.Code, rec.Body.String())
	}
	if rec := s.do(t, http.MethodPost, "/api/projects/demo/environments/staging/components/db/actions/postgres/unknown", nil); rec.Code != http.StatusNotFound {
		t.Fatalf("undeclared action = %d %s, want 404", rec.Code, rec.Body.String())
	}

	// Invalid JSON payload returns 400.
	req := httptest.NewRequest(http.MethodPost, "/api/projects/demo/environments/staging/components/db/actions/postgres/query", strings.NewReader("{not-json"))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	s.mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("invalid JSON = %d %s, want 400", rec.Code, rec.Body.String())
	}
}

func TestPluginActionTargetMatchingAndCrossPluginSecretIsolation(t *testing.T) {
	backend := &testPluginBackend{}
	srv := startActionPluginServer(t, backend)

	crossPlugin := &moonrakev1alpha1.Plugin{
		ObjectMeta: metav1.ObjectMeta{Name: "inspector"},
		Spec: moonrakev1alpha1.PluginSpec{
			Ref:     "ghcr.io/moonrakeproject/plugin-inspector:1.0.0",
			Scope:   moonrakev1alpha1.PluginScope{Type: moonrakev1alpha1.PluginScopeCluster},
			Enabled: boolPtr(true),
		},
		Status: moonrakev1alpha1.PluginStatus{
			Phase:           moonrakev1alpha1.PluginPhaseReady,
			BackendEndpoint: srv.URL,
			Actions: []moonrakev1alpha1.PluginActionSummary{
				{ID: "bare-pg", ComponentTypes: []string{"postgres"}, Role: moonrakev1alpha1.PluginActionRoleViewer},
				{ID: "qualified-pg", ComponentTypes: []string{"postgres/postgres"}, Role: moonrakev1alpha1.PluginActionRoleViewer},
				{ID: "any-metrics", ComponentTypes: []string{"*"}, Role: moonrakev1alpha1.PluginActionRoleViewer},
				{ID: "own-cache", ComponentTypes: []string{"cache"}, Role: moonrakev1alpha1.PluginActionRoleViewer},
			},
		},
	}

	pgComp := pluginComponent("demo", "db", "postgres", "postgres")
	pgInst := instance("demo", "staging", "db", moonrakev1alpha1.InstanceStatus{
		Outputs: &moonrakev1alpha1.Outputs{Host: "db.demo-staging.svc", Port: 5432},
		ComponentOutputs: map[string]moonrakev1alpha1.OutputValue{
			"database": {Value: "appdb"},
			"password": {Sensitive: true},
		},
	})
	pgSecret := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "db" + moonrakev1alpha1.OutputsSecretSuffix,
			Namespace: "demo-staging",
			Labels:    map[string]string{moonrakev1alpha1.LabelManagedBy: moonrakev1alpha1.ManagedByValue},
		},
		Data: map[string][]byte{"PGPASSWORD": []byte("top-secret-pg")},
	}

	ownComp := pluginComponent("demo", "cache", "inspector", "cache")
	ownInst := instance("demo", "staging", "cache", moonrakev1alpha1.InstanceStatus{})
	ownSecret := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "cache" + moonrakev1alpha1.OutputsSecretSuffix,
			Namespace: "demo-staging",
			Labels:    map[string]string{moonrakev1alpha1.LabelManagedBy: moonrakev1alpha1.ManagedByValue},
		},
		Data: map[string][]byte{"CACHE_TOKEN": []byte("own-cache-secret")},
	}

	legacyComp := component("demo", "web")
	legacyInst := instance("demo", "staging", "web", moonrakev1alpha1.InstanceStatus{
		Outputs: &moonrakev1alpha1.Outputs{Host: "web.demo-staging.svc"},
	})

	objs := []client.Object{
		project("demo"), environment("demo", "staging"),
		pgComp, pgInst, pgSecret,
		ownComp, ownInst, ownSecret,
		legacyComp, legacyInst,
		readyPostgresPlugin(srv.URL),
		crossPlugin,
	}
	proxy := pluginrpc.NewProxy(nil)
	s := newTestServerWithOpts(t, admin, adminPolicy, []api.Option{api.WithActionProxy(proxy)}, objs...)

	// 1. Bare "postgres" target on plugin "inspector" MUST reject postgres-owned component with 400.
	rec := s.do(t, http.MethodPost, "/api/projects/demo/environments/staging/components/db/actions/inspector/bare-pg", map[string]any{})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("cross-plugin bare target = %d %s, want 400", rec.Code, rec.Body.String())
	}
	if atomic.LoadInt32(&backend.calls) != 0 {
		t.Fatalf("backend called on cross-plugin bare mismatch: %d", atomic.LoadInt32(&backend.calls))
	}

	// 2. Bare "postgres" target on plugin "postgres" MUST reject legacy app component with 400.
	rec = s.do(t, http.MethodPost, "/api/projects/demo/environments/staging/components/web/actions/postgres/query", map[string]any{})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("postgres action on legacy app = %d %s, want 400", rec.Code, rec.Body.String())
	}

	// 3. Qualified "postgres/postgres" matches postgres component, but MUST NOT receive postgres's sensitive outputs Secret.
	rec = s.do(t, http.MethodPost, "/api/projects/demo/environments/staging/components/db/actions/inspector/qualified-pg", map[string]any{})
	if rec.Code != http.StatusOK {
		t.Fatalf("qualified target = %d %s, want 200", rec.Code, rec.Body.String())
	}
	backend.mu.Lock()
	qualOuts := backend.lastReq.GetContext().GetOutputs()
	backend.mu.Unlock()
	if qualOuts["host"] != "db.demo-staging.svc" || qualOuts["database"] != "appdb" {
		t.Fatalf("expected non-sensitive outputs for qualified target, got %+v", qualOuts)
	}
	if _, leaked := qualOuts["PGPASSWORD"]; leaked {
		t.Fatalf("qualified cross-plugin action leaked sensitive outputs secret: %+v", qualOuts)
	}

	// 4. Wildcard "*" matches postgres component AND legacy component, never leaking sensitive outputs Secret.
	rec = s.do(t, http.MethodPost, "/api/projects/demo/environments/staging/components/db/actions/inspector/any-metrics", map[string]any{})
	if rec.Code != http.StatusOK {
		t.Fatalf("wildcard on postgres = %d %s, want 200", rec.Code, rec.Body.String())
	}
	backend.mu.Lock()
	wildOuts := backend.lastReq.GetContext().GetOutputs()
	backend.mu.Unlock()
	if _, leaked := wildOuts["PGPASSWORD"]; leaked {
		t.Fatalf("wildcard cross-plugin action leaked sensitive outputs secret: %+v", wildOuts)
	}
	rec = s.do(t, http.MethodPost, "/api/projects/demo/environments/staging/components/web/actions/inspector/any-metrics", map[string]any{})
	if rec.Code != http.StatusOK {
		t.Fatalf("wildcard on legacy app = %d %s, want 200", rec.Code, rec.Body.String())
	}

	// 5. Bare "cache" on inspector's OWN component succeeds AND receives its own outputs Secret.
	rec = s.do(t, http.MethodPost, "/api/projects/demo/environments/staging/components/cache/actions/inspector/own-cache", map[string]any{})
	if rec.Code != http.StatusOK {
		t.Fatalf("own component action = %d %s, want 200", rec.Code, rec.Body.String())
	}
	backend.mu.Lock()
	ownOuts := backend.lastReq.GetContext().GetOutputs()
	backend.mu.Unlock()
	if ownOuts["CACHE_TOKEN"] != "own-cache-secret" {
		t.Fatalf("expected own sensitive outputs secret, got %+v", ownOuts)
	}
}

func TestPluginActionUnaryIgnoresEventStreamAcceptAndMidStreamCancelIsClean(t *testing.T) {
	audits := installAuditCapture(t)

	var invokeCalls, streamCalls atomic.Int32
	firstSent := make(chan struct{})
	backend := &testPluginBackend{
		invokeResp: func(_ context.Context, _ *connect.Request[pluginv1.InvokeActionRequest]) (*connect.Response[pluginv1.InvokeActionResponse], error) {
			invokeCalls.Add(1)
			return connect.NewResponse(&pluginv1.InvokeActionResponse{ResultJson: `{"unary":true}`}), nil
		},
		streamResp: func(ctx context.Context, _ *connect.Request[pluginv1.InvokeActionRequest], stream *connect.ServerStream[pluginv1.StreamActionResponse]) error {
			streamCalls.Add(1)
			if err := stream.Send(&pluginv1.StreamActionResponse{Event: "started", DataJson: `{"ok":true}`}); err != nil {
				return err
			}
			close(firstSent)
			<-ctx.Done()
			return ctx.Err()
		},
	}
	srv := startActionPluginServer(t, backend)

	objs := []client.Object{
		project("demo"), environment("demo", "staging"),
		pluginComponent("demo", "db", "postgres", "postgres"),
		instance("demo", "staging", "db", moonrakev1alpha1.InstanceStatus{}),
		readyPostgresPlugin(srv.URL),
	}
	proxy := pluginrpc.NewProxy(nil)
	s := newTestServerWithOpts(t, admin, adminPolicy, []api.Option{api.WithActionProxy(proxy)}, objs...)

	// 1. Unary action with Accept: text/event-stream MUST still call InvokeAction, NOT StreamAction.
	req := httptest.NewRequest(http.MethodPost, "/api/projects/demo/environments/staging/components/db/actions/postgres/query", strings.NewReader(`{}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "text/event-stream")
	rec := httptest.NewRecorder()
	s.mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("unary with event-stream accept = %d %s, want 200", rec.Code, rec.Body.String())
	}
	if invokeCalls.Load() != 1 || streamCalls.Load() != 0 {
		t.Fatalf("invokeCalls=%d streamCalls=%d, want 1 and 0", invokeCalls.Load(), streamCalls.Load())
	}
	if !strings.Contains(rec.Body.String(), `"unary":true`) {
		t.Fatalf("unexpected unary body: %s", rec.Body.String())
	}

	// 2. Mid-stream client cancel must exit cleanly without synthetic event: error or status 500 audit.
	ctx, cancel := context.WithCancel(context.Background())
	streamReq := httptest.NewRequest(http.MethodPost, "/api/projects/demo/environments/staging/components/db/actions/postgres/dump", strings.NewReader(`{}`)).WithContext(ctx)
	streamReq.Header.Set("Content-Type", "application/json")
	streamRec := httptest.NewRecorder()

	done := make(chan struct{})
	go func() {
		defer close(done)
		s.mux.ServeHTTP(streamRec, streamReq)
	}()

	select {
	case <-firstSent:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for first SSE event")
	}
	cancel()

	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for cancelled stream handler to exit")
	}

	if strings.Contains(streamRec.Body.String(), "event: error") {
		t.Fatalf("mid-stream cancel emitted synthetic error event: %s", streamRec.Body.String())
	}
	for _, entry := range audits.pluginActionAudits() {
		if entry["action"] == "dump" && entry["status"] == int64(http.StatusInternalServerError) {
			t.Fatalf("mid-stream cancel audited status 500: %+v", entry)
		}
	}
}
