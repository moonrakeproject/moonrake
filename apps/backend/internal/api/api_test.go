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
	"sync"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	rbacv1 "k8s.io/api/rbac/v1"
	k8serrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/watch"
	k8sfake "k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"

	moonrakev1alpha1 "github.com/moonrakeproject/moonrake/apps/operator/api/v1alpha1"

	"github.com/moonrakeproject/moonrake/apps/backend/internal/api"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/authz"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/authz/authztest"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/kube"
)

var (
	admin = authz.Identity{User: authz.AdminUser, Groups: []string{authz.GroupAdmins, authz.GroupAuthenticated}, Method: "admin"}
	alice = authz.Identity{User: "oidc:alice", Groups: []string{authz.GroupAuthenticated}, Method: "oidc"}

	// adminPolicy is what the moonrake-admin ClusterRole bound to moonrake:admins
	// allows.
	adminPolicy = authztest.Policy{{Subject: authz.GroupAdmins, Verb: authztest.Any, Group: authztest.Any,
		Resource: authztest.Any, Subresource: authztest.Any, Namespace: authztest.Any}}
)

type recordedOp struct {
	User   string
	Groups []string
	Op     string
	Kind   string
}

type opRecorder struct {
	mu  sync.Mutex
	ops []recordedOp
}

func (r *opRecorder) add(id authz.Identity, op, kind string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.ops = append(r.ops, recordedOp{User: id.User, Groups: slices.Clone(id.Groups), Op: op, Kind: kind})
}

func (r *opRecorder) reset() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.ops = nil
}

func (r *opRecorder) snapshot() []recordedOp {
	r.mu.Lock()
	defer r.mu.Unlock()
	return slices.Clone(r.ops)
}

func (r *opRecorder) has(user, op, kind string) bool {
	for _, o := range r.snapshot() {
		if o.User == user && o.Op == op && o.Kind == kind {
			return true
		}
	}
	return false
}

type recordingClient struct {
	client.WithWatch
	id  authz.Identity
	rec *opRecorder
}

func typeName(obj any) string {
	return strings.TrimPrefix(fmt.Sprintf("%T", obj), "*")
}

func (c *recordingClient) Get(ctx context.Context, key client.ObjectKey, obj client.Object, opts ...client.GetOption) error {
	c.rec.add(c.id, "get", typeName(obj))
	return c.WithWatch.Get(ctx, key, obj, opts...)
}

func (c *recordingClient) List(ctx context.Context, list client.ObjectList, opts ...client.ListOption) error {
	c.rec.add(c.id, "list", typeName(list))
	return c.WithWatch.List(ctx, list, opts...)
}

func (c *recordingClient) Create(ctx context.Context, obj client.Object, opts ...client.CreateOption) error {
	c.rec.add(c.id, "create", typeName(obj))
	return c.WithWatch.Create(ctx, obj, opts...)
}

func (c *recordingClient) Update(ctx context.Context, obj client.Object, opts ...client.UpdateOption) error {
	c.rec.add(c.id, "update", typeName(obj))
	return c.WithWatch.Update(ctx, obj, opts...)
}

func (c *recordingClient) Patch(ctx context.Context, obj client.Object, patch client.Patch, opts ...client.PatchOption) error {
	c.rec.add(c.id, "patch", typeName(obj))
	return c.WithWatch.Patch(ctx, obj, patch, opts...)
}

func (c *recordingClient) Delete(ctx context.Context, obj client.Object, opts ...client.DeleteOption) error {
	c.rec.add(c.id, "delete", typeName(obj))
	return c.WithWatch.Delete(ctx, obj, opts...)
}

func (c *recordingClient) Watch(ctx context.Context, list client.ObjectList, opts ...client.ListOption) (watch.Interface, error) {
	c.rec.add(c.id, "watch", typeName(list))
	return c.WithWatch.Watch(ctx, list, opts...)
}

type testServer struct {
	mux *http.ServeMux
	cl  client.WithWatch
	cs  *k8sfake.Clientset
	rec *opRecorder
}

// newTestServer serves the API as id, with RBAC answered from policy.
func newTestServer(t *testing.T, id authz.Identity, policy authztest.Policy, objs ...client.Object) *testServer {
	return newTestServerWithOpts(t, id, policy, nil, objs...)
}

