package api_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	rbacv1 "k8s.io/api/rbac/v1"
	k8serrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	k8sfake "k8s.io/client-go/kubernetes/fake"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"

	moonrakev1alpha1 "github.com/moonrakeproject/moonrake/apps/operator/api/v1alpha1"

	"github.com/moonrakeproject/moonrake/apps/backend/internal/api"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/authz"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/authz/authztest"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/kube"
)

// noRBACDiscovery wraps a client.Reader and fails the test if any RBAC type
// (ClusterRoleBinding, RoleBinding, Role) is ever read via h.discovery.
type noRBACDiscovery struct {
	t *testing.T
	client.Reader
}

func isRBACObject(obj any) bool {
	switch obj.(type) {
	case *rbacv1.ClusterRoleBinding, *rbacv1.ClusterRoleBindingList,
		*rbacv1.RoleBinding, *rbacv1.RoleBindingList,
		*rbacv1.Role, *rbacv1.RoleList:
		return true
	default:
		return false
	}
}

func (d *noRBACDiscovery) Get(ctx context.Context, key client.ObjectKey, obj client.Object, opts ...client.GetOption) error {
	if isRBACObject(obj) {
		d.t.Fatalf("discovery client MUST NOT Get RBAC resource %T (%v)", obj, key)
	}
	return d.Reader.Get(ctx, key, obj, opts...)
}

func (d *noRBACDiscovery) List(ctx context.Context, list client.ObjectList, opts ...client.ListOption) error {
	if isRBACObject(list) {
		d.t.Fatalf("discovery client MUST NOT List RBAC resource %T", list)
	}
	return d.Reader.List(ctx, list, opts...)
}

// forbiddenNamespaceClient returns 403 Forbidden for List calls in specified namespaces.
type forbiddenNamespaceClient struct {
	client.WithWatch
	forbiddenNamespaces map[string]bool
}

func (c *forbiddenNamespaceClient) List(ctx context.Context, list client.ObjectList, opts ...client.ListOption) error {
	var lo client.ListOptions
	for _, o := range opts {
		o.ApplyToList(&lo)
	}
	if c.forbiddenNamespaces[lo.Namespace] {
		return k8serrors.NewForbidden(
			schema.GroupResource{Group: rbacv1.GroupName, Resource: "rolebindings"},
			"",
			fmt.Errorf("cannot list rolebindings in namespace %q", lo.Namespace),
		)
	}
	return c.WithWatch.List(ctx, list, opts...)
}

type accessTestHarness struct {
	mux     *http.ServeMux
	handler *api.Handler
	cl      client.WithWatch
	rec     *opRecorder
}

