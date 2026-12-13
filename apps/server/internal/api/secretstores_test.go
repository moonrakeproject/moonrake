package api_test

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/moonrakeproject/moonrake/apps/server/internal/api"
	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/packages/core/rbac"
	"github.com/moonrakeproject/moonrake/packages/core/seal"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
)

func doAs(t *testing.T, st *fakeState, rt *fakeRuntime, id spec.Identity, method, path string, body any) *httptest.ResponseRecorder {
	t.Helper()
	mux := http.NewServeMux()
	as := func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			next.ServeHTTP(w, r.WithContext(spec.WithIdentity(r.Context(), id)))
		})
	}
	api.New(st, rt).Register(mux, as)
	var buf bytes.Buffer
	if body != nil {
		if err := json.NewEncoder(&buf).Encode(body); err != nil {
			t.Fatalf("encode body: %v", err)
		}
	}
	req := httptest.NewRequest(method, path, &buf)
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	return rec
}

func TestSecretStoresLifecyclePreviewAndSharedSecrets(t *testing.T) {
	t.Parallel()

	payProj := spec.Project{
		Name:   "billing",
		Labels: map[string]string{"team": "payments"},
		Spec:   spec.ProjectSpec{DisplayName: "Billing"},
	}
	webProj := spec.Project{
		Name:   "marketing",
		Labels: map[string]string{"team": "growth"},
		Spec:   spec.ProjectSpec{DisplayName: "Marketing"},
	}
	payProd := spec.Environment{
		Name:    "prod",
		Project: "billing",
		Labels:  map[string]string{"tier": "production"},
	}
	payStaging := spec.Environment{
		Name:    "staging",
		Project: "billing",
		Labels:  map[string]string{"tier": "staging"},
	}

	policy := append(testPolicy{}, adminPolicy...)
	policy = append(policy,
		testRule{Subject: alice.User, Action: rbac.ActionComponentsRead, Level: driver.ScopeProject, Project: "billing"},
		testRule{Subject: alice.User, Action: rbac.ActionSecretsRead, Level: driver.ScopeEnvironment, Project: "billing", Environment: "prod"},
		testRule{Subject: alice.User, Action: rbac.ActionSecretsRead, Level: driver.ScopeEnvironment, Project: "billing", Environment: "staging"},
	)

	st := newFakeState(policy, payProj, webProj, payProd, payStaging)
	rt := newFakeRuntime(st.rec)

	// 1. Runtime provider listing reflects available & unavailable providers.
	rec := doAs(t, st, rt, admin, http.MethodGet, "/api/secret-stores/providers", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("providers status = %d: %s", rec.Code, rec.Body.String())
	}

	// Store-scoped public key endpoint uses cluster secretstores.read (not namespaced secrets.read).
	if rec := doAs(t, st, rt, admin, http.MethodGet, "/api/secrets/public-key?store=payments-shared", nil); rec.Code != http.StatusOK {
		t.Fatalf("admin store public-key status = %d: %s", rec.Code, rec.Body.String())
	}
	if rec := doAs(t, st, rt, alice, http.MethodGet, "/api/secrets/public-key?store=payments-shared", nil); rec.Code != http.StatusForbidden {
		t.Fatalf("non-admin store public-key status = %d, want 403", rec.Code)
	}
	var providers []spec.SecretStoreProviderSummary
	if err := json.Unmarshal(rec.Body.Bytes(), &providers); err != nil {
		t.Fatalf("decode providers: %v", err)
	}
	if len(providers) < 2 || !providers[0].Available || providers[1].Available {
		t.Fatalf("unexpected providers: %+v", providers)
	}

	// 2. Reject unavailable provider and reserved "default" name.
	rec = doAs(t, st, rt, admin, http.MethodPost, "/api/secret-stores", map[string]any{
		"name":     "ext-vault",
		"provider": "vault",
	})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("unavailable provider status = %d, want 400", rec.Code)
	}
	rec = doAs(t, st, rt, admin, http.MethodPost, "/api/secret-stores", map[string]any{
		"name":     "default",
		"provider": "kubernetes",
	})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("reserved default name status = %d, want 400", rec.Code)
	}

	// 3. Preview access policy matches billing/prod only.
	rec = doAs(t, st, rt, admin, http.MethodPost, "/api/secret-stores/preview", spec.SecretStoreAccess{
		ProjectSelector:     map[string]string{"team": "payments"},
		EnvironmentSelector: map[string]string{"tier": "production"},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("preview status = %d: %s", rec.Code, rec.Body.String())
	}
	var preview api.SecretStorePreviewResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &preview); err != nil {
		t.Fatalf("decode preview: %v", err)
	}
	if preview.TotalProjects != 1 || preview.TotalEnvironments != 1 || preview.MatchedProjects[0].Name != "billing" {
		t.Fatalf("unexpected preview: %+v", preview)
	}

	// 4. Create SecretStore and seal a key client-side with store AAD.
	rec = doAs(t, st, rt, admin, http.MethodPost, "/api/secret-stores", map[string]any{
		"name":        "payments-shared",
		"displayName": "Payments Shared",
		"provider":    "kubernetes",
		"access": map[string]any{
			"projectSelector":     map[string]string{"team": "payments"},
			"environmentSelector": map[string]string{"tier": "production"},
		},
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("create store status = %d: %s", rec.Code, rec.Body.String())
	}

	pubKey := st.sealingKey.PublicKey()
	ct, err := seal.Seal(pubKey, driver.StoreSecretScope("payments-shared").AAD("STRIPE_LIVE_KEY"), []byte("sk_live_123"))
	if err != nil {
		t.Fatalf("seal store key: %v", err)
	}
	rec = doAs(t, st, rt, admin, http.MethodPut, "/api/secret-stores/payments-shared/keys", map[string]any{
		"sealed": map[string]string{"STRIPE_LIVE_KEY": ct},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("upsert store keys status = %d: %s", rec.Code, rec.Body.String())
	}

	// 5. Project editor (alice, non-admin) sees shared key in billing/prod, NOT in billing/staging.
	rec = doAs(t, st, rt, alice, http.MethodGet, "/api/projects/billing/environments/prod/shared-secrets", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("prod shared-secrets status = %d: %s", rec.Code, rec.Body.String())
	}
	var prodShared []api.SharedSecretKeyResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &prodShared); err != nil {
		t.Fatalf("decode prod shared: %v", err)
	}
	if len(prodShared) != 1 || prodShared[0].Key != "STRIPE_LIVE_KEY" || prodShared[0].Store != "payments-shared" {
		t.Fatalf("unexpected prod shared secrets: %+v", prodShared)
	}

	rec = doAs(t, st, rt, alice, http.MethodGet, "/api/projects/billing/environments/staging/shared-secrets", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("staging shared-secrets status = %d: %s", rec.Code, rec.Body.String())
	}
	var stagingShared []api.SharedSecretKeyResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &stagingShared); err != nil {
		t.Fatalf("decode staging shared: %v", err)
	}
	if len(stagingShared) != 0 {
		t.Fatalf("expected 0 shared secrets in staging, got %+v", stagingShared)
	}

	// 6. Non-admin cannot access cluster secret-stores endpoints directly.
	rec = doAs(t, st, rt, alice, http.MethodGet, "/api/secret-stores", nil)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("non-admin list stores status = %d, want 403", rec.Code)
	}

	// 7. Delete key & store cleanly.
	rec = doAs(t, st, rt, admin, http.MethodDelete, "/api/secret-stores/payments-shared/keys/STRIPE_LIVE_KEY", nil)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("delete store key status = %d: %s", rec.Code, rec.Body.String())
	}
	rec = doAs(t, st, rt, admin, http.MethodDelete, "/api/secret-stores/payments-shared", nil)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("delete store status = %d: %s", rec.Code, rec.Body.String())
	}
}

