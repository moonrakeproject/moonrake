package api_test

import (
	"bufio"
	"bytes"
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
	"github.com/moonrakeproject/moonrake/packages/core/rbac"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
)

type testServer struct {
	mux   *http.ServeMux
	state *fakeState
	rt    *fakeRuntime
	rec   *opRecorder
}

// newTestServer serves the API as id, with RBAC answered from policy.
func newTestServer(t *testing.T, id spec.Identity, policy testPolicy, items ...any) *testServer {
	return newTestServerWithOpts(t, id, policy, nil, items...)
}

func newTestServerWithOpts(t *testing.T, id spec.Identity, policy testPolicy, opts []api.Option, items ...any) *testServer {
	t.Helper()
	st := newFakeState(policy, items...)
	rt := newFakeRuntime(st.rec)

	mux := http.NewServeMux()
	as := func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			next.ServeHTTP(w, r.WithContext(spec.WithIdentity(r.Context(), id)))
		})
	}
	api.New(st, rt, opts...).Register(mux, as)
	return &testServer{mux: mux, state: st, rt: rt, rec: st.rec}
}

func (s *testServer) do(t *testing.T, method, path string, body any) *httptest.ResponseRecorder {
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
	s.mux.ServeHTTP(rec, req)
	return rec
}

func project(name string) spec.Project {
	return spec.Project{Name: name}
}

func environment(proj, name string) spec.Environment {
	return spec.Environment{Name: name, Project: proj}
}

func instance(proj, env, comp string, status spec.InstanceStatus) spec.Instance {
	return spec.Instance{
		Name:        comp,
		Project:     proj,
		Environment: env,
		Spec: spec.InstanceSpec{
			Component: comp,
			Release:   &spec.Release{Type: spec.ReleaseTrack},
		},
		Status: status,
	}
}

func component(proj, name string) spec.Component {
	return spec.Component{
		Name:    name,
		Project: proj,
		Spec: spec.ComponentSpec{
			Source: &spec.Source{
				Type:   spec.SourceGitHub,
				Config: spec.SourceConfig{Repo: "acme/api", Image: "ghcr.io/acme/api"},
			},
			Port: 8080,
		},
	}
}

// Every route must declare what it needs; only the project list may rely on
// filtering instead.
func TestEveryRouteIsAuthorized(t *testing.T) {
	h := api.New(nil, nil)
	for _, rt := range api.RouteSummaries(h) {
		if !rt.Authorized && rt.Pattern != "GET /api/projects" {
			t.Errorf("%s has no rules and no project-viewer check", rt.Pattern)
		}
	}
}

// With no permissions, every route refuses and nothing changes.
func TestDeniedRoutesDoNotMutate(t *testing.T) {
	items := []any{
		project("acme"), environment("acme", "staging"), environment("acme", "production"), component("acme", "api"),
		instance("acme", "staging", "api", spec.InstanceStatus{Digest: "sha256:" + strings.Repeat("a", 64)}),
		instance("acme", "production", "api", spec.InstanceStatus{}),
		spec.Secret{Name: "x", Project: "acme", Environment: "staging", Data: map[string][]byte{"k": []byte("v")}},
	}
	s := newTestServer(t, alice, nil, items...)
	before := s.state.snapshot()

	h := api.New(nil, nil)
	for _, rt := range api.RouteSummaries(h) {
		method, path, _ := strings.Cut(rt.Pattern, " ")
		path = strings.NewReplacer(
			"{project}", "acme",
			"{env}", "staging",
			"{component}", "api",
			"{instance}", "api",
			"{kind}", "component",
			"{name}", "x",
			"{key}", "K",
			"{plugin}", "postgres",
			"{action}", "query",
			"{componentType}", "postgres",
			"{digest}", "sha256:"+strings.Repeat("a", 64),
			"{path...}", "panel.js",
		).Replace(path)
		body := map[string]any{"name": "new", "fromEnvironment": "staging", "data": map[string]string{"k": "v"},
			"server": "s", "username": "u", "password": "p", "release": map[string]string{"type": "track"}}
		rec := s.do(t, method, path, body)
		if rt.Pattern == "GET /api/projects" {
			if rec.Code != http.StatusOK || strings.TrimSpace(rec.Body.String()) != "[]" {
				t.Errorf("%s = %d %s, want an empty list", rt.Pattern, rec.Code, rec.Body.String())
			}
			continue
		}
		if rec.Code != http.StatusForbidden && rec.Code != http.StatusNotFound {
			t.Errorf("%s = %d (%s), want 403 or 404", rt.Pattern, rec.Code, rec.Body.String())
		}
	}
	if after := s.state.snapshot(); after != before {
		t.Fatalf("denied requests changed objects:\nbefore %s\nafter  %s", before, after)
	}
}

