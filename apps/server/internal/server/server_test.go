package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	authorizationv1 "k8s.io/api/authorization/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes"
	k8sfake "k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"

	"github.com/moonrakeproject/moonrake/apps/server/internal/auth"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
	k8sruntime "github.com/moonrakeproject/moonrake/runtimes/kubernetes"
	k8ssettings "github.com/moonrakeproject/moonrake/runtimes/kubernetes/settings"
	"github.com/moonrakeproject/moonrake/state/crd"
)

func testServer(t *testing.T, opts ...Option) http.Handler {
	t.Helper()
	codec, err := auth.NewCodec(bytes.Repeat([]byte{1}, 32), nil, time.Hour, false)
	if err != nil {
		t.Fatal(err)
	}
	creds, err := auth.NewCredentials("admin", "correct-horse-battery")
	if err != nil {
		t.Fatal(err)
	}
	cfg := Config{OperatorNamespace: "moonrake", SARCacheTTL: time.Second}
	svc := &auth.Service{Codec: codec, Admin: &creds, AdminUser: "admin"}
	cl := fake.NewClientBuilder().WithScheme(crd.NewScheme()).Build()
	cs := k8sfake.NewClientset()
	cs.PrependReactor("create", "subjectaccessreviews", func(action k8stesting.Action) (bool, runtime.Object, error) {
		createAction, ok := action.(k8stesting.CreateAction)
		if !ok {
			return false, nil, nil
		}
		sar, ok := createAction.GetObject().(*authorizationv1.SubjectAccessReview)
		if !ok {
			return false, nil, nil
		}
		out := sar.DeepCopy()
		out.Status.Allowed = true
		return true, out, nil
	})

	state := crd.NewStore(crd.Options{
		Discovery: cl,
		Clientset: cs,
		Users: crd.UserClientFunc(func(context.Context, spec.Identity) (*crd.UserClient, error) {
			return &crd.UserClient{Client: cl, Clientset: cs}, nil
		}),
		OperatorNamespace: cfg.OperatorNamespace,
		SARCacheTTL:       cfg.SARCacheTTL,
	})
	settingsStore := k8ssettings.NewStore(k8ssettings.Config{
		SAClientset: cs,
		Namespace:   cfg.OperatorNamespace,
		CacheTTL:    k8ssettings.DefaultCacheTTL,
	})
	rt := k8sruntime.New(k8sruntime.Config{
		ClientsetFor: func(context.Context) (kubernetes.Interface, error) { return cs, nil },
		Settings:     settingsStore,
	})
	return New(cfg, svc, state, rt, opts...).Handler
}

func TestPublicAndProtectedRoutes(t *testing.T) {
	h := testServer(t)
	for _, tc := range []struct {
		path string
		want int
	}{
		{"/healthz", http.StatusNoContent},
		{"/api/auth/providers", http.StatusOK},
		{"/api/auth/me", http.StatusUnauthorized},
		{"/api/projects", http.StatusUnauthorized},
		{"/api/plugins", http.StatusUnauthorized},
		{"/api/registries", http.StatusUnauthorized},
		{"/api/sse/projects/a/environments/b/status", http.StatusUnauthorized},
		{"/internal/plugin-callback/component/status", http.StatusUnauthorized},
	} {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, tc.path, nil))
		if rec.Code != tc.want {
			t.Errorf("GET %s = %d, want %d", tc.path, rec.Code, tc.want)
		}
		if rec.Header().Get("X-Content-Type-Options") != "nosniff" || rec.Header().Get("Content-Security-Policy") == "" {
			t.Errorf("GET %s: security headers missing", tc.path)
		}
	}
}

func TestCrossOriginRequestsAreRejected(t *testing.T) {
	h := testServer(t)
	body := `{"username":"admin","password":"correct-horse-battery"}`

	for _, tc := range []struct {
		name    string
		headers map[string]string
		want    int
	}{
		{"cross-site fetch", map[string]string{"Sec-Fetch-Site": "cross-site"}, http.StatusForbidden},
		{"foreign origin", map[string]string{"Origin": "https://evil.example"}, http.StatusForbidden},
		{"same origin", map[string]string{"Sec-Fetch-Site": "same-origin"}, http.StatusOK},
		{"non-browser client", nil, http.StatusOK},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodPost, "http://moonrake.test/api/auth/login", strings.NewReader(body))
			req.Header.Set("Content-Type", "application/json")
			for k, v := range tc.headers {
				req.Header.Set(k, v)
			}
			rec := httptest.NewRecorder()
			h.ServeHTTP(rec, req)
			if rec.Code != tc.want {
				t.Fatalf("status = %d (%s), want %d", rec.Code, rec.Body.String(), tc.want)
			}
		})
	}
}

