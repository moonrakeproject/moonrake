package api_test

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/moonrakeproject/moonrake/apps/server/internal/api"
	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/packages/core/rbac"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
)

const (
	testRoleViewer   = "moonrake-viewer"
	testRoleDeployer = "moonrake-deployer"
	testRoleEditor   = "moonrake-editor"
	testRoleAdmin    = "moonrake-admin"
)

type accessTestHarness struct {
	mux     *http.ServeMux
	handler *api.Handler
	state   *fakeState
	rec     *opRecorder
}

func newAccessTestHarness(
	t *testing.T,
	id spec.Identity,
	policy testPolicy,
	forbiddenEnvs []string,
	items ...any,
) *accessTestHarness {
	t.Helper()
	st := newFakeState(policy, items...)
	for _, k := range forbiddenEnvs {
		st.az.forbiddenEnvScopes[k] = true
	}
	rt := newFakeRuntime(st.rec)
	handler := api.New(st, rt)
	mux := http.NewServeMux()
	as := func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			next.ServeHTTP(w, r.WithContext(spec.WithIdentity(r.Context(), id)))
		})
	}
	handler.Register(mux, as)
	return &accessTestHarness{mux: mux, handler: handler, state: st, rec: st.rec}
}

func (h *accessTestHarness) do(t *testing.T, method, path string, body any) *httptest.ResponseRecorder {
	t.Helper()
	var buf bytes.Buffer
	if body != nil {
		if err := json.NewEncoder(&buf).Encode(body); err != nil {
			t.Fatalf("encode body: %v", err)
		}
	}
	req := httptest.NewRequest(method, path, &buf)
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	h.mux.ServeHTTP(rec, req)
	return rec
}