func newAccessTestHarness(
	t *testing.T,
	id authz.Identity,
	policy authztest.Policy,
	forbiddenNS []string,
	objs ...client.Object,
) *accessTestHarness {
	t.Helper()
	cl := fake.NewClientBuilder().WithScheme(kube.NewScheme()).WithObjects(objs...).
		WithStatusSubresource(&moonrakev1alpha1.Project{}, &moonrakev1alpha1.Environment{}).
		Build()
	cs := k8sfake.NewClientset()
	authztest.Install(cs, policy)
	rec := &opRecorder{}

	forbid := make(map[string]bool, len(forbiddenNS))
	for _, ns := range forbiddenNS {
		forbid[ns] = true
	}

	users := kube.UserClientFunc(func(_ context.Context, uid authz.Identity) (*kube.UserClient, error) {
		if err := kube.ValidateIdentity(uid); err != nil {
			return nil, err
		}
		var base client.WithWatch = cl
		if len(forbid) > 0 {
			base = &forbiddenNamespaceClient{WithWatch: cl, forbiddenNamespaces: forbid}
		}
		return &kube.UserClient{
			Client:    &recordingClient{WithWatch: base, id: uid, rec: rec},
			Clientset: k8sfake.NewClientset(),
		}, nil
	})

	handler := api.New(&noRBACDiscovery{t: t, Reader: cl}, users, authz.NewSAR(cs, 0), "moonrake")
	mux := http.NewServeMux()
	as := func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			next.ServeHTTP(w, r.WithContext(authz.WithIdentity(r.Context(), id)))
		})
	}
	handler.Register(mux, as)
	return &accessTestHarness{mux: mux, handler: handler, cl: cl, rec: rec}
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
	oidcAdmin := authz.Identity{
		User:   "oidc:admin@example.com",
		Groups: []string{authz.GroupAdmins, authz.GroupAuthenticated},
		Method: "oidc",
	}
	objs := []client.Object{
		&rbacv1.ClusterRoleBinding{
			ObjectMeta: metav1.ObjectMeta{Name: "cluster-admin-binding"},
			RoleRef:    rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "ClusterRole", Name: "cluster-admin"},
			Subjects:   []rbacv1.Subject{{Kind: "Group", Name: "system:masters", APIGroup: rbacv1.GroupName}},
		},
		&rbacv1.ClusterRoleBinding{
			ObjectMeta: metav1.ObjectMeta{Name: "moonrake-existing-viewers"},
			RoleRef:    rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "ClusterRole", Name: moonrakev1alpha1.RoleViewer},
			Subjects:   []rbacv1.Subject{{Kind: "Group", Name: "oidc:viewers", APIGroup: rbacv1.GroupName}},
		},
	}

	h := newAccessTestHarness(t, oidcAdmin, adminPolicy, nil, objs...)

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
		listResp.Bindings[0].RoleName != moonrakev1alpha1.RoleViewer || listResp.Bindings[0].Propagated {
		t.Fatalf("GET cluster bindings = %+v", listResp.Bindings)
	}
	if !h.rec.has(oidcAdmin.User, "list", "v1.ClusterRoleBindingList") {
		t.Fatalf("expected userClient list ClusterRoleBindingList, recorded = %+v", h.rec.snapshot())
	}

	// 2. POST creates ClusterRoleBinding with explicit name as signed-in user.
	h.rec.reset()
	rec = h.do(t, http.MethodPost, "/api/admin/access/cluster", map[string]any{
		"name":     "platform-editors",
		"roleName": moonrakev1alpha1.RoleEditor,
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
		created.RoleKind != "ClusterRole" || created.RoleName != moonrakev1alpha1.RoleEditor ||
		len(created.Subjects) != 2 || created.Propagated {
		t.Fatalf("created cluster binding = %+v", created)
	}
	if !h.rec.has(oidcAdmin.User, "create", "v1.ClusterRoleBinding") {
		t.Fatalf("expected userClient create ClusterRoleBinding, recorded = %+v", h.rec.snapshot())
	}

	// Verify K8s object stored properly.
	var stored rbacv1.ClusterRoleBinding
	if err := h.cl.Get(context.Background(), client.ObjectKey{Name: "platform-editors"}, &stored); err != nil {
		t.Fatalf("stored ClusterRoleBinding: %v", err)
	}
	if stored.RoleRef.Kind != "ClusterRole" || stored.RoleRef.Name != moonrakev1alpha1.RoleEditor || stored.RoleRef.APIGroup != rbacv1.GroupName {
		t.Fatalf("stored RoleRef = %+v", stored.RoleRef)
	}

	// 3. POST without explicit name auto-generates one.
	rec = h.do(t, http.MethodPost, "/api/admin/access/cluster", map[string]any{
		"roleName": moonrakev1alpha1.RoleDeployer,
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
	var stillThere rbacv1.ClusterRoleBinding
	if err := h.cl.Get(context.Background(), client.ObjectKey{Name: "cluster-admin-binding"}, &stillThere); err != nil {
		t.Fatalf("non-Moonrake CRB should not have been deleted: %v", err)
	}

	// 5. DELETE removes Moonrake ClusterRoleBinding as signed-in user.
	h.rec.reset()
	rec = h.do(t, http.MethodDelete, "/api/admin/access/cluster/platform-editors", nil)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("DELETE Moonrake CRB = %d %s, want 204", rec.Code, rec.Body.String())
	}
	if !h.rec.has(oidcAdmin.User, "get", "v1.ClusterRoleBinding") || !h.rec.has(oidcAdmin.User, "delete", "v1.ClusterRoleBinding") {
		t.Fatalf("expected userClient get+delete ClusterRoleBinding, recorded = %+v", h.rec.snapshot())
	}
	if err := h.cl.Get(context.Background(), client.ObjectKey{Name: "platform-editors"}, &stored); !k8serrors.IsNotFound(err) {
		t.Fatalf("deleted CRB still exists: %v", err)
	}
}

func TestProjectAndEnvironmentAccessCRUDAndActionGrants(t *testing.T) {
	oidcAdmin := authz.Identity{
		User:   "oidc:admin@example.com",
		Groups: []string{authz.GroupAdmins, authz.GroupAuthenticated},
		Method: "oidc",
	}
	objs := []client.Object{
		project("acme"),
		environment("acme", "staging"),
		environment("acme", "production"),
		environment("acme", "restricted"),
		// Non-Moonrake bindings that must be filtered out on GET and protected on DELETE.
		&rbacv1.RoleBinding{
			ObjectMeta: metav1.ObjectMeta{Name: "helm-custom", Namespace: "acme"},
			RoleRef:    rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "ClusterRole", Name: "edit"},
			Subjects:   []rbacv1.Subject{{Kind: "User", Name: "helm", APIGroup: rbacv1.GroupName}},
		},
		&rbacv1.Role{
			ObjectMeta: metav1.ObjectMeta{Name: "custom-role", Namespace: "acme"},
			Rules:      []rbacv1.PolicyRule{{APIGroups: []string{""}, Resources: []string{"pods"}, Verbs: []string{"get"}}},
		},
		&rbacv1.RoleBinding{
			ObjectMeta: metav1.ObjectMeta{Name: "custom-role-binding", Namespace: "acme"},
			RoleRef:    rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "Role", Name: "custom-role"},
			Subjects:   []rbacv1.Subject{{Kind: "User", Name: "someone", APIGroup: rbacv1.GroupName}},
		},
		// Propagated built-in binding in staging.
		&rbacv1.RoleBinding{
			ObjectMeta: metav1.ObjectMeta{
				Name:      "moonrake-project-proj-editors",
				Namespace: "acme-staging",
				Labels: map[string]string{
					moonrakev1alpha1.LabelManagedBy:  moonrakev1alpha1.ManagedByValue,
					moonrakev1alpha1.LabelPropagated: "true",
				},
				Annotations: map[string]string{
					moonrakev1alpha1.AnnotationPropagatedFrom: "proj-editors",
				},
			},
			RoleRef:  rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "ClusterRole", Name: moonrakev1alpha1.RoleEditor},
			Subjects: []rbacv1.Subject{{Kind: "Group", Name: "oidc:devs", APIGroup: rbacv1.GroupName}},
		},
		// Propagated action-grant Role + RoleBinding in staging.
		&rbacv1.Role{
			ObjectMeta: metav1.ObjectMeta{
				Name:      "moonrake-project-pg-backup",
				Namespace: "acme-staging",
				Labels: map[string]string{
					moonrakev1alpha1.LabelManagedBy:   moonrakev1alpha1.ManagedByValue,
					moonrakev1alpha1.LabelPropagated:  "true",
					moonrakev1alpha1.LabelActionGrant: "true",
				},
				Annotations: map[string]string{
					moonrakev1alpha1.AnnotationPropagatedFrom: "pg-backup",
				},
			},
			Rules: []rbacv1.PolicyRule{{
				APIGroups: []string{moonrakev1alpha1.GroupVersion.Group},
				Resources: []string{"serviceinstances/plugin.postgres.backup"},
				Verbs:     []string{"execute"},
			}},
		},
		&rbacv1.RoleBinding{
			ObjectMeta: metav1.ObjectMeta{
				Name:      "moonrake-project-pg-backup",
				Namespace: "acme-staging",
				Labels: map[string]string{
					moonrakev1alpha1.LabelManagedBy:   moonrakev1alpha1.ManagedByValue,
					moonrakev1alpha1.LabelPropagated:  "true",
					moonrakev1alpha1.LabelActionGrant: "true",
				},
				Annotations: map[string]string{
					moonrakev1alpha1.AnnotationPropagatedFrom: "pg-backup",
				},
			},
			RoleRef:  rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "Role", Name: "moonrake-project-pg-backup"},
			Subjects: []rbacv1.Subject{{Kind: "User", Name: "oidc:ops", APIGroup: rbacv1.GroupName}},
		},
	}

	// Simulate user getting 403 when reading "acme-restricted".
	h := newAccessTestHarness(t, oidcAdmin, adminPolicy, []string{"acme-restricted"}, objs...)

	// 1. Create project built-in role binding.
	h.rec.reset()
	rec := h.do(t, http.MethodPost, "/api/projects/acme/access", map[string]any{
		"name":     "proj-editors",
		"roleName": moonrakev1alpha1.RoleEditor,
		"subjects": []map[string]string{{"kind": "Group", "name": "oidc:devs"}},
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("POST project role binding = %d %s", rec.Code, rec.Body.String())
	}
	var projBinding api.AccessBinding
	_ = json.NewDecoder(rec.Body).Decode(&projBinding)
	if projBinding.Name != "proj-editors" || projBinding.Scope != "project" ||
		projBinding.Environment != "" || projBinding.RoleKind != "ClusterRole" ||
		projBinding.RoleName != moonrakev1alpha1.RoleEditor || projBinding.Action != nil || projBinding.Propagated {
		t.Fatalf("created project binding = %+v", projBinding)
	}
	if !h.rec.has(oidcAdmin.User, "create", "v1.RoleBinding") {
		t.Fatalf("expected userClient create RoleBinding, recorded = %+v", h.rec.snapshot())
	}

	// 2. Create project single-action grant (Role + RoleBinding as signed-in user).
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
	if !h.rec.has(oidcAdmin.User, "create", "v1.Role") || !h.rec.has(oidcAdmin.User, "create", "v1.RoleBinding") {
		t.Fatalf("expected userClient create Role + RoleBinding, recorded = %+v", h.rec.snapshot())
	}

	// Verify created Role rules & labels.
	var storedRole rbacv1.Role
	if err := h.cl.Get(context.Background(), client.ObjectKey{Namespace: "acme", Name: "pg-backup"}, &storedRole); err != nil {
		t.Fatalf("stored action Role: %v", err)
	}
	if storedRole.Labels[moonrakev1alpha1.LabelActionGrant] != "true" ||
		len(storedRole.Rules) != 1 ||
		!slices.Equal(storedRole.Rules[0].APIGroups, []string{"moonrake.io"}) ||
		!slices.Equal(storedRole.Rules[0].Resources, []string{"serviceinstances/plugin.postgres.backup"}) ||
		!slices.Equal(storedRole.Rules[0].Verbs, []string{"execute"}) {
		t.Fatalf("stored action Role = %+v", storedRole)
	}
	var storedRB rbacv1.RoleBinding
	if err := h.cl.Get(context.Background(), client.ObjectKey{Namespace: "acme", Name: "pg-backup"}, &storedRB); err != nil {
		t.Fatalf("stored action RoleBinding: %v", err)
	}
	if storedRB.Labels[moonrakev1alpha1.LabelActionGrant] != "true" || storedRB.RoleRef.Kind != "Role" || storedRB.RoleRef.Name != "pg-backup" {
		t.Fatalf("stored action RoleBinding = %+v", storedRB)
	}

	// 3. Create environment built-in role binding and environment action grant in production.
	h.rec.reset()
	rec = h.do(t, http.MethodPost, "/api/projects/acme/environments/production/access", map[string]any{
		"name":     "prod-deployers",
		"roleName": moonrakev1alpha1.RoleDeployer,
		"subjects": []map[string]string{{"kind": "Group", "name": "oidc:release"}},
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("POST env role binding = %d %s", rec.Code, rec.Body.String())
	}
	var envRoleBinding api.AccessBinding
	_ = json.NewDecoder(rec.Body).Decode(&envRoleBinding)
	if envRoleBinding.Scope != "environment" || envRoleBinding.Environment != "production" ||
		envRoleBinding.RoleKind != "ClusterRole" || envRoleBinding.RoleName != moonrakev1alpha1.RoleDeployer {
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
	if !h.rec.has(oidcAdmin.User, "list", "v1.RoleBindingList") || !h.rec.has(oidcAdmin.User, "list", "v1.RoleList") {
		t.Fatalf("expected userClient list RoleBindingList + RoleList, recorded = %+v", h.rec.snapshot())
	}

	// Project bindings: pg-backup, proj-editors (non-Moonrake bindings filtered out).
	if len(resp.ProjectBindings) != 2 {
		t.Fatalf("projectBindings = %+v, want 2", resp.ProjectBindings)
	}
	if resp.ProjectBindings[0].Name != "pg-backup" || resp.ProjectBindings[0].Action == nil ||
		resp.ProjectBindings[0].Action.Plugin != "postgres" || resp.ProjectBindings[0].Action.Action != "backup" {
		t.Fatalf("projectBindings[0] = %+v", resp.ProjectBindings[0])
	}
	if resp.ProjectBindings[1].Name != "proj-editors" || resp.ProjectBindings[1].RoleName != moonrakev1alpha1.RoleEditor {
		t.Fatalf("projectBindings[1] = %+v", resp.ProjectBindings[1])
	}

	// Restricted environment was skipped due to 403.
	if _, exists := resp.EnvironmentBindings["restricted"]; exists {
		t.Fatalf("restricted env should be skipped on 403, got %+v", resp.EnvironmentBindings)
	}

	// Staging environment shows propagated bindings with propagated=true and propagatedFrom set.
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
		staging[1].PropagatedFrom != "proj-editors" || staging[1].RoleName != moonrakev1alpha1.RoleEditor {
		t.Fatalf("staging[1] = %+v", staging[1])
	}

	// Production environment shows direct bindings.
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

	// 6. DELETE refuses non-Moonrake bindings in project namespace.
	for _, name := range []string{"helm-custom", "custom-role-binding"} {
		rec = h.do(t, http.MethodDelete, "/api/projects/acme/access/"+name, nil)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("DELETE non-Moonrake project binding %s = %d %s, want 400", name, rec.Code, rec.Body.String())
		}
	}

	// 7. DELETE action-grant in project cleans up BOTH RoleBinding and backing Role as user.
	h.rec.reset()
	rec = h.do(t, http.MethodDelete, "/api/projects/acme/access/pg-backup", nil)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("DELETE project action grant = %d %s, want 204", rec.Code, rec.Body.String())
	}
	if !h.rec.has(oidcAdmin.User, "delete", "v1.RoleBinding") || !h.rec.has(oidcAdmin.User, "delete", "v1.Role") {
		t.Fatalf("expected userClient delete RoleBinding + Role, recorded = %+v", h.rec.snapshot())
	}
	if err := h.cl.Get(context.Background(), client.ObjectKey{Namespace: "acme", Name: "pg-backup"}, &storedRB); !k8serrors.IsNotFound(err) {
		t.Fatalf("deleted project action RoleBinding still exists: %v", err)
	}
	if err := h.cl.Get(context.Background(), client.ObjectKey{Namespace: "acme", Name: "pg-backup"}, &storedRole); !k8serrors.IsNotFound(err) {
		t.Fatalf("deleted project action Role still exists: %v", err)
	}

	// 8. DELETE action-grant in environment cleans up BOTH RoleBinding and backing Role as user.
	h.rec.reset()
	rec = h.do(t, http.MethodDelete, "/api/projects/acme/environments/production/access/redis-flush", nil)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("DELETE env action grant = %d %s, want 204", rec.Code, rec.Body.String())
	}
	if !h.rec.has(oidcAdmin.User, "delete", "v1.RoleBinding") || !h.rec.has(oidcAdmin.User, "delete", "v1.Role") {
		t.Fatalf("expected userClient delete RoleBinding + Role in env, recorded = %+v", h.rec.snapshot())
	}
	if err := h.cl.Get(context.Background(), client.ObjectKey{Namespace: "acme-production", Name: "redis-flush"}, &storedRole); !k8serrors.IsNotFound(err) {
		t.Fatalf("deleted env action Role still exists: %v", err)
	}

	// 9. DELETE built-in role bindings in project and env.
	if rec := h.do(t, http.MethodDelete, "/api/projects/acme/access/proj-editors", nil); rec.Code != http.StatusNoContent {
		t.Fatalf("DELETE proj-editors = %d %s", rec.Code, rec.Body.String())
	}
	if rec := h.do(t, http.MethodDelete, "/api/projects/acme/environments/production/access/prod-deployers", nil); rec.Code != http.StatusNoContent {
		t.Fatalf("DELETE prod-deployers = %d %s", rec.Code, rec.Body.String())
	}
}