func TestCrossOriginProtectionBypassedOnlyForNonCookieBearer(t *testing.T) {
	h := testServer(t)

	// Log in via browser cookie first.
	loginReq := httptest.NewRequest(http.MethodPost, "http://moonrake.test/api/auth/login", strings.NewReader(`{"username":"admin","password":"correct-horse-battery"}`))
	loginReq.Header.Set("Content-Type", "application/json")
	loginRec := httptest.NewRecorder()
	h.ServeHTTP(loginRec, loginReq)
	if loginRec.Code != http.StatusOK {
		t.Fatalf("login = %d %s", loginRec.Code, loginRec.Body.String())
	}
	cookie := loginRec.Result().Cookies()[0]

	// Cross-site POST with Bearer header and NO session cookie bypasses CSRF (reaches auth middleware -> 401 for fake token, NOT 403 CSRF).
	cliReq := httptest.NewRequest(http.MethodPost, "http://moonrake.test/api/projects", strings.NewReader(`{"name":"demo"}`))
	cliReq.Header.Set("Content-Type", "application/json")
	cliReq.Header.Set("Authorization", "Bearer fake-cli-token")
	cliReq.Header.Set("Sec-Fetch-Site", "cross-site")
	cliReq.Header.Set("Origin", "https://evil.example")
	cliRec := httptest.NewRecorder()
	h.ServeHTTP(cliRec, cliReq)
	if cliRec.Code != http.StatusUnauthorized {
		t.Fatalf("cross-site bearer without cookie = %d (%s), want 401 (CSRF bypassed)", cliRec.Code, cliRec.Body.String())
	}

	// Cross-site POST with BOTH session cookie AND Bearer header must STILL be blocked by CSRF (403).
	cookieAndBearerReq := httptest.NewRequest(http.MethodPost, "http://moonrake.test/api/projects", strings.NewReader(`{"name":"demo"}`))
	cookieAndBearerReq.Header.Set("Content-Type", "application/json")
	cookieAndBearerReq.Header.Set("Authorization", "Bearer fake-cli-token")
	cookieAndBearerReq.Header.Set("Sec-Fetch-Site", "cross-site")
	cookieAndBearerReq.Header.Set("Origin", "https://evil.example")
	cookieAndBearerReq.AddCookie(cookie)
	cookieAndBearerRec := httptest.NewRecorder()
	h.ServeHTTP(cookieAndBearerRec, cookieAndBearerReq)
	if cookieAndBearerRec.Code != http.StatusForbidden {
		t.Fatalf("cross-site with cookie + bearer = %d (%s), want 403 (CSRF enforced)", cookieAndBearerRec.Code, cookieAndBearerRec.Body.String())
	}
}

func TestOversizedJSONRequestRejectedWith413(t *testing.T) {
	h := testServer(t)
	oversized := `{"username":"admin","password":"` + strings.Repeat("a", 1<<20) + `"}`
	req := httptest.NewRequest(http.MethodPost, "http://moonrake.test/api/auth/login", strings.NewReader(oversized))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("status = %d (%s), want %d", rec.Code, rec.Body.String(), http.StatusRequestEntityTooLarge)
	}
}