func TestClusterAccessCRUD(t *testing.T) {
	oidcAdmin := spec.Identity{
		User:   "oidc:admin@example.com",
		Groups: []string{spec.GroupAdmins, spec.GroupAuthenticated},
		Method: "oidc",
	}
	items := []any{
		nonMoonrakeBindingSeed{Binding: spec.RoleBinding{
			Name:     "cluster-admin-binding",
			Scope:    "cluster",
			RoleKind: "ClusterRole",
			RoleName: "cluster-admin",
			Subjects: []spec.Subject{{Kind: "Group", Name: "system:masters"}},
		}},
		spec.RoleBinding{
			Name:     "moonrake-existing-viewers",
			Scope:    "cluster",
			RoleKind: "ClusterRole",
			RoleName: testRoleViewer,
			Subjects: []spec.Subject{{Kind: "Group", Name: "oidc:viewers"}},
		},
	}

	h := newAccessTestHarness(t, oidcAdmin, adminPolicy, nil, items...)

	// 1. GET filters out non-Moonrake ClusterRoleBindings and runs as signed-in user.
	h.rec.reset()
	rec := h.do(t, http.MethodGet, "/api/admin/access/cluster", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/admin/access/cluster = %d %s", rec.Code, rec.Body.String())
	}
	var listResp api.ClusterAccessResponse
	if err := json.NewDecoder(rec.Body).Decode(&listResp); err != nil {
		t.Fatal(err)
	}
	if len(listResp.Bindings) != 1 || listResp.Bindings[0].Name != "moonrake-existing-viewers" ||
		listResp.Bindings[0].Scope != "cluster" || listResp.Bindings[0].RoleKind != "ClusterRole" ||
		listResp.Bindings[0].RoleName != testRoleViewer || listResp.Bindings[0].Propagated {
		t.Fatalf("GET cluster bindings = %+v", listResp.Bindings)
	}
	if !h.rec.has(oidcAdmin.User, "list", "bindings") {
		t.Fatalf("expected user list bindings, recorded = %+v", h.rec.snapshot())
	}

	// 2. POST creates cluster binding with explicit name as signed-in user.
	h.rec.reset()
	rec = h.do(t, http.MethodPost, "/api/admin/access/cluster", map[string]any{
		"name":     "platform-editors",
		"roleName": testRoleEditor,
		"subjects": []map[string]string{
			{"kind": "Group", "name": "oidc:platform"},
			{"kind": "User", "name": "oidc:bob@example.com"},
		},
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("POST /api/admin/access/cluster = %d %s", rec.Code, rec.Body.String())
	}
	var created api.AccessBinding
	if err := json.NewDecoder(rec.Body).Decode(&created); err != nil {
		t.Fatal(err)
	}
	if created.Name != "platform-editors" || created.Scope != "cluster" ||
		created.RoleKind != "ClusterRole" || created.RoleName != testRoleEditor ||
		len(created.Subjects) != 2 || created.Propagated {
		t.Fatalf("created cluster binding = %+v", created)
	}
	if !h.rec.has(oidcAdmin.User, "create", "bindings") {
		t.Fatalf("expected user create bindings, recorded = %+v", h.rec.snapshot())
	}

	// 3. POST without explicit name auto-generates one.
	rec = h.do(t, http.MethodPost, "/api/admin/access/cluster", map[string]any{
		"roleName": testRoleDeployer,
		"subjects": []map[string]string{{"kind": "User", "name": "oidc:ci"}},
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("POST auto-named cluster binding = %d %s", rec.Code, rec.Body.String())
	}
	var autoCreated api.AccessBinding
	_ = json.NewDecoder(rec.Body).Decode(&autoCreated)
	if !strings.HasPrefix(autoCreated.Name, "moonrake-deployer-") {
		t.Fatalf("auto-generated name = %q", autoCreated.Name)
	}

	// 4. DELETE refuses non-Moonrake ClusterRoleBinding.
	rec = h.do(t, http.MethodDelete, "/api/admin/access/cluster/cluster-admin-binding", nil)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("DELETE non-Moonrake CRB = %d %s, want 400", rec.Code, rec.Body.String())
	}

	// 5. DELETE removes Moonrake ClusterRoleBinding as signed-in user.
	h.rec.reset()
	rec = h.do(t, http.MethodDelete, "/api/admin/access/cluster/platform-editors", nil)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("DELETE Moonrake CRB = %d %s, want 204", rec.Code, rec.Body.String())
	}
	if !h.rec.has(oidcAdmin.User, "delete", "bindings") {
		t.Fatalf("expected user delete bindings, recorded = %+v", h.rec.snapshot())
	}
}