func TestProjectsAndEnvironments(t *testing.T) {
	s := newTestServer(t, admin, adminPolicy)

	rec := s.do(t, http.MethodPost, "/api/projects", map[string]any{"name": "Acme", "displayName": "Acme Inc"})
	if rec.Code != http.StatusCreated {
		t.Fatalf("create project = %d %s", rec.Code, rec.Body.String())
	}
	if _, err := s.state.Environments().Get(context.Background(), "acme", "production"); err != nil {
		t.Fatalf("default environment: %v", err)
	}

	rec = s.do(t, http.MethodPost, "/api/projects/acme/environments", map[string]any{"name": "Staging"})
	if rec.Code != http.StatusCreated {
		t.Fatalf("create environment = %d %s", rec.Code, rec.Body.String())
	}
	var envs []api.EnvironmentResponse
	rec = s.do(t, http.MethodGet, "/api/projects/acme/environments", nil)
	_ = json.NewDecoder(rec.Body).Decode(&envs)
	if len(envs) != 2 || envs[0].Name != "production" || envs[1].Name != "staging" {
		t.Fatalf("environments = %+v", envs)
	}

	rec = s.do(t, http.MethodPatch, "/api/projects/acme", map[string]any{
		"variables": []map[string]string{{"name": "LOG_LEVEL", "value": "debug"}},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("patch project = %d %s", rec.Code, rec.Body.String())
	}

	rec = s.do(t, http.MethodDelete, "/api/projects/acme", nil)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("delete project = %d %s", rec.Code, rec.Body.String())
	}
}

func TestCreateRefusesExistingNamespaces(t *testing.T) {
	s := newTestServer(t, admin, adminPolicy,
		takenNamespace("taken"),
		project("acme"),
		takenNamespace("acme-qa"),
	)

	if rec := s.do(t, http.MethodPost, "/api/projects", map[string]any{"name": "taken"}); rec.Code != http.StatusConflict {
		t.Errorf("project over an existing namespace = %d %s", rec.Code, rec.Body.String())
	}
	if rec := s.do(t, http.MethodPost, "/api/projects/acme/environments", map[string]any{"name": "qa"}); rec.Code != http.StatusConflict {
		t.Errorf("environment over an existing namespace = %d %s", rec.Code, rec.Body.String())
	}
}

func TestProjectVisibility(t *testing.T) {
	items := []any{
		project("acme"), project("shop"), project("hidden"),
		environment("shop", "staging"), environment("shop", "production"),
	}
	policy := testPolicy{
		{Subject: "oidc:alice", Action: rbac.ActionComponentsRead, Level: driver.ScopeProject, Project: "acme"},
		{Subject: "oidc:alice", Action: rbac.ActionInstancesRead, Level: driver.ScopeEnvironment, Project: "shop", Environment: "staging"},
	}
	s := newTestServer(t, alice, policy, items...)

	var projects []api.ProjectResponse
	rec := s.do(t, http.MethodGet, "/api/projects", nil)
	_ = json.NewDecoder(rec.Body).Decode(&projects)
	var names []string
	for _, p := range projects {
		names = append(names, p.Name)
	}
	if !slices.Equal(names, []string{"acme", "shop"}) {
		t.Fatalf("visible projects = %v", names)
	}

	var envs []api.EnvironmentResponse
	rec = s.do(t, http.MethodGet, "/api/projects/shop/environments", nil)
	_ = json.NewDecoder(rec.Body).Decode(&envs)
	if len(envs) != 1 || envs[0].Name != "staging" {
		t.Fatalf("environment-only access sees %+v", envs)
	}

	if rec := s.do(t, http.MethodGet, "/api/projects/hidden", nil); rec.Code != http.StatusNotFound {
		t.Fatalf("hidden project = %d", rec.Code)
	}
}

type funcAuthorizer struct {
	driver.Authorizer
	can func(ctx context.Context, perm driver.Permission) (bool, error)
}

func (f funcAuthorizer) Can(ctx context.Context, perm driver.Permission) (bool, error) {
	return f.can(ctx, perm)
}

