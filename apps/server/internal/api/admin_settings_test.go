package api_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/moonrakeproject/moonrake/apps/server/internal/api"
	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/packages/core/rbac"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
)

type adminTestHarness struct {
	mux         *http.ServeMux
	handler     *api.Handler
	state       *fakeState
	rt          *fakeRuntime
	bearerToken string
}

func newAdminTestHarness(
	t *testing.T,
	id spec.Identity,
	rawToken string,
	policy testPolicy,
	impersonateAllowed bool,
) *adminTestHarness {
	t.Helper()

	st := newFakeState(policy)
	rt := newFakeRuntime(st.rec)
	rt.authSettings = spec.RuntimeAuthSettings{
		Mode:                   "impersonation",
		ImpersonationAvailable: impersonateAllowed,
	}

	handler := api.New(st, rt, api.WithAdminSettings(api.AdminSettingsConfig{
		OIDCConfigured:     true,
		OIDCUsernamePrefix: "oidc:",
		OIDCGroupsPrefix:   "oidc:",
	}))

	h := &adminTestHarness{
		handler:     handler,
		state:       st,
		rt:          rt,
		bearerToken: rawToken,
	}

	mux := http.NewServeMux()
	as := func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			ctx := spec.WithIdentity(r.Context(), id)
			if h.bearerToken != "" {
				ctx = spec.WithBearerToken(ctx, h.bearerToken)
			}
			next.ServeHTTP(w, r.WithContext(ctx))
		})
	}
	handler.Register(mux, as)
	h.mux = mux
	return h
}

func (h *adminTestHarness) do(t *testing.T, method, path string, body any) *httptest.ResponseRecorder {
	t.Helper()
	var buf bytes.Buffer
	if body != nil {
		if err := json.NewEncoder(&buf).Encode(body); err != nil {
			t.Fatal(err)
		}
	}
	req := httptest.NewRequest(method, path, &buf)
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	h.mux.ServeHTTP(rec, req)
	return rec
}

func TestGetAdminSettingsAndCapabilities(t *testing.T) {
	oidcAdmin := spec.Identity{
		User:   "oidc:alice@example.com",
		Groups: []string{"oidc:admins", spec.GroupAuthenticated},
		Method: "oidc",
	}

	settingsPolicy := testPolicy{
		{Subject: "oidc:admins", Action: rbac.ActionSettingsRead, Level: driver.ScopeCluster},
		{Subject: "oidc:admins", Action: rbac.ActionSettingsManage, Level: driver.ScopeCluster},
	}

	h := newAdminTestHarness(t, oidcAdmin, "jwt-token", settingsPolicy, true)

	rec := h.do(t, http.MethodGet, "/api/admin/settings", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/admin/settings = %d (%s), want 200", rec.Code, rec.Body.String())
	}
	var got api.AdminSettingsResponse
	if err := json.NewDecoder(rec.Body).Decode(&got); err != nil {
		t.Fatal(err)
	}
	if got.KubeAuthMode != "impersonation" ||
		!got.OIDCConfigured ||
		got.OIDCUsernamePrefix != "oidc:" ||
		got.OIDCGroupsPrefix != "oidc:" ||
		!got.ImpersonationAvailable {
		t.Fatalf("GET /api/admin/settings = %+v", got)
	}

	caps, err := h.handler.GlobalCapabilities(context.Background(), oidcAdmin)
	if err != nil {
		t.Fatalf("GlobalCapabilities: %v", err)
	}
	if !caps["admin.settings.read"] || !caps["admin.settings.manage"] {
		t.Fatalf("admin capabilities = %+v, want read=true manage=true", caps)
	}

	nonAdminCaps, err := h.handler.GlobalCapabilities(context.Background(), alice)
	if err != nil {
		t.Fatalf("GlobalCapabilities(alice): %v", err)
	}
	if nonAdminCaps["admin.settings.read"] || nonAdminCaps["admin.settings.manage"] {
		t.Fatalf("non-admin capabilities = %+v, want both false", nonAdminCaps)
	}

	denied := newAdminTestHarness(t, alice, "jwt-token", nil, false)
	if rec := denied.do(t, http.MethodGet, "/api/admin/settings", nil); rec.Code != http.StatusForbidden {
		t.Fatalf("non-admin GET /api/admin/settings = %d, want 403", rec.Code)
	}

	noImp := newAdminTestHarness(t, oidcAdmin, "jwt-token", settingsPolicy, false)
	recNoImp := noImp.do(t, http.MethodGet, "/api/admin/settings", nil)
	if recNoImp.Code != http.StatusOK {
		t.Fatalf("noImp GET /api/admin/settings = %d", recNoImp.Code)
	}
	var gotNoImp api.AdminSettingsResponse
	_ = json.NewDecoder(recNoImp.Body).Decode(&gotNoImp)
	if gotNoImp.ImpersonationAvailable {
		t.Fatal("impersonationAvailable = true, want false")
	}
}