func TestProjectAndEnvironmentAccessCRUDAndActionGrants(t *testing.T) {
	oidcAdmin := spec.Identity{
		User:   "oidc:admin@example.com",
		Groups: []string{spec.GroupAdmins, spec.GroupAuthenticated},
		Method: "oidc",
	}
	items := []any{
		project("acme"),
		environment("acme", "staging"),
		environment("acme", "production"),
		environment("acme", "restricted"),
		nonMoonrakeBindingSeed{Binding: spec.RoleBinding{
			Name:     "helm-custom",
			Scope:    "project",
			Project:  "acme",
			RoleKind: "ClusterRole",
			RoleName: "edit",
		}},
		nonMoonrakeBindingSeed{Binding: spec.RoleBinding{
			Name:     "custom-role-binding",
			Scope:    "project",
			Project:  "acme",
			RoleKind: "Role",
			RoleName: "custom-role",
		}},
		// Propagated built-in binding in staging.
		spec.RoleBinding{
			Name:           "moonrake-project-proj-editors",
			Scope:          "environment",
			Project:        "acme",
			Environment:    "staging",
			RoleKind:       "ClusterRole",
			RoleName:       testRoleEditor,
			Subjects:       []spec.Subject{{Kind: "Group", Name: "oidc:devs"}},
			Propagated:     true,
			PropagatedFrom: "proj-editors",
		},
		// Propagated action-grant binding in staging.
		spec.RoleBinding{
			Name:           "moonrake-project-pg-backup",
			Scope:          "environment",
			Project:        "acme",
			Environment:    "staging",
			RoleKind:       "Role",
			RoleName:       "moonrake-project-pg-backup",
			Action:         &spec.ActionGrant{Plugin: "postgres", Action: "backup"},
			Subjects:       []spec.Subject{{Kind: "User", Name: "oidc:ops"}},
			Propagated:     true,
			PropagatedFrom: "pg-backup",
		},
	}

	h := newAccessTestHarness(t, oidcAdmin, adminPolicy, []string{"acme/restricted"}, items...)

	// 1. Create project built-in role binding.
	h.rec.reset()
	rec := h.do(t, http.MethodPost, "/api/projects/acme/access", map[string]any{
		"name":     "proj-editors",
		"roleName": testRoleEditor,
		"subjects": []map[string]string{{"kind": "Group", "name": "oidc:devs"}},
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("POST project role binding = %d %s", rec.Code, rec.Body.String())
	}
	var projBinding api.AccessBinding
	_ = json.NewDecoder(rec.Body).Decode(&projBinding)
	if projBinding.Name != "proj-editors" || projBinding.Scope != "project" ||
		projBinding.Environment != "" || projBinding.RoleKind != "ClusterRole" ||
		projBinding.RoleName != testRoleEditor || projBinding.Action != nil || projBinding.Propagated {
		t.Fatalf("created project binding = %+v", projBinding)
	}
	if !h.rec.has(oidcAdmin.User, "create", "bindings") {
		t.Fatalf("expected user create bindings, recorded = %+v", h.rec.snapshot())
	}

	// 2. Create project single-action grant.
	h.rec.reset()
	rec = h.do(t, http.MethodPost, "/api/projects/acme/access", map[string]any{
		"name":     "pg-backup",
		"action":   map[string]string{"plugin": "postgres", "action": "backup"},
		"subjects": []map[string]string{{"kind": "User", "name": "oidc:ops"}},
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("POST project action grant = %d %s", rec.Code, rec.Body.String())
	}
	var actionBinding api.AccessBinding
	_ = json.NewDecoder(rec.Body).Decode(&actionBinding)
	if actionBinding.Name != "pg-backup" || actionBinding.Scope != "project" ||
		actionBinding.RoleKind != "Role" || actionBinding.RoleName != "pg-backup" ||
		actionBinding.Action == nil || actionBinding.Action.Plugin != "postgres" || actionBinding.Action.Action != "backup" {
		t.Fatalf("created action grant = %+v", actionBinding)
	}

	// 3. Create environment built-in role binding and environment action grant in production.
	rec = h.do(t, http.MethodPost, "/api/projects/acme/environments/production/access", map[string]any{
		"name":     "prod-deployers",
		"roleName": testRoleDeployer,
		"subjects": []map[string]string{{"kind": "Group", "name": "oidc:release"}},
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("POST env role binding = %d %s", rec.Code, rec.Body.String())
	}
	var envRoleBinding api.AccessBinding
	_ = json.NewDecoder(rec.Body).Decode(&envRoleBinding)
	if envRoleBinding.Scope != "environment" || envRoleBinding.Environment != "production" ||
		envRoleBinding.RoleKind != "ClusterRole" || envRoleBinding.RoleName != testRoleDeployer {
		t.Fatalf("created env role binding = %+v", envRoleBinding)
	}

	rec = h.do(t, http.MethodPost, "/api/projects/acme/environments/production/access", map[string]any{
		"name":     "redis-flush",
		"action":   map[string]string{"plugin": "redis", "action": "flush"},
		"subjects": []map[string]string{{"kind": "User", "name": "oidc:sre"}},
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("POST env action grant = %d %s", rec.Code, rec.Body.String())
	}

	// 4. GET /api/projects/acme/access returns project bindings + staging + production, skips 403 restricted env.
	h.rec.reset()
	rec = h.do(t, http.MethodGet, "/api/projects/acme/access", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/projects/acme/access = %d %s", rec.Code, rec.Body.String())
	}
	var resp api.ProjectAccessResponse
	if err := json.NewDecoder(rec.Body).Decode(&resp); err != nil {
		t.Fatal(err)
	}
	if !h.rec.has(oidcAdmin.User, "list", "bindings") {
		t.Fatalf("expected user list bindings, recorded = %+v", h.rec.snapshot())
	}

	if len(resp.ProjectBindings) != 2 {
		t.Fatalf("projectBindings = %+v, want 2", resp.ProjectBindings)
	}
	if resp.ProjectBindings[0].Name != "pg-backup" || resp.ProjectBindings[0].Action == nil ||
		resp.ProjectBindings[0].Action.Plugin != "postgres" || resp.ProjectBindings[0].Action.Action != "backup" {
		t.Fatalf("projectBindings[0] = %+v", resp.ProjectBindings[0])
	}
	if resp.ProjectBindings[1].Name != "proj-editors" || resp.ProjectBindings[1].RoleName != testRoleEditor {
		t.Fatalf("projectBindings[1] = %+v", resp.ProjectBindings[1])
	}

	if _, exists := resp.EnvironmentBindings["restricted"]; exists {
		t.Fatalf("restricted env should be skipped on 403, got %+v", resp.EnvironmentBindings)
	}

	staging := resp.EnvironmentBindings["staging"]
	if len(staging) != 2 {
		t.Fatalf("staging bindings = %+v, want 2", staging)
	}
	if staging[0].Name != "moonrake-project-pg-backup" || !staging[0].Propagated ||
		staging[0].PropagatedFrom != "pg-backup" || staging[0].Environment != "staging" ||
		staging[0].Action == nil || staging[0].Action.Plugin != "postgres" || staging[0].Action.Action != "backup" {
		t.Fatalf("staging[0] = %+v", staging[0])
	}
	if staging[1].Name != "moonrake-project-proj-editors" || !staging[1].Propagated ||
		staging[1].PropagatedFrom != "proj-editors" || staging[1].RoleName != testRoleEditor {
		t.Fatalf("staging[1] = %+v", staging[1])
	}

	prod := resp.EnvironmentBindings["production"]
	if len(prod) != 2 || prod[0].Name != "prod-deployers" || prod[1].Name != "redis-flush" ||
		prod[1].Action == nil || prod[1].Action.Plugin != "redis" || prod[1].Action.Action != "flush" {
		t.Fatalf("production bindings = %+v", prod)
	}

	// 5. DELETE refuses propagated binding in environment with 400 Bad Request.
	rec = h.do(t, http.MethodDelete, "/api/projects/acme/environments/staging/access/moonrake-project-proj-editors", nil)
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "Inherited bindings must be removed from the project") {
		t.Fatalf("DELETE propagated env binding = %d %s, want 400 with inherited message", rec.Code, rec.Body.String())
	}
	rec = h.do(t, http.MethodDelete, "/api/projects/acme/environments/staging/access/moonrake-project-pg-backup", nil)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("DELETE propagated env action binding = %d %s, want 400", rec.Code, rec.Body.String())
	}

	// 6. DELETE refuses non-Moonrake bindings in project scope.
	for _, name := range []string{"helm-custom", "custom-role-binding"} {
		rec = h.do(t, http.MethodDelete, "/api/projects/acme/access/"+name, nil)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("DELETE non-Moonrake project binding %s = %d %s, want 400", name, rec.Code, rec.Body.String())
		}
	}

	// 7. DELETE action-grant in project and environment.
	if rec := h.do(t, http.MethodDelete, "/api/projects/acme/access/pg-backup", nil); rec.Code != http.StatusNoContent {
		t.Fatalf("DELETE project action grant = %d %s, want 204", rec.Code, rec.Body.String())
	}
	if rec := h.do(t, http.MethodDelete, "/api/projects/acme/environments/production/access/redis-flush", nil); rec.Code != http.StatusNoContent {
		t.Fatalf("DELETE env action grant = %d %s, want 204", rec.Code, rec.Body.String())
	}
	if rec := h.do(t, http.MethodDelete, "/api/projects/acme/access/proj-editors", nil); rec.Code != http.StatusNoContent {
		t.Fatalf("DELETE proj-editors = %d %s", rec.Code, rec.Body.String())
	}
	if rec := h.do(t, http.MethodDelete, "/api/projects/acme/environments/production/access/prod-deployers", nil); rec.Code != http.StatusNoContent {
		t.Fatalf("DELETE prod-deployers = %d %s", rec.Code, rec.Body.String())
	}
}

func TestAccessValidationRejectsInvalidInputs(t *testing.T) {
	items := []any{
		project("acme"),
		environment("acme", "staging"),
	}
	h := newAccessTestHarness(t, admin, adminPolicy, nil, items...)

	cases := []struct {
		name   string
		method string
		path   string
		body   any
	}{
		{
			name:   "cluster non-moonrake role",
			method: http.MethodPost,
			path:   "/api/admin/access/cluster",
			body:   map[string]any{"roleName": "cluster-admin", "subjects": []map[string]string{{"kind": "User", "name": "oidc:alice"}}},
		},
		{
			name:   "cluster empty subjects",
			method: http.MethodPost,
			path:   "/api/admin/access/cluster",
			body:   map[string]any{"roleName": testRoleViewer, "subjects": []map[string]string{}},
		},
		{
			name:   "cluster system: user subject",
			method: http.MethodPost,
			path:   "/api/admin/access/cluster",
			body:   map[string]any{"roleName": testRoleAdmin, "subjects": []map[string]string{{"kind": "User", "name": "system:admin"}}},
		},
		{
			name:   "cluster system: group subject case-insensitive",
			method: http.MethodPost,
			path:   "/api/admin/access/cluster",
			body:   map[string]any{"roleName": testRoleAdmin, "subjects": []map[string]string{{"kind": "Group", "name": "SYSTEM:masters"}}},
		},
		{
			name:   "cluster ServiceAccount subject rejected",
			method: http.MethodPost,
			path:   "/api/admin/access/cluster",
			body:   map[string]any{"roleName": testRoleViewer, "subjects": []map[string]string{{"kind": "ServiceAccount", "name": "default"}}},
		},
		{
			name:   "cluster invalid explicit binding name",
			method: http.MethodPost,
			path:   "/api/admin/access/cluster",
			body:   map[string]any{"name": "Not Valid!", "roleName": testRoleViewer, "subjects": []map[string]string{{"kind": "User", "name": "oidc:alice"}}},
		},
		{
			name:   "project neither roleName nor action",
			method: http.MethodPost,
			path:   "/api/projects/acme/access",
			body:   map[string]any{"subjects": []map[string]string{{"kind": "User", "name": "oidc:alice"}}},
		},
		{
			name:   "project both roleName and action",
			method: http.MethodPost,
			path:   "/api/projects/acme/access",
			body: map[string]any{
				"roleName": testRoleViewer,
				"action":   map[string]string{"plugin": "postgres", "action": "backup"},
				"subjects": []map[string]string{{"kind": "User", "name": "oidc:alice"}},
			},
		},
		{
			name:   "project non-moonrake roleName",
			method: http.MethodPost,
			path:   "/api/projects/acme/access",
			body:   map[string]any{"roleName": "edit", "subjects": []map[string]string{{"kind": "User", "name": "oidc:alice"}}},
		},
		{
			name:   "project action wildcard rejected",
			method: http.MethodPost,
			path:   "/api/projects/acme/access",
			body:   map[string]any{"action": map[string]string{"plugin": "postgres", "action": "*"}, "subjects": []map[string]string{{"kind": "User", "name": "oidc:alice"}}},
		},
		{
			name:   "project action dot rejected (DNS-1035)",
			method: http.MethodPost,
			path:   "/api/projects/acme/access",
			body:   map[string]any{"action": map[string]string{"plugin": "pg.db", "action": "backup"}, "subjects": []map[string]string{{"kind": "User", "name": "oidc:alice"}}},
		},
		{
			name:   "project action uppercase rejected (DNS-1035)",
			method: http.MethodPost,
			path:   "/api/projects/acme/access",
			body:   map[string]any{"action": map[string]string{"plugin": "Postgres", "action": "backup"}, "subjects": []map[string]string{{"kind": "User", "name": "oidc:alice"}}},
		},
		{
			name:   "project action starting with digit rejected (DNS-1035)",
			method: http.MethodPost,
			path:   "/api/projects/acme/access",
			body:   map[string]any{"action": map[string]string{"plugin": "1postgres", "action": "backup"}, "subjects": []map[string]string{{"kind": "User", "name": "oidc:alice"}}},
		},
		{
			name:   "env system: subject rejected",
			method: http.MethodPost,
			path:   "/api/projects/acme/environments/staging/access",
			body:   map[string]any{"roleName": testRoleDeployer, "subjects": []map[string]string{{"kind": "Group", "name": "system:authenticated"}}},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rec := h.do(t, tc.method, tc.path, tc.body)
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("%s %s = %d %s, want 400", tc.method, tc.path, rec.Code, rec.Body.String())
			}
		})
	}
}