func TestGetEnvironmentAuthorization(t *testing.T) {
	stageVal := "stage-only-value"
	prodVal := "prod-sensitive-value"
	staging := spec.Environment{
		Name:    "staging",
		Project: "shop",
		Spec: spec.EnvironmentSpec{
			DisplayName: "Staging",
			Variables:   []spec.EnvVar{{Name: "STAGE_FLAG", Value: &stageVal}},
		},
	}
	production := spec.Environment{
		Name:    "production",
		Project: "shop",
		Spec: spec.EnvironmentSpec{
			DisplayName: "Production",
			Variables:   []spec.EnvVar{{Name: "PROD_SECRET_VAR", Value: &prodVal}},
		},
	}
	items := []any{project("shop"), staging, production}

	t.Run("project-level ActionComponentsRead viewer can read any environment", func(t *testing.T) {
		policy := testPolicy{
			{Subject: "oidc:alice", Action: rbac.ActionComponentsRead, Level: driver.ScopeProject, Project: "shop"},
		}
		s := newTestServer(t, alice, policy, items...)

		for _, envName := range []string{"staging", "production"} {
			rec := s.do(t, http.MethodGet, "/api/projects/shop/environments/"+envName, nil)
			if rec.Code != http.StatusOK {
				t.Fatalf("GET %s = %d %s, want 200", envName, rec.Code, rec.Body.String())
			}
			var got api.EnvironmentResponse
			if err := json.NewDecoder(rec.Body).Decode(&got); err != nil {
				t.Fatalf("decode %s: %v", envName, err)
			}
			if got.Name != envName {
				t.Fatalf("got env %q, want %q", got.Name, envName)
			}
		}

		if rec := s.do(t, http.MethodGet, "/api/projects/shop/environments/missing", nil); rec.Code != http.StatusNotFound {
			t.Fatalf("GET missing = %d %s, want 404", rec.Code, rec.Body.String())
		}
	})

	t.Run("environment-scoped viewer can read authorized env but gets 404 on sibling", func(t *testing.T) {
		policy := testPolicy{
			{Subject: "oidc:alice", Action: rbac.ActionInstancesRead, Level: driver.ScopeEnvironment, Project: "shop", Environment: "staging"},
		}
		s := newTestServer(t, alice, policy, items...)

		rec := s.do(t, http.MethodGet, "/api/projects/shop/environments/staging", nil)
		if rec.Code != http.StatusOK {
			t.Fatalf("GET staging = %d %s, want 200", rec.Code, rec.Body.String())
		}
		var got api.EnvironmentResponse
		if err := json.NewDecoder(rec.Body).Decode(&got); err != nil {
			t.Fatalf("decode staging: %v", err)
		}
		if got.Name != "staging" || len(got.Spec.Variables) != 1 || got.Spec.Variables[0].Value == nil || *got.Spec.Variables[0].Value != "stage-only-value" {
			t.Fatalf("staging response = %+v", got)
		}

		prodRec := s.do(t, http.MethodGet, "/api/projects/shop/environments/production", nil)
		if prodRec.Code != http.StatusNotFound {
			t.Fatalf("GET sibling production = %d %s, want 404", prodRec.Code, prodRec.Body.String())
		}
		if strings.Contains(prodRec.Body.String(), "prod-sensitive-value") || strings.Contains(prodRec.Body.String(), "PROD_SECRET_VAR") {
			t.Fatalf("sibling environment leaked variables: %s", prodRec.Body.String())
		}

		missingRec := s.do(t, http.MethodGet, "/api/projects/shop/environments/missing", nil)
		if missingRec.Code != http.StatusNotFound {
			t.Fatalf("GET missing = %d %s, want 404", missingRec.Code, missingRec.Body.String())
		}
		// Unauthorized sibling and non-existent environment return the same 404 shape.
		var prodErr, missingErr struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		}
		if err := json.NewDecoder(prodRec.Body).Decode(&prodErr); err != nil {
			t.Fatalf("decode sibling 404: %v", err)
		}
		if err := json.NewDecoder(missingRec.Body).Decode(&missingErr); err != nil {
			t.Fatalf("decode missing 404: %v", err)
		}
		wantProdMsg := `environment "production" not found in project "shop"`
		wantMissingMsg := `environment "missing" not found in project "shop"`
		if prodErr.Code != "NOT_FOUND" || prodErr.Message != wantProdMsg {
			t.Fatalf("sibling 404 = %+v, want code=NOT_FOUND message=%q", prodErr, wantProdMsg)
		}
		if missingErr.Code != "NOT_FOUND" || missingErr.Message != wantMissingMsg {
			t.Fatalf("missing 404 = %+v, want code=NOT_FOUND message=%q", missingErr, wantMissingMsg)
		}
	})

	t.Run("unauthorized caller gets 404 without leaking variables", func(t *testing.T) {
		s := newTestServer(t, alice, nil, items...)
		rec := s.do(t, http.MethodGet, "/api/projects/shop/environments/production", nil)
		if rec.Code != http.StatusNotFound {
			t.Fatalf("GET production = %d %s, want 404", rec.Code, rec.Body.String())
		}
		if strings.Contains(rec.Body.String(), "prod-sensitive-value") {
			t.Fatalf("response leaked variables: %s", rec.Body.String())
		}
	})

	t.Run("authorizer errors fail closed", func(t *testing.T) {
		cases := []struct {
			name string
			opt  api.Option
			want int
		}{
			{
				name: "nil authorizer returns 500",
				opt:  api.WithAuthorizer(nil),
				want: http.StatusInternalServerError,
			},
			{
				name: "project check internal error returns 500",
				opt: api.WithAuthorizer(funcAuthorizer{
					can: func(_ context.Context, _ driver.Permission) (bool, error) {
						return false, errSimulatedInternal
					},
				}),
				want: http.StatusInternalServerError,
			},
			{
				name: "environment check internal error returns 500",
				opt: api.WithAuthorizer(funcAuthorizer{
					can: func(_ context.Context, perm driver.Permission) (bool, error) {
						if perm.Action == rbac.ActionComponentsRead {
							return false, nil
						}
						return false, errSimulatedInternal
					},
				}),
				want: http.StatusInternalServerError,
			},
			{
				name: "environment check unauthorized error returns 401",
				opt: api.WithAuthorizer(funcAuthorizer{
					can: func(_ context.Context, perm driver.Permission) (bool, error) {
						if perm.Action == rbac.ActionComponentsRead {
							return false, nil
						}
						return false, driver.ErrUnauthorized
					},
				}),
				want: http.StatusUnauthorized,
			},
		}

		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				s := newTestServerWithOpts(t, alice, nil, []api.Option{tc.opt}, items...)
				rec := s.do(t, http.MethodGet, "/api/projects/shop/environments/production", nil)
				if rec.Code != tc.want {
					t.Fatalf("GET production = %d %s, want %d", rec.Code, rec.Body.String(), tc.want)
				}
				if strings.Contains(rec.Body.String(), "prod-sensitive-value") {
					t.Fatalf("error response leaked variables: %s", rec.Body.String())
				}
			})
		}
	})
}