func newTestServerWithOpts(t *testing.T, id authz.Identity, policy authztest.Policy, opts []api.Option, objs ...client.Object) *testServer {
	t.Helper()
	cl := fake.NewClientBuilder().WithScheme(kube.NewScheme()).WithObjects(objs...).
		WithStatusSubresource(
			&moonrakev1alpha1.Project{},
			&moonrakev1alpha1.Environment{},
			&moonrakev1alpha1.Service{},
			&moonrakev1alpha1.ServiceInstance{},
			&moonrakev1alpha1.Plugin{},
		).
		Build()
	cs := k8sfake.NewClientset()
	authztest.Install(cs, policy)
	rec := &opRecorder{}

	users := kube.UserClientFunc(func(_ context.Context, uid authz.Identity) (*kube.UserClient, error) {
		if err := kube.ValidateIdentity(uid); err != nil {
			return nil, err
		}
		perUserCS := k8sfake.NewClientset()
		perUserCS.PrependReactor("*", "*", func(action k8stesting.Action) (bool, runtime.Object, error) {
			rec.add(uid, action.GetVerb(), action.GetResource().Resource)
			return false, nil, nil
		})
		perUserCS.PrependWatchReactor("*", func(action k8stesting.Action) (bool, watch.Interface, error) {
			rec.add(uid, "watch", action.GetResource().Resource)
			return false, nil, nil
		})
		return &kube.UserClient{
			Client:    &recordingClient{WithWatch: cl, id: uid, rec: rec},
			Clientset: perUserCS,
		}, nil
	})

	mux := http.NewServeMux()
	as := func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			next.ServeHTTP(w, r.WithContext(authz.WithIdentity(r.Context(), id)))
		})
	}
	api.New(cl, users, authz.NewSAR(cs, 0), "moonrake", opts...).Register(mux, as)
	return &testServer{mux: mux, cl: cl, cs: cs, rec: rec}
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

func project(name string) *moonrakev1alpha1.Project {
	return &moonrakev1alpha1.Project{ObjectMeta: metav1.ObjectMeta{Name: name}}
}

func environment(project, name string) *moonrakev1alpha1.Environment {
	return &moonrakev1alpha1.Environment{ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: project}}
}

func namespace(name string, labels map[string]string) *corev1.Namespace {
	return &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: name, Labels: labels}}
}

func instance(project, env, service string, status moonrakev1alpha1.ServiceInstanceStatus) *moonrakev1alpha1.ServiceInstance {
	return &moonrakev1alpha1.ServiceInstance{
		ObjectMeta: metav1.ObjectMeta{Name: service, Namespace: moonrakev1alpha1.EnvironmentNamespace(project, env)},
		Spec:       moonrakev1alpha1.ServiceInstanceSpec{Service: service, Release: moonrakev1alpha1.Release{Type: moonrakev1alpha1.ReleaseTrack}},
		Status:     status,
	}
}

func service(project, name string) *moonrakev1alpha1.Service {
	return &moonrakev1alpha1.Service{
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: project},
		Spec: moonrakev1alpha1.ServiceSpec{
			Source: moonrakev1alpha1.Source{Type: moonrakev1alpha1.SourceGitHub, Config: moonrakev1alpha1.SourceConfig{Repo: "acme/api", Image: "ghcr.io/acme/api"}},
			Port:   8080,
		},
	}
}

// Every route must declare what it needs; only the project list may rely on
// filtering instead.
func TestEveryRouteIsAuthorized(t *testing.T) {
	h := api.New(nil, nil, nil, "moonrake")
	for _, rt := range api.RouteSummaries(h) {
		if !rt.Authorized && rt.Pattern != "GET /api/projects" {
			t.Errorf("%s has no rules and no project-viewer check", rt.Pattern)
		}
	}
}