func TestAccessCapabilities(t *testing.T) {
	items := []any{project("acme")}

	clusterPolicy := testPolicy{
		{Subject: "oidc:alice", Action: rbac.ActionAccessRead, Level: driver.ScopeCluster},
		{Subject: "oidc:alice", Action: rbac.ActionAccessCreate, Level: driver.ScopeCluster},
		{Subject: "oidc:alice", Action: rbac.ActionComponentsRead, Level: driver.ScopeProject, Project: "acme"},
		{Subject: "oidc:alice", Action: rbac.ActionAccessRead, Level: driver.ScopeProject, Project: "acme"},
	}
	h := newAccessTestHarness(t, alice, clusterPolicy, nil, items...)

	globalCaps, err := h.handler.GlobalCapabilities(context.Background(), alice)
	if err != nil {
		t.Fatalf("GlobalCapabilities: %v", err)
	}
	if !globalCaps["admin.access.read"] || !globalCaps["admin.access.manage"] {
		t.Fatalf("globalCaps = %+v, want admin.access.read=true admin.access.manage=true", globalCaps)
	}

	rec := h.do(t, http.MethodGet, "/api/projects/acme/capabilities", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET capabilities = %d %s", rec.Code, rec.Body.String())
	}
	var projCaps map[string]bool
	if err := json.NewDecoder(rec.Body).Decode(&projCaps); err != nil {
		t.Fatal(err)
	}
	if !projCaps["access.read"] || projCaps["access.manage"] {
		t.Fatalf("projCaps = %+v, want access.read=true access.manage=false", projCaps)
	}

	hNone := newAccessTestHarness(t, alice, testPolicy{
		{Subject: "oidc:alice", Action: rbac.ActionComponentsRead, Level: driver.ScopeProject, Project: "acme"},
	}, nil, items...)
	noGlobal, err := hNone.handler.GlobalCapabilities(context.Background(), alice)
	if err != nil {
		t.Fatal(err)
	}
	if noGlobal["admin.access.read"] || noGlobal["admin.access.manage"] {
		t.Fatalf("noGlobal = %+v, want both false", noGlobal)
	}
	rec = hNone.do(t, http.MethodGet, "/api/projects/acme/capabilities", nil)
	var noProj map[string]bool
	_ = json.NewDecoder(rec.Body).Decode(&noProj)
	if noProj["access.read"] || noProj["access.manage"] {
		t.Fatalf("noProj = %+v, want both false", noProj)
	}
}