func TestComponentsAndInstances(t *testing.T) {
	digest := "sha256:" + strings.Repeat("b", 64)
	items := []any{
		project("demo"), environment("demo", "staging"), environment("demo", "production"),
		instance("demo", "staging", "api", spec.InstanceStatus{Digest: digest}),
		instance("demo", "production", "api", spec.InstanceStatus{}),
	}
	s := newTestServer(t, admin, adminPolicy, items...)

	rec := s.do(t, http.MethodPost, "/api/projects/demo/components", map[string]any{
		"name": "API", "port": 8080, "position": map[string]float64{"x": 1, "y": 2},
		"source": map[string]any{"config": map[string]any{"repo": "acme/api", "image": "ghcr.io/acme/api",
			"pullSecret": map[string]string{"name": "ghcr", "scope": "Cluster"}}},
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("create component = %d %s", rec.Code, rec.Body.String())
	}
	comp, err := s.state.Components().Get(context.Background(), "demo", "api")
	if err != nil {
		t.Fatalf("component not created with a short name in the project: %v", err)
	}
	if ps := comp.Spec.Source.Config.PullSecret; ps == nil || ps.Name != "ghcr" || ps.Scope != spec.RegistryScopeCluster {
		t.Fatalf("pullSecret = %+v", ps)
	}

	rec = s.do(t, http.MethodPost, "/api/projects/demo/environments/staging/instances/api/redeploy", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("redeploy = %d %s", rec.Code, rec.Body.String())
	}
	si := getInstance(t, s.state, "demo", "staging", "api")
	if si.Annotations["moonrake.io/resolve-requested"] == "" || si.Annotations["moonrake.io/last-actor"] != spec.AdminUser {
		t.Fatalf("redeploy annotations = %v", si.Annotations)
	}

	rec = s.do(t, http.MethodPost, "/api/projects/demo/environments/production/instances/api/promote", map[string]string{"fromEnvironment": "staging"})
	if rec.Code != http.StatusOK {
		t.Fatalf("promote = %d %s", rec.Code, rec.Body.String())
	}
	prod := getInstance(t, s.state, "demo", "production", "api")
	if prod.Spec.Release == nil || prod.Spec.Release.Type != spec.ReleasePin || prod.Spec.Release.Config.Digest != digest {
		t.Fatalf("promoted release = %+v", prod.Spec.Release)
	}
}

func getInstance(t *testing.T, st driver.State, proj, env, name string) spec.Instance {
	t.Helper()
	inst, err := st.Instances().Get(context.Background(), proj, env, name)
	if err != nil {
		t.Fatal(err)
	}
	return inst
}

// A deployer may deploy, promote and scale, and nothing else.
func TestDeployerPermissions(t *testing.T) {
	digest := "sha256:" + strings.Repeat("c", 64)
	items := []any{
		project("demo"), environment("demo", "staging"), environment("demo", "production"), component("demo", "api"),
		instance("demo", "staging", "api", spec.InstanceStatus{Digest: digest}),
		instance("demo", "production", "api", spec.InstanceStatus{}),
	}
	deployer := testPolicy{
		{Subject: "oidc:alice", Action: rbac.ActionInstancesRead},
		{Subject: "oidc:alice", Action: rbac.ActionComponentsRead},
		{Subject: "oidc:alice", Action: rbac.ActionInstancesDeploy},
		{Subject: "oidc:alice", Action: rbac.ActionInstancesScale},
	}
	s := newTestServer(t, alice, deployer, items...)
	base := "/api/projects/demo/environments/production/instances/api"

	for _, tc := range []struct {
		name   string
		method string
		path   string
		body   any
		want   int
	}{
		{"redeploy", http.MethodPost, base + "/redeploy", nil, http.StatusOK},
		{"promote", http.MethodPost, base + "/promote", map[string]string{"fromEnvironment": "staging"}, http.StatusOK},
		{"pin a release", http.MethodPatch, base, map[string]any{"release": map[string]string{"type": "track"}}, http.StatusOK},
		{"scale", http.MethodPatch, base, map[string]any{"replicas": 3}, http.StatusOK},
		{"edit env", http.MethodPatch, base, map[string]any{"env": []map[string]string{{"name": "A", "value": "b"}}}, http.StatusForbidden},
		{"edit domains", http.MethodPatch, base, map[string]any{"domains": []string{"a.example.com"}}, http.StatusForbidden},
		{"edit the component", http.MethodPatch, "/api/projects/demo/components/api", map[string]any{"port": 9090}, http.StatusForbidden},
		{"delete the component", http.MethodDelete, "/api/projects/demo/components/api", nil, http.StatusForbidden},
		{"write a secret", http.MethodPut, "/api/projects/demo/environments/production/secrets", map[string]any{"data": map[string]string{"K": "v"}}, http.StatusForbidden},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if rec := s.do(t, tc.method, tc.path, tc.body); rec.Code != tc.want {
				t.Fatalf("%s %s = %d %s, want %d", tc.method, tc.path, rec.Code, rec.Body.String(), tc.want)
			}
		})
	}
	if actor := getInstance(t, s.state, "demo", "production", "api").Annotations["moonrake.io/last-actor"]; actor != "oidc:alice" {
		t.Fatalf("last actor = %q", actor)
	}
}