// With no permissions, every route refuses and nothing changes.
func TestDeniedRoutesDoNotMutate(t *testing.T) {
	objs := []client.Object{
		project("acme"), environment("acme", "staging"), environment("acme", "production"), service("acme", "api"),
		instance("acme", "staging", "api", moonrakev1alpha1.ServiceInstanceStatus{Digest: "sha256:" + strings.Repeat("a", 64)}),
		instance("acme", "production", "api", moonrakev1alpha1.ServiceInstanceStatus{}),
		&corev1.Secret{ObjectMeta: metav1.ObjectMeta{Name: "x", Namespace: "acme-staging"}, Type: corev1.SecretTypeOpaque},
	}
	s := newTestServer(t, alice, nil, objs...)
	before := snapshot(t, s.cl)

	h := api.New(nil, nil, nil, "moonrake")
	for _, rt := range api.RouteSummaries(h) {
		method, path, _ := strings.Cut(rt.Pattern, " ")
		path = strings.NewReplacer(
			"{project}", "acme",
			"{env}", "staging",
			"{service}", "api",
			"{name}", "x",
			"{plugin}", "postgres",
			"{action}", "query",
			"{serviceType}", "postgres",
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
	if after := snapshot(t, s.cl); after != before {
		t.Fatalf("denied requests changed objects:\nbefore %s\nafter  %s", before, after)
	}
}

func snapshot(t *testing.T, cl client.Client) string {
	t.Helper()
	ctx := context.Background()
	var b strings.Builder
	lists := []client.ObjectList{
		&moonrakev1alpha1.ProjectList{}, &moonrakev1alpha1.EnvironmentList{}, &moonrakev1alpha1.ServiceList{},
		&moonrakev1alpha1.ServiceInstanceList{}, &moonrakev1alpha1.PluginList{}, &corev1.SecretList{},
		&rbacv1.ClusterRoleBindingList{}, &rbacv1.RoleBindingList{}, &rbacv1.RoleList{},
	}
	for _, l := range lists {
		if err := cl.List(ctx, l); err != nil {
			t.Fatal(err)
		}
		data, _ := json.Marshal(l)
		b.Write(data)
	}
	return b.String()
}

func TestProjectsAndEnvironments(t *testing.T) {
	s := newTestServer(t, admin, adminPolicy)

	// The operator creates the project namespace; stand in for it.
	go func() {
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			var p moonrakev1alpha1.Project
			if s.cl.Get(context.Background(), client.ObjectKey{Name: "acme"}, &p) == nil {
				_ = s.cl.Create(context.Background(), namespace("acme", map[string]string{moonrakev1alpha1.LabelProject: "acme"}))
				return
			}
			time.Sleep(20 * time.Millisecond)
		}
	}()

	rec := s.do(t, http.MethodPost, "/api/projects", map[string]any{"name": "Acme", "displayName": "Acme Inc"})
	if rec.Code != http.StatusCreated {
		t.Fatalf("create project = %d %s", rec.Code, rec.Body.String())
	}
	var prod moonrakev1alpha1.Environment
	if err := s.cl.Get(context.Background(), client.ObjectKey{Namespace: "acme", Name: "production"}, &prod); err != nil {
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
	s := newTestServer(t, admin, adminPolicy, namespace("taken", nil), project("acme"),
		namespace("acme", map[string]string{moonrakev1alpha1.LabelProject: "acme"}), namespace("acme-qa", nil))

	if rec := s.do(t, http.MethodPost, "/api/projects", map[string]any{"name": "taken"}); rec.Code != http.StatusConflict {
		t.Errorf("project over an existing namespace = %d %s", rec.Code, rec.Body.String())
	}
	if rec := s.do(t, http.MethodPost, "/api/projects/acme/environments", map[string]any{"name": "qa"}); rec.Code != http.StatusConflict {
		t.Errorf("environment over an existing namespace = %d %s", rec.Code, rec.Body.String())
	}
}

func TestProjectVisibility(t *testing.T) {
	objs := []client.Object{
		project("acme"), project("shop"), project("hidden"),
		environment("shop", "staging"), environment("shop", "production"),
	}
	policy := authztest.Policy{
		{Subject: "oidc:alice", Verb: "list", Group: "moonrake.io", Resource: "services", Namespace: "acme"},
		{Subject: "oidc:alice", Verb: "list", Group: "moonrake.io", Resource: "serviceinstances", Namespace: "shop-staging"},
	}
	s := newTestServer(t, alice, policy, objs...)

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

func TestServicesAndInstances(t *testing.T) {
	digest := "sha256:" + strings.Repeat("b", 64)
	objs := []client.Object{
		project("demo"), environment("demo", "staging"), environment("demo", "production"),
		instance("demo", "staging", "api", moonrakev1alpha1.ServiceInstanceStatus{Digest: digest}),
		instance("demo", "production", "api", moonrakev1alpha1.ServiceInstanceStatus{}),
	}
	s := newTestServer(t, admin, adminPolicy, objs...)

	rec := s.do(t, http.MethodPost, "/api/projects/demo/services", map[string]any{
		"name": "API", "port": 8080, "position": map[string]float64{"x": 1, "y": 2},
		"source": map[string]any{"config": map[string]any{"repo": "acme/api", "image": "ghcr.io/acme/api",
			"pullSecret": map[string]string{"name": "ghcr", "scope": "Cluster"}}},
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("create service = %d %s", rec.Code, rec.Body.String())
	}
	var svc moonrakev1alpha1.Service
	if err := s.cl.Get(context.Background(), client.ObjectKey{Namespace: "demo", Name: "api"}, &svc); err != nil {
		t.Fatalf("service not created with a short name in the project namespace: %v", err)
	}
	if ps := svc.Spec.Source.Config.PullSecret; ps == nil || ps.Name != "ghcr" || ps.Scope != moonrakev1alpha1.RegistryCluster {
		t.Fatalf("pullSecret = %+v", ps)
	}

	rec = s.do(t, http.MethodPost, "/api/projects/demo/environments/staging/instances/api/redeploy", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("redeploy = %d %s", rec.Code, rec.Body.String())
	}
	si := getInstance(t, s.cl, "demo-staging", "api")
	if si.Annotations[moonrakev1alpha1.AnnotationResolveRequested] == "" || si.Annotations[moonrakev1alpha1.AnnotationLastActor] != authz.AdminUser {
		t.Fatalf("redeploy annotations = %v", si.Annotations)
	}

	rec = s.do(t, http.MethodPost, "/api/projects/demo/environments/production/instances/api/promote", map[string]string{"fromEnvironment": "staging"})
	if rec.Code != http.StatusOK {
		t.Fatalf("promote = %d %s", rec.Code, rec.Body.String())
	}
	prod := getInstance(t, s.cl, "demo-production", "api")
	if prod.Spec.Release.Type != moonrakev1alpha1.ReleasePin || prod.Spec.Release.Config.Digest != digest {
		t.Fatalf("promoted release = %+v", prod.Spec.Release)
	}
}

func getInstance(t *testing.T, cl client.Client, ns, name string) *moonrakev1alpha1.ServiceInstance {
	t.Helper()
	var si moonrakev1alpha1.ServiceInstance
	if err := cl.Get(context.Background(), client.ObjectKey{Namespace: ns, Name: name}, &si); err != nil {
		t.Fatal(err)
	}
	return &si
}

// A deployer may deploy, promote and scale, and nothing else.
func TestDeployerPermissions(t *testing.T) {
	digest := "sha256:" + strings.Repeat("c", 64)
	objs := []client.Object{
		project("demo"), environment("demo", "staging"), environment("demo", "production"), service("demo", "api"),
		instance("demo", "staging", "api", moonrakev1alpha1.ServiceInstanceStatus{Digest: digest}),
		instance("demo", "production", "api", moonrakev1alpha1.ServiceInstanceStatus{}),
	}
	deployer := authztest.Policy{}
	for _, rule := range []authztest.Rule{
		{Verb: "get", Group: "moonrake.io", Resource: "serviceinstances"},
		{Verb: "list", Group: "moonrake.io", Resource: "serviceinstances"},
		{Verb: "list", Group: "moonrake.io", Resource: "services"},
		{Verb: "update", Group: "moonrake.io", Resource: "serviceinstances", Subresource: "deploy"},
		{Verb: "update", Group: "moonrake.io", Resource: "serviceinstances", Subresource: "scale"},
	} {
		rule.Subject = "oidc:alice"
		rule.Namespace = authztest.Any
		deployer = append(deployer, rule)
	}
	s := newTestServer(t, alice, deployer, objs...)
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
		{"edit the service", http.MethodPatch, "/api/projects/demo/services/api", map[string]any{"port": 9090}, http.StatusForbidden},
		{"delete the service", http.MethodDelete, "/api/projects/demo/services/api", nil, http.StatusForbidden},
		{"write a secret", http.MethodPut, "/api/projects/demo/environments/production/secrets/s", map[string]any{"data": map[string]string{"k": "v"}}, http.StatusForbidden},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if rec := s.do(t, tc.method, tc.path, tc.body); rec.Code != tc.want {
				t.Fatalf("%s %s = %d %s, want %d", tc.method, tc.path, rec.Code, rec.Body.String(), tc.want)
			}
		})
	}
	if actor := getInstance(t, s.cl, "demo-production", "api").Annotations[moonrakev1alpha1.AnnotationLastActor]; actor != "oidc:alice" {
		t.Fatalf("last actor = %q", actor)
	}
}

func TestCapabilities(t *testing.T) {
	policy := authztest.Policy{
		{Subject: "oidc:alice", Verb: "list", Group: "moonrake.io", Resource: "services", Namespace: "demo"},
		{Subject: "oidc:alice", Verb: "update", Group: "moonrake.io", Resource: "serviceinstances", Subresource: "deploy", Namespace: "demo-staging"},
	}
	s := newTestServer(t, alice, policy, project("demo"), environment("demo", "staging"))
	var caps map[string]bool
	rec := s.do(t, http.MethodGet, "/api/projects/demo/capabilities?environment=staging", nil)
	if err := json.NewDecoder(rec.Body).Decode(&caps); err != nil {
		t.Fatalf("decode %s: %v", rec.Body.String(), err)
	}
	if !caps["instances.deploy"] || caps["instances.update"] || caps["services.create"] || caps["project.delete"] {
		t.Fatalf("capabilities = %v", caps)
	}
}

func TestRegistries(t *testing.T) {
	shared := func(name, projects string) *corev1.Secret {
		s := &corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "moonrake"},
			Type:       corev1.SecretTypeDockerConfigJson,
			Data:       map[string][]byte{corev1.DockerConfigJsonKey: []byte(`{"auths":{"ghcr.io":{"username":"u","password":"p"}}}`)},
		}
		if projects != "" {
			s.Annotations = map[string]string{moonrakev1alpha1.AnnotationAllowedProjects: projects}
		}
		return s
	}
	s := newTestServer(t, admin, adminPolicy, project("demo"), shared("everyone", ""), shared("only-demo", "demo"), shared("only-shop", "shop"))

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