func TestProjectAndEnvironmentLabelsAreAdminOnly(t *testing.T) {
	t.Parallel()

	proj := spec.Project{
		Name:   "demo",
		Labels: map[string]string{"moonrake.io/project": "demo", "team": "core"},
		Spec:   spec.ProjectSpec{DisplayName: "Demo"},
	}
	env := spec.Environment{
		Name:    "prod",
		Project: "demo",
		Labels:  map[string]string{"moonrake.io/project": "demo", "tier": "production"},
	}

	// Alice is a project/environment editor (NOT a cluster admin).
	policy := append(testPolicy{}, adminPolicy...)
	policy = append(policy,
		testRule{Subject: alice.User, Action: rbac.ActionProjectsUpdate, Level: driver.ScopeProject, Project: "demo"},
		testRule{Subject: alice.User, Action: rbac.ActionEnvironmentsCreate, Level: driver.ScopeProject, Project: "demo"},
		testRule{Subject: alice.User, Action: rbac.ActionEnvironmentsUpdate, Level: driver.ScopeEnvironment, Project: "demo", Environment: "prod"},
	)

	st := newFakeState(policy, proj, env)
	rt := newFakeRuntime(st.rec)

	// Editor CAN patch displayName on project & env.
	rec := doAs(t, st, rt, alice, http.MethodPatch, "/api/projects/demo", map[string]any{"displayName": "Demo Renamed"})
	if rec.Code != http.StatusOK {
		t.Fatalf("editor patch project displayName status = %d: %s", rec.Code, rec.Body.String())
	}
	rec = doAs(t, st, rt, alice, http.MethodPatch, "/api/projects/demo/environments/prod", map[string]any{"displayName": "Prod"})
	if rec.Code != http.StatusOK {
		t.Fatalf("editor patch env displayName status = %d: %s", rec.Code, rec.Body.String())
	}

	// Editor CANNOT spoof labels on project patch, env patch, or env create (403 Forbidden).
	rec = doAs(t, st, rt, alice, http.MethodPatch, "/api/projects/demo", map[string]any{"labels": map[string]string{"team": "payments"}})
	if rec.Code != http.StatusForbidden {
		t.Fatalf("editor spoof project labels status = %d, want 403", rec.Code)
	}
	rec = doAs(t, st, rt, alice, http.MethodPatch, "/api/projects/demo/environments/prod", map[string]any{"labels": map[string]string{"tier": "production"}})
	if rec.Code != http.StatusForbidden {
		t.Fatalf("editor spoof env labels status = %d, want 403", rec.Code)
	}
	rec = doAs(t, st, rt, alice, http.MethodPost, "/api/projects/demo/environments", map[string]any{
		"name":   "qa",
		"labels": map[string]string{"tier": "production"},
	})
	if rec.Code != http.StatusForbidden {
		t.Fatalf("editor create env with labels status = %d, want 403", rec.Code)
	}

	// Admin CAN update user labels while preserving system moonrake.io/* labels.
	rec = doAs(t, st, rt, admin, http.MethodPatch, "/api/projects/demo", map[string]any{"labels": map[string]string{"team": "payments"}})
	if rec.Code != http.StatusOK {
		t.Fatalf("admin patch project labels status = %d: %s", rec.Code, rec.Body.String())
	}
	gotProj, _ := st.Projects().Get(t.Context(), "demo")
	if gotProj.Labels["team"] != "payments" || gotProj.Labels["moonrake.io/project"] != "demo" {
		t.Fatalf("project labels = %v, want team=payments and preserved moonrake.io/project", gotProj.Labels)
	}

	// System prefix labels are rejected even for admins.
	rec = doAs(t, st, rt, admin, http.MethodPatch, "/api/projects/demo", map[string]any{"labels": map[string]string{"moonrake.io/project": "other"}})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("reserved prefix label status = %d, want 400", rec.Code)
	}
}