func TestCapabilities(t *testing.T) {
	policy := testPolicy{
		{Subject: "oidc:alice", Action: rbac.ActionComponentsRead, Level: driver.ScopeProject, Project: "demo"},
		{Subject: "oidc:alice", Action: rbac.ActionInstancesDeploy, Level: driver.ScopeEnvironment, Project: "demo", Environment: "staging"},
	}
	s := newTestServer(t, alice, policy, project("demo"), environment("demo", "staging"))
	var caps map[string]bool
	rec := s.do(t, http.MethodGet, "/api/projects/demo/capabilities?environment=staging", nil)
	if err := json.NewDecoder(rec.Body).Decode(&caps); err != nil {
		t.Fatalf("decode %s: %v", rec.Body.String(), err)
	}
	if !caps["instances.deploy"] || caps["instances.update"] || caps["components.create"] || caps["project.delete"] {
		t.Fatalf("capabilities = %v", caps)
	}
}

func TestRegistries(t *testing.T) {
	shared := func(name string, projects ...string) spec.Registry {
		return spec.Registry{
			Name:             name,
			Scope:            spec.RegistryScopeCluster,
			Server:           "ghcr.io",
			Username:         "u",
			AllowedProjects:  projects,
			DockerConfigJSON: buildDockerConfigJSON("ghcr.io", "u", "p"),
		}
	}
	s := newTestServer(t, admin, adminPolicy, project("demo"), shared("everyone"), shared("only-demo", "demo"), shared("only-shop", "shop"))

	rec := s.do(t, http.MethodPost, "/api/registries", map[string]any{
		"name": "ghcr-pull", "server": "ghcr.io", "username": "octocat", "password": "super-secret-token", "projects": []string{"demo"},
	})
	if rec.Code != http.StatusCreated || strings.Contains(rec.Body.String(), "super-secret-token") {
		t.Fatalf("create shared registry = %d %s", rec.Code, rec.Body.String())
	}
	rec = s.do(t, http.MethodGet, "/api/registries", nil)
	if strings.Contains(rec.Body.String(), "super-secret-token") || !strings.Contains(rec.Body.String(), `"projects":["demo"]`) {
		t.Fatalf("list shared registries = %s", rec.Body.String())
	}

	rec = s.do(t, http.MethodPost, "/api/projects/demo/registries", map[string]any{
		"name": "own", "server": "registry.example.com", "username": "u", "password": "pw",
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("create project registry = %d %s", rec.Code, rec.Body.String())
	}

	var available []api.AvailableRegistry
	rec = s.do(t, http.MethodGet, "/api/projects/demo/registries/available", nil)
	_ = json.NewDecoder(rec.Body).Decode(&available)
	var got []string
	for _, a := range available {
		got = append(got, fmt.Sprintf("%s/%s", a.Scope, a.Name))
	}
	want := []string{"Project/own", "Cluster/everyone", "Cluster/ghcr-pull", "Cluster/only-demo"}
	if !slices.Equal(got, want) {
		t.Fatalf("available registries = %v, want %v", got, want)
	}
}

func TestScopedSecretsMaskValuesAndClientSealing(t *testing.T) {
	s := newTestServer(t, admin, adminPolicy, project("demo"), environment("demo", "production"))

	// Fetch active public key for client-side zero-knowledge sealing.
	pubRec := s.do(t, http.MethodGet, "/api/secrets/public-key?project=demo&env=production", nil)
	if pubRec.Code != http.StatusOK {
		t.Fatalf("get public key = %d %s", pubRec.Code, pubRec.Body.String())
	}
	var pubResp api.SecretPublicKeyResponse
	if err := json.NewDecoder(pubRec.Body).Decode(&pubResp); err != nil || !pubResp.Supported || pubResp.Key == nil {
		t.Fatalf("unexpected public key response: %+v, err=%v", pubResp, err)
	}

	// Project secret (direct save, plaintext fallback sealed on ingress).
	projBase := "/api/projects/demo/secrets"
	rec := s.do(t, http.MethodPut, projBase, map[string]any{"data": map[string]string{"STRIPE_KEY": "proj-secret"}})
	if rec.Code != http.StatusOK || strings.Contains(rec.Body.String(), "proj-secret") {
		t.Fatalf("upsert project secret = %d %s", rec.Code, rec.Body.String())
	}

	// Environment secret overriding STRIPE_KEY via pre-sealed ciphertext.
	envBase := "/api/projects/demo/environments/production/secrets"
	rec = s.do(t, http.MethodPut, envBase, map[string]any{"data": map[string]string{"STRIPE_KEY": "shhh-very-secret", "API_KEY": "val"}})
	if rec.Code != http.StatusOK || strings.Contains(rec.Body.String(), "shhh-very-secret") {
		t.Fatalf("upsert env secret = %d %s", rec.Code, rec.Body.String())
	}

	var envKeys []api.SecretKeyResponse
	rec = s.do(t, http.MethodGet, envBase, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("list env secrets = %d %s", rec.Code, rec.Body.String())
	}
	_ = json.NewDecoder(rec.Body).Decode(&envKeys)
	if len(envKeys) != 2 || envKeys[0].Key != "API_KEY" || envKeys[1].Key != "STRIPE_KEY" || !envKeys[1].OverridesProject {
		t.Fatalf("env secrets = %+v", envKeys)
	}

	// Instance secret CRUD.
	instBase := "/api/projects/demo/environments/production/instances/api/secrets"
	rec = s.do(t, http.MethodPut, instBase, map[string]any{"data": map[string]string{"WORKER_TOKEN": "inst-secret"}})
	if rec.Code != http.StatusOK || strings.Contains(rec.Body.String(), "inst-secret") {
		t.Fatalf("upsert instance secret = %d %s", rec.Code, rec.Body.String())
	}
	if rec := s.do(t, http.MethodDelete, instBase+"/WORKER_TOKEN", nil); rec.Code != http.StatusNoContent {
		t.Fatalf("delete instance secret = %d", rec.Code)
	}
}

func TestStatusSSEInitialSnapshot(t *testing.T) {
	items := []any{
		project("demo"), environment("demo", "production"),
		instance("demo", "production", "api", spec.InstanceStatus{Phase: spec.PhaseRunning, ReadyReplicas: 2}),
	}
	s := newTestServer(t, admin, adminPolicy, items...)
	srv := httptest.NewServer(s.mux)
	defer srv.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL+"/api/sse/projects/demo/environments/production/status", nil)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("sse request: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("sse status = %d", resp.StatusCode)
	}
	line, err := bufio.NewReader(resp.Body).ReadString('\n')
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	payload, ok := strings.CutPrefix(strings.TrimSpace(line), "data: ")
	if !ok {
		t.Fatalf("first line = %q", line)
	}
	var statuses map[string]spec.InstanceStatus
	if err := json.Unmarshal([]byte(payload), &statuses); err != nil {
		t.Fatal(err)
	}
	if statuses["api"].Phase != spec.PhaseRunning || statuses["api"].ReadyReplicas != 2 {
		t.Fatalf("statuses = %+v", statuses)
	}
}