func TestAdminSettingsUnsupportedRuntimeReturns501(t *testing.T) {
	st := newFakeState(adminPolicy)
	rt := bareFakeRuntime{rt: newFakeRuntime(st.rec)}
	handler := api.New(st, rt)
	mux := http.NewServeMux()
	as := func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			next.ServeHTTP(w, r.WithContext(spec.WithIdentity(r.Context(), admin)))
		})
	}
	handler.Register(mux, as)

	for _, tc := range []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodGet, "/api/admin/settings", ""},
		{http.MethodPost, "/api/admin/settings/kube-auth/test", ""},
		{http.MethodPut, "/api/admin/settings/kube-auth", `{"mode":"impersonation"}`},
	} {
		req := httptest.NewRequest(tc.method, tc.path, strings.NewReader(tc.body))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		if rec.Code != http.StatusNotImplemented {
			t.Fatalf("%s %s = %d (%s), want 501", tc.method, tc.path, rec.Code, rec.Body.String())
		}
	}
}

func TestKubeAuthPreSwitchVerificationAndSwitch(t *testing.T) {
	oidcAdmin := spec.Identity{
		User:   "oidc:alice@example.com",
		Groups: []string{"oidc:admins", spec.GroupAuthenticated},
		Method: "oidc",
	}
	policy := testPolicy{
		{Subject: spec.GroupAdmins, Action: anyMatch},
		{Subject: "oidc:admins", Action: rbac.ActionSettingsRead, Level: driver.ScopeCluster},
		{Subject: "oidc:admins", Action: rbac.ActionSettingsManage, Level: driver.ScopeCluster},
	}

	t.Run("rejects invalid mode", func(t *testing.T) {
		h := newAdminTestHarness(t, oidcAdmin, "valid-jwt", policy, true)
		rec := h.do(t, http.MethodPut, "/api/admin/settings/kube-auth", map[string]string{"mode": "bogus"})
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("PUT bogus mode = %d (%s), want 400", rec.Code, rec.Body.String())
		}
		if h.rt.authWrites != 0 {
			t.Fatalf("expected 0 writes on invalid mode, got %d", h.rt.authWrites)
		}
	})

	t.Run("forwards test result and passes bearer token", func(t *testing.T) {
		h := newAdminTestHarness(t, oidcAdmin, "my-jwt", policy, true)
		h.rt.testResult = spec.RuntimeAuthTestResult{
			OK:              false,
			ClusterUsername: "k8s:alice@example.com",
			ClusterGroups:   []string{"oidc:admins"},
			PrefixMatch:     false,
			IsAdmin:         true,
			Error:           "username prefix mismatch",
		}
		rec := h.do(t, http.MethodPost, "/api/admin/settings/kube-auth/test", nil)
		if rec.Code != http.StatusOK {
			t.Fatalf("test status = %d, want 200", rec.Code)
		}
		var res api.KubeAuthTestResponse
		if err := json.NewDecoder(rec.Body).Decode(&res); err != nil {
			t.Fatal(err)
		}
		if res.OK || res.PrefixMatch || !res.IsAdmin || res.Error != "username prefix mismatch" {
			t.Fatalf("unexpected test response: %+v", res)
		}
		if h.rt.lastTestToken != "my-jwt" {
			t.Fatalf("test saw bearer token %q, want %q", h.rt.lastTestToken, "my-jwt")
		}
	})

	t.Run("maps ErrInvalid on failed pre-switch verification to 400", func(t *testing.T) {
		h := newAdminTestHarness(t, admin, "", policy, true)
		h.rt.updateErr = fmt.Errorf("%w: Sign in with SSO before testing token forwarding.", driver.ErrInvalid)

		rec := h.do(t, http.MethodPut, "/api/admin/settings/kube-auth", map[string]string{"mode": "tokenForwarding"})
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("PUT tokenForwarding = %d (%s), want 400", rec.Code, rec.Body.String())
		}
		if h.rt.authWrites != 0 {
			t.Fatalf("expected 0 writes on failed switch, got %d", h.rt.authWrites)
		}
	})

	t.Run("passing verification allows switching to tokenForwarding and back", func(t *testing.T) {
		h := newAdminTestHarness(t, oidcAdmin, "valid-jwt", policy, true)
		h.rt.testResult = spec.RuntimeAuthTestResult{
			OK:              true,
			ClusterUsername: "oidc:alice@example.com",
			ClusterGroups:   []string{"oidc:admins", "system:authenticated"},
			PrefixMatch:     true,
			IsAdmin:         true,
		}

		testRec := h.do(t, http.MethodPost, "/api/admin/settings/kube-auth/test", nil)
		if testRec.Code != http.StatusOK {
			t.Fatalf("test status = %d (%s)", testRec.Code, testRec.Body.String())
		}
		var testRes api.KubeAuthTestResponse
		_ = json.NewDecoder(testRec.Body).Decode(&testRes)
		if !testRes.OK || !testRes.PrefixMatch || !testRes.IsAdmin || testRes.ClusterUsername != "oidc:alice@example.com" || testRes.Error != "" {
			t.Fatalf("test response = %+v, want passing verification", testRes)
		}

		putRec := h.do(t, http.MethodPut, "/api/admin/settings/kube-auth", map[string]string{"mode": "tokenForwarding"})
		if putRec.Code != http.StatusOK {
			t.Fatalf("PUT tokenForwarding = %d (%s), want 200", putRec.Code, putRec.Body.String())
		}
		var putRes api.AdminSettingsResponse
		_ = json.NewDecoder(putRec.Body).Decode(&putRes)
		if putRes.KubeAuthMode != "tokenForwarding" {
			t.Fatalf("PUT response mode = %q, want tokenForwarding", putRes.KubeAuthMode)
		}
		if h.rt.authWrites != 1 {
			t.Fatalf("authWrites = %d, want 1", h.rt.authWrites)
		}

		getRec := h.do(t, http.MethodGet, "/api/admin/settings", nil)
		var getRes api.AdminSettingsResponse
		_ = json.NewDecoder(getRec.Body).Decode(&getRes)
		if getRes.KubeAuthMode != "tokenForwarding" {
			t.Fatalf("GET after switch = %q, want tokenForwarding", getRes.KubeAuthMode)
		}

		backRec := h.do(t, http.MethodPut, "/api/admin/settings/kube-auth", map[string]string{"mode": "impersonation"})
		if backRec.Code != http.StatusOK {
			t.Fatalf("PUT impersonation = %d (%s), want 200", backRec.Code, backRec.Body.String())
		}
		if h.rt.authWrites != 2 {
			t.Fatalf("authWrites after switch back = %d, want 2", h.rt.authWrites)
		}
	})

	t.Run("ErrForbidden from runtime settings maps to 403", func(t *testing.T) {
		h := newAdminTestHarness(t, admin, "", policy, true)
		h.rt.updateErr = fmt.Errorf("%w: Token forwarding mode requires signing in with SSO", driver.ErrForbidden)

		rec := h.do(t, http.MethodPut, "/api/admin/settings/kube-auth", map[string]string{"mode": "impersonation"})
		if rec.Code != http.StatusForbidden {
			t.Fatalf("built-in admin write in tokenForwarding mode = %d (%s), want 403", rec.Code, rec.Body.String())
		}
		if !strings.Contains(rec.Body.String(), "Token forwarding mode requires signing in with SSO") {
			t.Fatalf("unexpected 403 message: %s", rec.Body.String())
		}
	})
}