func TestAccessValidationRejectsInvalidInputs(t *testing.T) {
	objs := []client.Object{
		project("acme"),
		environment("acme", "staging"),
	}
	h := newAccessTestHarness(t, admin, adminPolicy, nil, objs...)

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
			body:   map[string]any{"roleName": moonrakev1alpha1.RoleViewer, "subjects": []map[string]string{}},
		},
		{
			name:   "cluster system: user subject",
			method: http.MethodPost,
			path:   "/api/admin/access/cluster",
			body:   map[string]any{"roleName": moonrakev1alpha1.RoleAdmin, "subjects": []map[string]string{{"kind": "User", "name": "system:admin"}}},
		},
		{
			name:   "cluster system: group subject case-insensitive",
			method: http.MethodPost,
			path:   "/api/admin/access/cluster",
			body:   map[string]any{"roleName": moonrakev1alpha1.RoleAdmin, "subjects": []map[string]string{{"kind": "Group", "name": "SYSTEM:masters"}}},
		},
		{
			name:   "cluster ServiceAccount subject rejected",
			method: http.MethodPost,
			path:   "/api/admin/access/cluster",
			body:   map[string]any{"roleName": moonrakev1alpha1.RoleViewer, "subjects": []map[string]string{{"kind": "ServiceAccount", "name": "default"}}},
		},
		{
			name:   "cluster invalid explicit binding name",
			method: http.MethodPost,
			path:   "/api/admin/access/cluster",
			body:   map[string]any{"name": "Not Valid!", "roleName": moonrakev1alpha1.RoleViewer, "subjects": []map[string]string{{"kind": "User", "name": "oidc:alice"}}},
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
				"roleName": moonrakev1alpha1.RoleViewer,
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
			body:   map[string]any{"roleName": moonrakev1alpha1.RoleDeployer, "subjects": []map[string]string{{"kind": "Group", "name": "system:authenticated"}}},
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
	objs := []client.Object{project("acme")}

	// Cluster admin gets admin.access.read and admin.access.manage.
	clusterPolicy := authztest.Policy{
		{Subject: "oidc:alice", Verb: "list", Group: rbacv1.GroupName, Resource: "clusterrolebindings"},
		{Subject: "oidc:alice", Verb: "create", Group: rbacv1.GroupName, Resource: "clusterrolebindings"},
		{Subject: "oidc:alice", Verb: "list", Group: "moonrake.io", Resource: "services", Namespace: "acme"},
		{Subject: "oidc:alice", Verb: "list", Group: rbacv1.GroupName, Resource: "rolebindings", Namespace: "acme"},
	}
	h := newAccessTestHarness(t, alice, clusterPolicy, nil, objs...)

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

	// Non-admin with no RBAC permissions has all access capabilities false.
	hNone := newAccessTestHarness(t, alice, authztest.Policy{
		{Subject: "oidc:alice", Verb: "list", Group: "moonrake.io", Resource: "services", Namespace: "acme"},
	}, nil, objs...)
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