// Every mutating endpoint and sensitive read must propagate the signed-in user
// identity to driver.State and driver.Runtime.
func TestWritesAndSensitiveReadsRunAsSignedInUser(t *testing.T) {
	aliceAdmin := spec.Identity{
		User:   "oidc:alice",
		Groups: []string{spec.GroupAdmins, spec.GroupAuthenticated},
		Method: "oidc",
	}
	digest := "sha256:" + strings.Repeat("d", 64)
	items := []any{
		project("demo"),
		environment("demo", "staging"),
		environment("demo", "production"),
		component("demo", "api"),
		instance("demo", "staging", "api", spec.InstanceStatus{Digest: digest}),
		instance("demo", "production", "api", spec.InstanceStatus{Phase: spec.PhaseRunning}),
	}
	s := newTestServer(t, aliceAdmin, adminPolicy, items...)

	assertOp := func(t *testing.T, op, kind string) {
		t.Helper()
		if !s.rec.has(aliceAdmin.User, op, kind) {
			t.Fatalf("expected user %q to execute %s %s, recorded = %+v", aliceAdmin.User, op, kind, s.rec.snapshot())
		}
	}

	t.Run("create project and default environment", func(t *testing.T) {
		s.rec.reset()
		rec := s.do(t, http.MethodPost, "/api/projects", map[string]any{"name": "acme"})
		if rec.Code != http.StatusCreated {
			t.Fatalf("create project = %d %s", rec.Code, rec.Body.String())
		}
		assertOp(t, "create", "project")
		assertOp(t, "create", "environment")
	})

	t.Run("patch and delete project", func(t *testing.T) {
		s.rec.reset()
		if rec := s.do(t, http.MethodPatch, "/api/projects/acme", map[string]any{"displayName": "Acme"}); rec.Code != http.StatusOK {
			t.Fatalf("patch project = %d %s", rec.Code, rec.Body.String())
		}
		assertOp(t, "update", "project")

		s.rec.reset()
		if rec := s.do(t, http.MethodDelete, "/api/projects/acme", nil); rec.Code != http.StatusNoContent {
			t.Fatalf("delete project = %d %s", rec.Code, rec.Body.String())
		}
		assertOp(t, "delete", "project")
	})

	t.Run("create patch and delete environment", func(t *testing.T) {
		s.rec.reset()
		if rec := s.do(t, http.MethodPost, "/api/projects/demo/environments", map[string]any{"name": "qa"}); rec.Code != http.StatusCreated {
			t.Fatalf("create env = %d %s", rec.Code, rec.Body.String())
		}
		assertOp(t, "create", "environment")

		s.rec.reset()
		if rec := s.do(t, http.MethodPatch, "/api/projects/demo/environments/qa", map[string]any{"displayName": "QA"}); rec.Code != http.StatusOK {
			t.Fatalf("patch env = %d %s", rec.Code, rec.Body.String())
		}
		assertOp(t, "update", "environment")

		s.rec.reset()
		if rec := s.do(t, http.MethodDelete, "/api/projects/demo/environments/qa", nil); rec.Code != http.StatusNoContent {
			t.Fatalf("delete env = %d %s", rec.Code, rec.Body.String())
		}
		assertOp(t, "delete", "environment")
	})

	t.Run("create patch and delete component", func(t *testing.T) {
		s.rec.reset()
		if rec := s.do(t, http.MethodPost, "/api/projects/demo/components", map[string]any{"name": "web", "port": 3000}); rec.Code != http.StatusCreated {
			t.Fatalf("create component = %d %s", rec.Code, rec.Body.String())
		}
		assertOp(t, "create", "component")

		s.rec.reset()
		if rec := s.do(t, http.MethodPatch, "/api/projects/demo/components/web", map[string]any{"port": 8080}); rec.Code != http.StatusOK {
			t.Fatalf("patch component = %d %s", rec.Code, rec.Body.String())
		}
		assertOp(t, "update", "component")

		s.rec.reset()
		if rec := s.do(t, http.MethodDelete, "/api/projects/demo/components/web", nil); rec.Code != http.StatusNoContent {
			t.Fatalf("delete component = %d %s", rec.Code, rec.Body.String())
		}
		assertOp(t, "delete", "component")
	})

	t.Run("list get patch redeploy and promote instance", func(t *testing.T) {
		envBase := "/api/projects/demo/environments/production/instances"
		base := envBase + "/api"

		s.rec.reset()
		if rec := s.do(t, http.MethodGet, envBase, nil); rec.Code != http.StatusOK {
			t.Fatalf("list instances = %d %s", rec.Code, rec.Body.String())
		}
		assertOp(t, "list", "instance")

		s.rec.reset()
		if rec := s.do(t, http.MethodGet, base, nil); rec.Code != http.StatusOK {
			t.Fatalf("get instance = %d %s", rec.Code, rec.Body.String())
		}
		assertOp(t, "get", "instance")

		s.rec.reset()
		if rec := s.do(t, http.MethodPatch, base, map[string]any{"replicas": 2}); rec.Code != http.StatusOK {
			t.Fatalf("patch instance = %d %s", rec.Code, rec.Body.String())
		}
		assertOp(t, "update", "instance")

		s.rec.reset()
		if rec := s.do(t, http.MethodPost, base+"/redeploy", nil); rec.Code != http.StatusOK {
			t.Fatalf("redeploy instance = %d %s", rec.Code, rec.Body.String())
		}
		assertOp(t, "update", "instance")

		s.rec.reset()
		if rec := s.do(t, http.MethodPost, base+"/promote", map[string]string{"fromEnvironment": "staging"}); rec.Code != http.StatusOK {
			t.Fatalf("promote instance = %d %s", rec.Code, rec.Body.String())
		}
		assertOp(t, "update", "instance")
	})

	t.Run("env secrets upsert list delete", func(t *testing.T) {
		base := "/api/projects/demo/environments/production/secrets"

		s.rec.reset()
		if rec := s.do(t, http.MethodPut, base, map[string]any{"data": map[string]string{"K": "v1"}}); rec.Code != http.StatusOK {
			t.Fatalf("upsert secret = %d %s", rec.Code, rec.Body.String())
		}
		assertOp(t, "update", "secret")

		s.rec.reset()
		if rec := s.do(t, http.MethodGet, base, nil); rec.Code != http.StatusOK {
			t.Fatalf("list secrets = %d %s", rec.Code, rec.Body.String())
		}
		assertOp(t, "list", "secret")

		s.rec.reset()
		if rec := s.do(t, http.MethodDelete, base+"/K", nil); rec.Code != http.StatusNoContent {
			t.Fatalf("delete secret = %d %s", rec.Code, rec.Body.String())
		}
		assertOp(t, "delete", "secret")
	})

	t.Run("project and shared registries CRUD and list", func(t *testing.T) {
		for _, tc := range []struct {
			name string
			base string
		}{
			{"project", "/api/projects/demo/registries"},
			{"shared", "/api/registries"},
		} {
			s.rec.reset()
			if rec := s.do(t, http.MethodPost, tc.base, map[string]any{
				"name": "reg", "server": "ghcr.io", "username": "u", "password": "p",
			}); rec.Code != http.StatusCreated {
				t.Fatalf("%s create registry = %d %s", tc.name, rec.Code, rec.Body.String())
			}
			assertOp(t, "create", "registry")

			s.rec.reset()
			if rec := s.do(t, http.MethodGet, tc.base, nil); rec.Code != http.StatusOK {
				t.Fatalf("%s list registries = %d %s", tc.name, rec.Code, rec.Body.String())
			}
			assertOp(t, "list", "registry")

			s.rec.reset()
			if rec := s.do(t, http.MethodDelete, tc.base+"/reg", nil); rec.Code != http.StatusNoContent {
				t.Fatalf("%s delete registry = %d %s", tc.name, rec.Code, rec.Body.String())
			}
			assertOp(t, "delete", "registry")
		}
	})

	t.Run("logs and events read via runtime with caller identity", func(t *testing.T) {
		s.rec.reset()
		if rec := s.do(t, http.MethodGet, "/api/projects/demo/environments/production/components/api/logs", nil); rec.Code != http.StatusOK {
			t.Fatalf("logs = %d %s", rec.Code, rec.Body.String())
		}
		assertOp(t, "list", "logs")

		s.rec.reset()
		if rec := s.do(t, http.MethodGet, "/api/projects/demo/environments/production/components/api/events", nil); rec.Code != http.StatusOK {
			t.Fatalf("events = %d %s", rec.Code, rec.Body.String())
		}
		assertOp(t, "list", "events")
	})

	t.Run("sse status and events watch with caller identity", func(t *testing.T) {
		s.rt.eventStream = []spec.Event{{
			ID:       "ev-1",
			Kind:     spec.EventReplicaStarted,
			Category: spec.EventCategoryReplica,
			Severity: spec.EventSeverityInfo,
			Title:    "Started",
			Message:  "Started container",
			Replica:  "api-0",
		}}
		srv := httptest.NewServer(s.mux)
		defer srv.Close()

		s.rec.reset()
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		req, _ := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL+"/api/sse/projects/demo/environments/production/status", nil)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			cancel()
			t.Fatalf("status sse: %v", err)
		}
		_, _ = bufio.NewReader(resp.Body).ReadString('\n')
		_ = resp.Body.Close()
		cancel()
		assertOp(t, "list", "instance")
		assertOp(t, "watch", "instance")

		s.rec.reset()
		ctx2, cancel2 := context.WithTimeout(context.Background(), 2*time.Second)
		req2, _ := http.NewRequestWithContext(ctx2, http.MethodGet, srv.URL+"/api/sse/projects/demo/environments/production/components/api/events", nil)
		resp2, err := http.DefaultClient.Do(req2)
		if err != nil {
			cancel2()
			t.Fatalf("events sse: %v", err)
		}
		_, _ = bufio.NewReader(resp2.Body).ReadString('\n')
		_ = resp2.Body.Close()
		cancel2()
		assertOp(t, "watch", "events")
	})
}

