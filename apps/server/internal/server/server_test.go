package server

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"k8s.io/client-go/kubernetes"
	k8sfake "k8s.io/client-go/kubernetes/fake"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"

	"github.com/moonrakeproject/moonrake/apps/server/internal/auth"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
	k8sruntime "github.com/moonrakeproject/moonrake/runtimes/kubernetes"
	k8ssettings "github.com/moonrakeproject/moonrake/runtimes/kubernetes/settings"
	"github.com/moonrakeproject/moonrake/state/crd"
)

func testServer(t *testing.T) http.Handler {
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
	return New(cfg, svc, state, rt).Handler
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