func TestEnvSecretsMaskValuesAndProtectOperatorSecrets(t *testing.T) {
	opSecret := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{
			Name:      moonrakev1alpha1.EnvironmentVariablesSecret,
			Namespace: "demo-production",
			Labels:    map[string]string{moonrakev1alpha1.LabelManagedBy: moonrakev1alpha1.ManagedByValue},
		},
		Type: corev1.SecretTypeOpaque,
		Data: map[string][]byte{"FOO": []byte("bar")},
	}
	s := newTestServer(t, admin, adminPolicy, project("demo"), environment("demo", "production"), opSecret)
	base := "/api/projects/demo/environments/production/secrets"

	rec := s.do(t, http.MethodPut, base+"/app-secrets", map[string]any{"data": map[string]string{"API_KEY": "shhh-very-secret"}})
	if rec.Code != http.StatusCreated || strings.Contains(rec.Body.String(), "shhh-very-secret") {
		t.Fatalf("upsert secret = %d %s", rec.Code, rec.Body.String())
	}
	var secrets []api.EnvSecretResponse
	rec = s.do(t, http.MethodGet, base, nil)
	_ = json.NewDecoder(rec.Body).Decode(&secrets)
	if len(secrets) != 1 || secrets[0].Name != "app-secrets" || !slices.Equal(secrets[0].Keys, []string{"API_KEY"}) {
		t.Fatalf("secrets = %+v", secrets)
	}
	if rec := s.do(t, http.MethodDelete, base+"/"+moonrakev1alpha1.EnvironmentVariablesSecret, nil); rec.Code != http.StatusForbidden {
		t.Fatalf("delete operator secret = %d", rec.Code)
	}
}