func TestAvailableRegistriesForViewerWithoutSecretRBAC(t *testing.T) {
	projectReg := spec.Registry{
		Name:             "proj-reg",
		Scope:            spec.RegistryScopeProject,
		Project:          "demo",
		Server:           "registry.internal",
		Username:         "u",
		DockerConfigJSON: buildDockerConfigJSON("registry.internal", "u", "secret"),
	}
	sharedReg := spec.Registry{
		Name:             "ghcr",
		Scope:            spec.RegistryScopeCluster,
		Server:           "ghcr.io",
		Username:         "u",
		DockerConfigJSON: buildDockerConfigJSON("ghcr.io", "u", "secret"),
	}
	viewerPolicy := testPolicy{
		{Subject: "oidc:alice", Action: rbac.ActionComponentsRead, Level: driver.ScopeProject, Project: "demo"},
	}
	s := newTestServer(t, alice, viewerPolicy, project("demo"), projectReg, sharedReg)

	rec := s.do(t, http.MethodGet, "/api/projects/demo/registries/available", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("available registries for viewer = %d %s", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), "secret") {
		t.Fatalf("response leaked credentials: %s", rec.Body.String())
	}
	var got []api.AvailableRegistry
	if err := json.NewDecoder(rec.Body).Decode(&got); err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 || got[0].Name != "ghcr" || got[0].Scope != spec.RegistryScopeCluster {
		t.Fatalf("viewer available registries = %+v, want only shared ghcr", got)
	}
	if len(s.rec.snapshot()) != 0 {
		t.Fatalf("viewer without secrets RBAC should not have called user-attributed registry list: %+v", s.rec.snapshot())
	}
}