func TestConfigRejectsUnsafeSetups(t *testing.T) {
	for name, env := range map[string]map[string]string{
		"nobody can log in":     {"AUTH_ADMIN_ENABLED": "false"},
		"system prefix":         {"OIDC_ISSUER_URL": "https://idp", "OIDC_CLIENT_ID": "c", "PUBLIC_URL": "https://moonrake", "OIDC_GROUPS_PREFIX": "system:"},
		"oidc without redirect": {"OIDC_ISSUER_URL": "https://idp", "OIDC_CLIENT_ID": "c"},
		"bad public url":        {"PUBLIC_URL": "moonrake.example.com"},
		"bad internal url":      {"MOONRAKE_INTERNAL_URL": "moonrake-ui:8080"},
		"non-positive session":  {"AUTH_SESSION_TTL": "0s"},
		"invalid groups filter": {"OIDC_ISSUER_URL": "https://idp", "OIDC_CLIENT_ID": "c", "PUBLIC_URL": "https://moonrake", "OIDC_GROUPS_FILTER": "("},
		"bad oci insecure":      {"MOONRAKE_PLUGIN_OCI_INSECURE": "not-a-bool"},
	} {
		t.Run(name, func(t *testing.T) {
			for k, v := range env {
				t.Setenv(k, v)
			}
			if _, err := LoadConfig(); err == nil {
				t.Fatal("accepted")
			}
		})
	}

	t.Setenv("PUBLIC_URL", "https://moonrake.example.com")
	t.Setenv("OIDC_ISSUER_URL", "https://idp.example.com")
	t.Setenv("OIDC_CLIENT_ID", "moonrake")
	cfg, err := LoadConfig()
	if err != nil {
		t.Fatal(err)
	}
	if !cfg.SecureCookies() || cfg.OIDC.RedirectURL != "https://moonrake.example.com/api/auth/oidc/callback" {
		t.Fatalf("config = %+v", cfg)
	}
	if !strings.HasSuffix(cfg.PluginCacheDir, "moonrake-plugin-cache") {
		t.Fatalf("default PluginCacheDir = %q", cfg.PluginCacheDir)
	}
	t.Setenv("PLUGIN_CACHE_DIR", "/var/cache/moonrake-plugins")
	cfg, err = LoadConfig()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.PluginCacheDir != "/var/cache/moonrake-plugins" {
		t.Fatalf("override PluginCacheDir = %q", cfg.PluginCacheDir)
	}
	if cfg.PluginOCIInsecure {
		t.Fatal("default PluginOCIInsecure = true, want false")
	}
	t.Setenv("MOONRAKE_PLUGIN_OCI_INSECURE", "true")
	cfg, err = LoadConfig()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.InternalURL != "http://moonrake-ui.moonrake.svc.cluster.local:8080" {
		t.Fatalf("default InternalURL = %q", cfg.InternalURL)
	}
	t.Setenv("MOONRAKE_INTERNAL_URL", "http://127.0.0.1:8080/")
	cfg, err = LoadConfig()
	if err != nil {
		t.Fatal(err)
	}
	if cfg.InternalURL != "http://127.0.0.1:8080" {
		t.Fatalf("override InternalURL = %q", cfg.InternalURL)
	}
	if !cfg.PluginOCIInsecure {
		t.Fatal("override PluginOCIInsecure = false, want true")
	}
}

func TestServerExtensionOptions(t *testing.T) {
	h := testServer(t,
		WithWebHandler(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("custom-ee-ui"))
		})),
		WithExtraRoutes(func(mux *http.ServeMux, require func(http.Handler) http.Handler) {
			mux.Handle("GET /api/ext/ping", require(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write([]byte("pong"))
			})))
		}),
		WithFeatures(map[string]bool{"approvals": true}),
	)

	// Custom web handler serves "/".
	webRec := httptest.NewRecorder()
	h.ServeHTTP(webRec, httptest.NewRequest(http.MethodGet, "/", nil))
	if webRec.Code != http.StatusOK || webRec.Body.String() != "custom-ee-ui" {
		t.Fatalf("GET / = %d %q, want 200 custom-ee-ui", webRec.Code, webRec.Body.String())
	}

	// Extra route enforces auth when wrapped with require.
	unauthRec := httptest.NewRecorder()
	h.ServeHTTP(unauthRec, httptest.NewRequest(http.MethodGet, "/api/ext/ping", nil))
	if unauthRec.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated GET /api/ext/ping = %d, want 401", unauthRec.Code)
	}

	// Log in as admin to obtain a session cookie.
	loginReq := httptest.NewRequest(http.MethodPost, "/api/auth/login", strings.NewReader(`{"username":"admin","password":"correct-horse-battery"}`))
	loginReq.Header.Set("Content-Type", "application/json")
	loginRec := httptest.NewRecorder()
	h.ServeHTTP(loginRec, loginReq)
	if loginRec.Code != http.StatusOK {
		t.Fatalf("login = %d %s", loginRec.Code, loginRec.Body.String())
	}
	cookies := loginRec.Result().Cookies()

	// Extra route succeeds with session.
	pingReq := httptest.NewRequest(http.MethodGet, "/api/ext/ping", nil)
	for _, c := range cookies {
		pingReq.AddCookie(c)
	}
	pingRec := httptest.NewRecorder()
	h.ServeHTTP(pingRec, pingReq)
	if pingRec.Code != http.StatusOK || pingRec.Body.String() != "pong" {
		t.Fatalf("authenticated GET /api/ext/ping = %d %q, want 200 pong", pingRec.Code, pingRec.Body.String())
	}

	// /api/auth/me exposes configured features.
	meReq := httptest.NewRequest(http.MethodGet, "/api/auth/me", nil)
	for _, c := range cookies {
		meReq.AddCookie(c)
	}
	meRec := httptest.NewRecorder()
	h.ServeHTTP(meRec, meReq)
	if meRec.Code != http.StatusOK {
		t.Fatalf("GET /api/auth/me = %d %s", meRec.Code, meRec.Body.String())
	}
	var me struct {
		Features map[string]bool `json:"features"`
	}
	if err := json.Unmarshal(meRec.Body.Bytes(), &me); err != nil {
		t.Fatalf("decode /me: %v", err)
	}
	if !me.Features["approvals"] {
		t.Fatalf("features = %+v, want approvals=true", me.Features)
	}
}