func TestStatusSSEInitialSnapshot(t *testing.T) {
	objs := []client.Object{
		project("demo"), environment("demo", "production"),
		instance("demo", "production", "api", moonrakev1alpha1.ServiceInstanceStatus{Phase: moonrakev1alpha1.PhaseRunning, ReadyReplicas: 2}),
	}
	s := newTestServer(t, admin, adminPolicy, objs...)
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
	var statuses map[string]moonrakev1alpha1.ServiceInstanceStatus
	if err := json.Unmarshal([]byte(payload), &statuses); err != nil {
		t.Fatal(err)
	}
	if statuses["api"].Phase != moonrakev1alpha1.PhaseRunning || statuses["api"].ReadyReplicas != 2 {
		t.Fatalf("statuses = %+v", statuses)
	}
}

// Every mutating endpoint and sensitive read must execute through the per-user
// Kubernetes client for the signed-in identity, never the backend SA.
func TestWritesAndSensitiveReadsRunAsSignedInUser(t *testing.T) {
	aliceAdmin := authz.Identity{
		User:   "oidc:alice",
		Groups: []string{authz.GroupAdmins, authz.GroupAuthenticated},
		Method: "oidc",
	}
	digest := "sha256:" + strings.Repeat("d", 64)
	objs := []client.Object{
		project("demo"),
		namespace("demo", map[string]string{moonrakev1alpha1.LabelProject: "demo"}),
		environment("demo", "staging"),
		environment("demo", "production"),
		service("demo", "api"),
		instance("demo", "staging", "api", moonrakev1alpha1.ServiceInstanceStatus{Digest: digest}),
		instance("demo", "production", "api", moonrakev1alpha1.ServiceInstanceStatus{Phase: moonrakev1alpha1.PhaseRunning}),
	}
	s := newTestServer(t, aliceAdmin, adminPolicy, objs...)

	assertOp := func(t *testing.T, op, kind string) {
		t.Helper()
		if !s.rec.has(aliceAdmin.User, op, kind) {
			t.Fatalf("expected user %q to execute %s %s, recorded = %+v", aliceAdmin.User, op, kind, s.rec.snapshot())
		}
	}

	t.Run("create project and default environment", func(t *testing.T) {
		s.rec.reset()
		go func() {
			deadline := time.Now().Add(5 * time.Second)
			for time.Now().Before(deadline) {
				var p moonrakev1alpha1.Project
				if s.cl.Get(context.Background(), client.ObjectKey{Name: "acme"}, &p) == nil {
					_ = s.cl.Create(context.Background(), namespace("acme", map[string]string{moonrakev1alpha1.LabelProject: "acme"}))
					return
				}
				time.Sleep(15 * time.Millisecond)
			}
		}()
		rec := s.do(t, http.MethodPost, "/api/projects", map[string]any{"name": "acme"})
		if rec.Code != http.StatusCreated {
			t.Fatalf("create project = %d %s", rec.Code, rec.Body.String())
		}
		assertOp(t, "create", "v1alpha1.Project")
		assertOp(t, "create", "v1alpha1.Environment")
	})

	t.Run("patch and delete project", func(t *testing.T) {
		s.rec.reset()
		if rec := s.do(t, http.MethodPatch, "/api/projects/acme", map[string]any{"displayName": "Acme"}); rec.Code != http.StatusOK {
			t.Fatalf("patch project = %d %s", rec.Code, rec.Body.String())
		}
		assertOp(t, "patch", "v1alpha1.Project")

		s.rec.reset()
		if rec := s.do(t, http.MethodDelete, "/api/projects/acme", nil); rec.Code != http.StatusNoContent {
			t.Fatalf("delete project = %d %s", rec.Code, rec.Body.String())
		}
		assertOp(t, "delete", "v1alpha1.Project")
	})

	t.Run("create patch and delete environment", func(t *testing.T) {
		s.rec.reset()
		if rec := s.do(t, http.MethodPost, "/api/projects/demo/environments", map[string]any{"name": "qa"}); rec.Code != http.StatusCreated {
			t.Fatalf("create env = %d %s", rec.Code, rec.Body.String())
		}
		assertOp(t, "create", "v1alpha1.Environment")

		s.rec.reset()
		if rec := s.do(t, http.MethodPatch, "/api/projects/demo/environments/qa", map[string]any{"displayName": "QA"}); rec.Code != http.StatusOK {
			t.Fatalf("patch env = %d %s", rec.Code, rec.Body.String())
		}
		assertOp(t, "patch", "v1alpha1.Environment")

		s.rec.reset()
		if rec := s.do(t, http.MethodDelete, "/api/projects/demo/environments/qa", nil); rec.Code != http.StatusNoContent {
			t.Fatalf("delete env = %d %s", rec.Code, rec.Body.String())
		}
		assertOp(t, "delete", "v1alpha1.Environment")
	})

	t.Run("create patch and delete service", func(t *testing.T) {
		s.rec.reset()
		if rec := s.do(t, http.MethodPost, "/api/projects/demo/services", map[string]any{"name": "web", "port": 3000}); rec.Code != http.StatusCreated {
			t.Fatalf("create service = %d %s", rec.Code, rec.Body.String())
		}
		assertOp(t, "create", "v1alpha1.Service")

		s.rec.reset()
		if rec := s.do(t, http.MethodPatch, "/api/projects/demo/services/web", map[string]any{"port": 8080}); rec.Code != http.StatusOK {
			t.Fatalf("patch service = %d %s", rec.Code, rec.Body.String())
		}
		assertOp(t, "patch", "v1alpha1.Service")

		s.rec.reset()
		if rec := s.do(t, http.MethodDelete, "/api/projects/demo/services/web", nil); rec.Code != http.StatusNoContent {
			t.Fatalf("delete service = %d %s", rec.Code, rec.Body.String())
		}
		assertOp(t, "delete", "v1alpha1.Service")
	})

	t.Run("list get patch redeploy and promote instance", func(t *testing.T) {
		envBase := "/api/projects/demo/environments/production/instances"
		base := envBase + "/api"

		s.rec.reset()
		if rec := s.do(t, http.MethodGet, envBase, nil); rec.Code != http.StatusOK {
			t.Fatalf("list instances = %d %s", rec.Code, rec.Body.String())
		}
		assertOp(t, "list", "v1alpha1.ServiceInstanceList")

		s.rec.reset()
		if rec := s.do(t, http.MethodGet, base, nil); rec.Code != http.StatusOK {
			t.Fatalf("get instance = %d %s", rec.Code, rec.Body.String())
		}
		assertOp(t, "get", "v1alpha1.ServiceInstance")

		s.rec.reset()
		if rec := s.do(t, http.MethodPatch, base, map[string]any{"replicas": 2}); rec.Code != http.StatusOK {
			t.Fatalf("patch instance = %d %s", rec.Code, rec.Body.String())
		}
		assertOp(t, "patch", "v1alpha1.ServiceInstance")

		s.rec.reset()
		if rec := s.do(t, http.MethodPost, base+"/redeploy", nil); rec.Code != http.StatusOK {
			t.Fatalf("redeploy instance = %d %s", rec.Code, rec.Body.String())
		}
		assertOp(t, "patch", "v1alpha1.ServiceInstance")

		s.rec.reset()
		if rec := s.do(t, http.MethodPost, base+"/promote", map[string]string{"fromEnvironment": "staging"}); rec.Code != http.StatusOK {
			t.Fatalf("promote instance = %d %s", rec.Code, rec.Body.String())
		}
		assertOp(t, "patch", "v1alpha1.ServiceInstance")
	})

	t.Run("env secrets create list update delete", func(t *testing.T) {
		base := "/api/projects/demo/environments/production/secrets"

		s.rec.reset()
		if rec := s.do(t, http.MethodPut, base+"/app", map[string]any{"data": map[string]string{"K": "v1"}}); rec.Code != http.StatusCreated {
			t.Fatalf("create secret = %d %s", rec.Code, rec.Body.String())
		}
		assertOp(t, "create", "v1.Secret")

		s.rec.reset()
		if rec := s.do(t, http.MethodPut, base+"/app", map[string]any{"data": map[string]string{"K": "v2"}}); rec.Code != http.StatusOK {
			t.Fatalf("update secret = %d %s", rec.Code, rec.Body.String())
		}
		assertOp(t, "update", "v1.Secret")

		s.rec.reset()
		if rec := s.do(t, http.MethodGet, base, nil); rec.Code != http.StatusOK {
			t.Fatalf("list secrets = %d %s", rec.Code, rec.Body.String())
		}
		assertOp(t, "list", "v1.SecretList")

		s.rec.reset()
		if rec := s.do(t, http.MethodDelete, base+"/app", nil); rec.Code != http.StatusNoContent {
			t.Fatalf("delete secret = %d %s", rec.Code, rec.Body.String())
		}
		assertOp(t, "delete", "v1.Secret")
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
			assertOp(t, "create", "v1.Secret")

			s.rec.reset()
			if rec := s.do(t, http.MethodGet, tc.base, nil); rec.Code != http.StatusOK {
				t.Fatalf("%s list registries = %d %s", tc.name, rec.Code, rec.Body.String())
			}
			assertOp(t, "list", "v1.SecretList")

			s.rec.reset()
			if rec := s.do(t, http.MethodDelete, tc.base+"/reg", nil); rec.Code != http.StatusNoContent {
				t.Fatalf("%s delete registry = %d %s", tc.name, rec.Code, rec.Body.String())
			}
			assertOp(t, "delete", "v1.Secret")
		}
	})

	t.Run("logs and events read via user clientset", func(t *testing.T) {
		s.rec.reset()
		if rec := s.do(t, http.MethodGet, "/api/projects/demo/environments/production/services/api/logs", nil); rec.Code != http.StatusOK {
			t.Fatalf("logs = %d %s", rec.Code, rec.Body.String())
		}
		assertOp(t, "list", "pods")

		s.rec.reset()
		if rec := s.do(t, http.MethodGet, "/api/projects/demo/environments/production/services/api/events", nil); rec.Code != http.StatusOK {
			t.Fatalf("events = %d %s", rec.Code, rec.Body.String())
		}
		assertOp(t, "list", "events")

		// Backend SA clientset must only have received SubjectAccessReviews, never pods/events.
		for _, act := range s.cs.Actions() {
			if act.GetResource().Resource != "subjectaccessreviews" {
				t.Fatalf("backend SA clientset received unexpected action %s %s", act.GetVerb(), act.GetResource().Resource)
			}
		}
	})

	t.Run("sse status and events watch via user client", func(t *testing.T) {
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
		assertOp(t, "list", "v1alpha1.ServiceInstanceList")
		assertOp(t, "watch", "v1alpha1.ServiceInstanceList")

		s.rec.reset()
		ctx2, cancel2 := context.WithTimeout(context.Background(), 2*time.Second)
		req2, _ := http.NewRequestWithContext(ctx2, http.MethodGet, srv.URL+"/api/sse/projects/demo/environments/production/services/api/events", nil)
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
	projectReg := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{Name: "proj-reg", Namespace: "demo"},
		Type:       corev1.SecretTypeDockerConfigJson,
		Data:       map[string][]byte{corev1.DockerConfigJsonKey: []byte(`{"auths":{"registry.internal":{"username":"u","password":"secret"}}}`)},
	}
	sharedReg := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{Name: "ghcr", Namespace: "moonrake"},
		Type:       corev1.SecretTypeDockerConfigJson,
		Data:       map[string][]byte{corev1.DockerConfigJsonKey: []byte(`{"auths":{"ghcr.io":{"username":"u","password":"secret"}}}`)},
	}
	viewerPolicy := authztest.Policy{
		{Subject: "oidc:alice", Verb: "list", Group: "moonrake.io", Resource: "services", Namespace: "demo"},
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
	if len(got) != 1 || got[0].Name != "ghcr" || got[0].Scope != moonrakev1alpha1.RegistryCluster {
		t.Fatalf("viewer available registries = %+v, want only shared ghcr", got)
	}
	if len(s.rec.snapshot()) != 0 {
		t.Fatalf("viewer without secrets RBAC should not have called user client: %+v", s.rec.snapshot())
	}
}