func TestSystemIdentityRejectedBeforeStateWrite(t *testing.T) {
	systemUser := spec.Identity{User: "system:admin", Groups: []string{spec.GroupAdmins}, Method: "oidc"}
	s := newTestServer(t, systemUser, adminPolicy, project("demo"))

	rec := s.do(t, http.MethodPost, "/api/projects/demo/components", map[string]any{"name": "api", "port": 8080})
	if rec.Code != http.StatusForbidden {
		t.Fatalf("system user write = %d %s, want 403", rec.Code, rec.Body.String())
	}
	if len(s.rec.snapshot()) != 0 {
		t.Fatalf("system user executed ops: %+v", s.rec.snapshot())
	}
}

func TestDriverErrorMapping(t *testing.T) {
	cases := []struct {
		name string
		err  error
		want int
	}{
		{
			name: "driver ErrForbidden returns 403",
			err:  fmt.Errorf("%w: user cannot create component", driver.ErrForbidden),
			want: http.StatusForbidden,
		},
		{
			name: "unmapped internal error returns 500",
			err:  errSimulatedInternal,
			want: http.StatusInternalServerError,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			s := newTestServer(t, admin, adminPolicy, project("demo"))
			s.state.failCreate["component"] = tc.err

			rec := s.do(t, http.MethodPost, "/api/projects/demo/components", map[string]any{"name": "api", "port": 8080})
			if rec.Code != tc.want {
				t.Fatalf("status = %d (%s), want %d", rec.Code, rec.Body.String(), tc.want)
			}
		})
	}
}