func TestSystemIdentityRejectedBeforeKubernetes(t *testing.T) {
	systemUser := authz.Identity{User: "system:admin", Groups: []string{authz.GroupAdmins}, Method: "oidc"}
	s := newTestServer(t, systemUser, adminPolicy, project("demo"))

	rec := s.do(t, http.MethodPost, "/api/projects/demo/services", map[string]any{"name": "api", "port": 8080})
	if rec.Code != http.StatusForbidden {
		t.Fatalf("system user write = %d %s, want 403", rec.Code, rec.Body.String())
	}
	if len(s.rec.snapshot()) != 0 {
		t.Fatalf("system user executed k8s ops: %+v", s.rec.snapshot())
	}
}

type failingCreateClient struct {
	client.WithWatch
	err error
}

func (c *failingCreateClient) Create(context.Context, client.Object, ...client.CreateOption) error {
	return c.err
}

func TestUserClientForbiddenErrorMapping(t *testing.T) {
	cases := []struct {
		name string
		err  error
		want int
	}{
		{
			name: "user rbac denied returns 403",
			err:  k8serrors.NewForbidden(schema.GroupResource{Group: "moonrake.io", Resource: "services"}, "api", fmt.Errorf("services.moonrake.io is forbidden: User \"oidc:alice\" cannot create resource")),
			want: http.StatusForbidden,
		},
		{
			name: "impersonation permission denied returns 500",
			err:  k8serrors.NewForbidden(schema.GroupResource{Resource: "users"}, "oidc:alice", fmt.Errorf("users \"oidc:alice\" is forbidden: User \"system:serviceaccount:moonrake:moonrake-ui\" cannot impersonate resource \"users\"")),
			want: http.StatusInternalServerError,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cl := fake.NewClientBuilder().WithScheme(kube.NewScheme()).WithObjects(project("demo")).Build()
			cs := k8sfake.NewClientset()
			authztest.Install(cs, adminPolicy)
			users := kube.UserClientFunc(func(context.Context, authz.Identity) (*kube.UserClient, error) {
				return &kube.UserClient{Client: &failingCreateClient{WithWatch: cl, err: tc.err}, Clientset: cs}, nil
			})
			mux := http.NewServeMux()
			as := func(next http.Handler) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					next.ServeHTTP(w, r.WithContext(authz.WithIdentity(r.Context(), admin)))
				})
			}
			api.New(cl, users, authz.NewSAR(cs, 0), "moonrake").Register(mux, as)

			req := httptest.NewRequest(http.MethodPost, "/api/projects/demo/services", strings.NewReader(`{"name":"api","port":8080}`))
			req.Header.Set("Content-Type", "application/json")
			rec := httptest.NewRecorder()
			mux.ServeHTTP(rec, req)
			if rec.Code != tc.want {
				t.Fatalf("status = %d (%s), want %d", rec.Code, rec.Body.String(), tc.want)
			}
		})
	}
}
