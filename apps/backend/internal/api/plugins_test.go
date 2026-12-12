package api_test

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"testing"

	"github.com/google/go-containerregistry/pkg/registry"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"sigs.k8s.io/controller-runtime/pkg/client"

	moonrakev1alpha1 "github.com/moonrakeproject/moonrake/apps/operator/api/v1alpha1"

	"github.com/moonrakeproject/moonrake/apps/backend/internal/api"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/authz"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/authz/authztest"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/oci"
)

func startPluginTestRegistry(t *testing.T, authHeader string) (*httptest.Server, string, *oci.Puller) {
	t.Helper()
	regHandler := registry.New(registry.Logger(log.New(io.Discard, "", 0)))
	var handler http.Handler = regHandler
	if authHeader != "" {
		handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Header.Get("Authorization") != authHeader {
				w.Header().Set("WWW-Authenticate", `Basic realm="test"`)
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			regHandler.ServeHTTP(w, r)
		})
	}
	srv := httptest.NewServer(handler)
	t.Cleanup(srv.Close)

	u, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatalf("parse registry url: %v", err)
	}
	puller := oci.NewPuller(t.TempDir())
	puller.Insecure = true
	return srv, u.Host, puller
}

func testPluginManifest(name, version, apiVersion string, caps []moonrakev1alpha1.PluginCapability) *oci.Manifest {
	return &oci.Manifest{
		Name:             name,
		DisplayName:      "PostgreSQL Plugin",
		Description:      "Managed PostgreSQL instances",
		Version:          version,
		PluginAPIVersion: apiVersion,
		UIEntry:          "entry.js",
		ComponentTypes: []oci.ComponentTypeManifest{{
			ID:             "postgres",
			DisplayName:    "PostgreSQL",
			SchemaVersion:  1,
			SettingsSchema: json.RawMessage(`{"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object","properties":{"storageGb":{"type":"integer","minimum":1}}}`),
			Outputs:        []oci.OutputManifest{{Name: "url", Sensitive: true}},
		}},
		Panels: []oci.PanelManifest{{
			ID:             "backups",
			Title:          "Backups",
			ComponentTypes: []string{"postgres"},
		}},
		Actions: []oci.ActionManifest{{
			ID:             "snapshot",
			DisplayName:    "Take Snapshot",
			ComponentTypes: []string{"postgres"},
			Role:           moonrakev1alpha1.PluginActionRoleDeployer,
			Mutating:       true,
		}},
		Capabilities: caps,
	}
}

func TestPluginsCRUDAndUserClientExecution(t *testing.T) {
	_, regHost, puller := startPluginTestRegistry(t, "")
	ref1 := regHost + "/moonrake/plugin-pg:1.0.0"
	ref2 := regHost + "/moonrake/plugin-pg:1.1.0"
	if _, err := oci.Push(context.Background(), ref1, oci.ArtifactInput{
		Manifest: testPluginManifest("postgres", "1.0.0", "1.0", nil),
	}, oci.PushOptions{Insecure: true}); err != nil {
		t.Fatalf("push ref1: %v", err)
	}

	aliceAdmin := authz.Identity{
		User:   "oidc:alice",
		Groups: []string{authz.GroupAdmins, authz.GroupAuthenticated},
		Method: "oidc",
	}
	pullSecret := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{Name: "ghcr-creds", Namespace: "moonrake"},
		Type:       corev1.SecretTypeDockerConfigJson,
		Data:       map[string][]byte{corev1.DockerConfigJsonKey: []byte(`{"auths":{}}`)},
	}
	s := newTestServerWithOpts(t, aliceAdmin, adminPolicy, []api.Option{api.WithPluginRegistry(puller)}, pullSecret)

	// Reject :latest on create.
	if rec := s.do(t, http.MethodPost, "/api/plugins", map[string]any{
		"name": "postgres",
		"ref":  regHost + "/moonrake/plugin-pg:latest",
	}); rec.Code != http.StatusBadRequest {
		t.Fatalf("create with :latest = %d %s, want 400", rec.Code, rec.Body.String())
	}

	// Reject invalid capability on create.
	if rec := s.do(t, http.MethodPost, "/api/plugins", map[string]any{
		"name":                 "postgres",
		"ref":                  ref1,
		"approvedCapabilities": []string{"cluster:admin"},
	}); rec.Code != http.StatusBadRequest {
		t.Fatalf("create with invalid capability = %d %s, want 400", rec.Code, rec.Body.String())
	}

	// Create without explicit name (inferred from manifest) and verify userClient create.
	s.rec.reset()
	rec := s.do(t, http.MethodPost, "/api/plugins", map[string]any{
		"ref":                  ref1,
		"pullSecretRef":        map[string]string{"name": "ghcr-creds"},
		"scope":                map[string]any{"type": "Projects", "projects": []string{"acme"}},
		"approvedCapabilities": []string{"component:read"},
	})
	if rec.Code != http.StatusCreated {
		t.Fatalf("create plugin = %d %s", rec.Code, rec.Body.String())
	}
	if !s.rec.has(aliceAdmin.User, "create", "v1alpha1.Plugin") {
		t.Fatalf("expected userClient create v1alpha1.Plugin, got %+v", s.rec.snapshot())
	}

	var created api.PluginResponse
	if err := json.NewDecoder(rec.Body).Decode(&created); err != nil {
		t.Fatalf("decode created: %v", err)
	}
	if created.Name != "postgres" || created.Ref != ref1 || !created.Enabled {
		t.Fatalf("created = %+v", created)
	}
	if created.PullSecretRef == nil || created.PullSecretRef.Name != "ghcr-creds" {
		t.Fatalf("pullSecretRef = %+v", created.PullSecretRef)
	}
	if created.Scope.Type != moonrakev1alpha1.PluginScopeProjects || !slices.Equal(created.Scope.Projects, []string{"acme"}) {
		t.Fatalf("scope = %+v", created.Scope)
	}
	if !slices.Equal(created.ApprovedCapabilities, []moonrakev1alpha1.PluginCapability{moonrakev1alpha1.PluginCapabilityComponentRead}) {
		t.Fatalf("approvedCapabilities = %+v", created.ApprovedCapabilities)
	}

	// GET single plugin.
	rec = s.do(t, http.MethodGet, "/api/plugins/postgres", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("get plugin = %d %s", rec.Code, rec.Body.String())
	}

	// GET list plugins.
	var list []api.PluginResponse
	rec = s.do(t, http.MethodGet, "/api/plugins", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("list plugins = %d %s", rec.Code, rec.Body.String())
	}
	if err := json.NewDecoder(rec.Body).Decode(&list); err != nil || len(list) != 1 || list[0].Name != "postgres" {
		t.Fatalf("list = %+v, err=%v", list, err)
	}

	// Reject :latest on patch.
	if rec := s.do(t, http.MethodPatch, "/api/plugins/postgres", map[string]any{
		"ref": regHost + "/moonrake/plugin-pg:latest",
	}); rec.Code != http.StatusBadRequest {
		t.Fatalf("patch with :latest = %d %s, want 400", rec.Code, rec.Body.String())
	}

	// Reject invalid capability on patch.
	if rec := s.do(t, http.MethodPatch, "/api/plugins/postgres", map[string]any{
		"approvedCapabilities": []string{"invalid:cap"},
	}); rec.Code != http.StatusBadRequest {
		t.Fatalf("patch with invalid capability = %d %s, want 400", rec.Code, rec.Body.String())
	}

	// PATCH plugin via userClient.
	s.rec.reset()
	disabled := false
	rec = s.do(t, http.MethodPatch, "/api/plugins/postgres", map[string]any{
		"ref":                  ref2,
		"clearPullSecret":      true,
		"scope":                map[string]any{"type": "Cluster"},
		"enabled":              disabled,
		"approvedCapabilities": []string{"component:read", "jobs:run"},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("patch plugin = %d %s", rec.Code, rec.Body.String())
	}
	if !s.rec.has(aliceAdmin.User, "patch", "v1alpha1.Plugin") {
		t.Fatalf("expected userClient patch v1alpha1.Plugin, got %+v", s.rec.snapshot())
	}
	var patched api.PluginResponse
	if err := json.NewDecoder(rec.Body).Decode(&patched); err != nil {
		t.Fatalf("decode patched: %v", err)
	}
	if patched.Ref != ref2 || patched.PullSecretRef != nil || patched.Enabled || patched.Scope.Type != moonrakev1alpha1.PluginScopeCluster {
		t.Fatalf("patched = %+v", patched)
	}
	if !slices.Equal(patched.ApprovedCapabilities, []moonrakev1alpha1.PluginCapability{
		moonrakev1alpha1.PluginCapabilityComponentRead,
		moonrakev1alpha1.PluginCapabilityJobsRun,
	}) {
		t.Fatalf("patched approvedCapabilities = %+v", patched.ApprovedCapabilities)
	}

	// DELETE plugin with no dependents via userClient.
	s.rec.reset()
	if rec := s.do(t, http.MethodDelete, "/api/plugins/postgres", nil); rec.Code != http.StatusNoContent {
		t.Fatalf("delete plugin = %d %s", rec.Code, rec.Body.String())
	}
	if !s.rec.has(aliceAdmin.User, "delete", "v1alpha1.Plugin") {
		t.Fatalf("expected userClient delete v1alpha1.Plugin, got %+v", s.rec.snapshot())
	}
	var gone moonrakev1alpha1.Plugin
	if err := s.cl.Get(context.Background(), client.ObjectKey{Name: "postgres"}, &gone); !apierrors.IsNotFound(err) {
		t.Fatalf("expected plugin deleted, err=%v", err)
	}
}

func TestPluginInspectCapabilityDiffAndIncompatibleAPI(t *testing.T) {
	wantAuth := "Basic " + base64.StdEncoding.EncodeToString([]byte("reguser:regpass"))
	_, regHost, puller := startPluginTestRegistry(t, wantAuth)

	dockerCfg, err := json.Marshal(map[string]any{
		"auths": map[string]any{
			regHost: map[string]string{
				"username": "reguser",
				"password": "regpass",
			},
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	v2Ref := regHost + "/moonrake/plugin-pg:2.0.0"
	v2Caps := []moonrakev1alpha1.PluginCapability{
		moonrakev1alpha1.PluginCapabilityComponentRead,
		moonrakev1alpha1.PluginCapabilityJobsRun,
	}
	v2Digest, err := oci.Push(context.Background(), v2Ref, oci.ArtifactInput{
		Manifest: testPluginManifest("postgres", "2.0.0", "1.0", v2Caps),
	}, oci.PushOptions{Insecure: true, PullSecret: dockerCfg})
	if err != nil {
		t.Fatalf("push v2: %v", err)
	}

	incompatRef := regHost + "/moonrake/plugin-future:3.0.0"
	if _, err := oci.Push(context.Background(), incompatRef, oci.ArtifactInput{
		Manifest: testPluginManifest("future", "3.0.0", "2.0", nil),
	}, oci.PushOptions{Insecure: true, PullSecret: dockerCfg}); err != nil {
		t.Fatalf("push incompat: %v", err)
	}

	installed := &moonrakev1alpha1.Plugin{
		ObjectMeta: metav1.ObjectMeta{Name: "postgres"},
		Spec: moonrakev1alpha1.PluginSpec{
			Ref: regHost + "/moonrake/plugin-pg:1.0.0",
			ApprovedCapabilities: []moonrakev1alpha1.PluginCapability{
				moonrakev1alpha1.PluginCapabilityComponentRead,
			},
		},
	}
	pullSecret := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{Name: "private-oci", Namespace: "moonrake"},
		Type:       corev1.SecretTypeDockerConfigJson,
		Data:       map[string][]byte{corev1.DockerConfigJsonKey: dockerCfg},
	}

	s := newTestServerWithOpts(t, admin, adminPolicy, []api.Option{api.WithPluginRegistry(puller)}, installed, pullSecret)

	// Upgrade inspect computes addedCapabilities (jobs:run only; component:read already approved).
	rec := s.do(t, http.MethodPost, "/api/plugins/inspect", map[string]any{
		"ref":           v2Ref,
		"pullSecretRef": "private-oci",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("inspect v2 = %d %s", rec.Code, rec.Body.String())
	}
	var inspected api.PluginInspectResponse
	if err := json.NewDecoder(rec.Body).Decode(&inspected); err != nil {
		t.Fatalf("decode inspect: %v", err)
	}
	if !inspected.Compatible || inspected.ResolvedDigest != v2Digest {
		t.Fatalf("inspect = %+v", inspected)
	}
	if !slices.Equal(inspected.AddedCapabilities, []moonrakev1alpha1.PluginCapability{moonrakev1alpha1.PluginCapabilityJobsRun}) {
		t.Fatalf("addedCapabilities = %+v, want [jobs:run]", inspected.AddedCapabilities)
	}
	if !slices.Equal(inspected.ExistingApprovedCapabilities, []moonrakev1alpha1.PluginCapability{moonrakev1alpha1.PluginCapabilityComponentRead}) {
		t.Fatalf("existingApprovedCapabilities = %+v", inspected.ExistingApprovedCapabilities)
	}

	// Incompatible pluginApiVersion returns 200 with compatible=false and reason.
	rec = s.do(t, http.MethodPost, "/api/plugins/inspect", map[string]any{
		"ref":           incompatRef,
		"pullSecretRef": map[string]string{"name": "private-oci"},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("inspect incompat = %d %s", rec.Code, rec.Body.String())
	}
	var incompat api.PluginInspectResponse
	if err := json.NewDecoder(rec.Body).Decode(&incompat); err != nil {
		t.Fatalf("decode incompat: %v", err)
	}
	if incompat.Compatible || incompat.IncompatibleReason == "" || incompat.PluginAPIVersion != "2.0" {
		t.Fatalf("incompat = %+v", incompat)
	}

	// Reject :latest.
	if rec := s.do(t, http.MethodPost, "/api/plugins/inspect", map[string]any{
		"ref": regHost + "/moonrake/plugin-pg:latest",
	}); rec.Code != http.StatusBadRequest {
		t.Fatalf("inspect :latest = %d %s, want 400", rec.Code, rec.Body.String())
	}
}

func TestPluginDependentsTreeAndDeleteConflictVsForce(t *testing.T) {
	plugin := &moonrakev1alpha1.Plugin{
		ObjectMeta: metav1.ObjectMeta{
			Name:       "postgres",
			Finalizers: []string{moonrakev1alpha1.FinalizerPlugin},
		},
		Spec: moonrakev1alpha1.PluginSpec{Ref: "ghcr.io/moonrake/plugin-pg:1.0.0"},
	}

	compZeta := component("zeta", "analytics-db")
	compZeta.Labels = map[string]string{moonrakev1alpha1.LabelPlugin: "postgres"}

	compAlphaA := component("alpha", "users-db")
	compAlphaA.Labels = map[string]string{moonrakev1alpha1.LabelPlugin: "postgres"}

	compAlphaB := component("alpha", "billing-db")
	compAlphaB.Labels = map[string]string{moonrakev1alpha1.LabelPlugin: "postgres"}

	// Unrelated component (different plugin) must not appear.
	compOther := component("alpha", "cache")
	compOther.Labels = map[string]string{moonrakev1alpha1.LabelPlugin: "redis"}

	// Instances: users-db exists in staging & production; billing-db has no instances yet;
	// zeta/analytics-db has an instance in prod; plus an orphaned labelled instance in beta-dev.
	instAlphaProd := instance("alpha", "production", "users-db", moonrakev1alpha1.InstanceStatus{})
	instAlphaStage := instance("alpha", "staging", "users-db", moonrakev1alpha1.InstanceStatus{})
	instZetaProd := instance("zeta", "prod", "analytics-db", moonrakev1alpha1.InstanceStatus{})
	instOrphan := instance("beta", "dev", "legacy-db", moonrakev1alpha1.InstanceStatus{})
	instOrphan.Labels = map[string]string{
		moonrakev1alpha1.LabelPlugin:      "postgres",
		moonrakev1alpha1.LabelProject:     "beta",
		moonrakev1alpha1.LabelEnvironment: "dev",
		moonrakev1alpha1.LabelComponent:   "legacy-db",
	}

	objs := []client.Object{
		plugin,
		project("zeta"), project("alpha"), project("beta"),
		environment("zeta", "prod"),
		environment("alpha", "staging"), environment("alpha", "production"),
		environment("beta", "dev"),
		compZeta, compAlphaA, compAlphaB, compOther,
		instAlphaProd, instAlphaStage, instZetaProd, instOrphan,
	}

	s := newTestServer(t, admin, adminPolicy, objs...)

	// GET /api/plugins/postgres/dependents returns deterministic sorted tree.
	rec := s.do(t, http.MethodGet, "/api/plugins/postgres/dependents", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("dependents = %d %s", rec.Code, rec.Body.String())
	}
	var dep api.PluginDependentsResponse
	if err := json.NewDecoder(rec.Body).Decode(&dep); err != nil {
		t.Fatalf("decode dependents: %v", err)
	}
	if dep.Plugin != "postgres" || dep.TotalComponents != 4 {
		t.Fatalf("dependents summary = %+v, want totalComponents=4", dep)
	}
	if len(dep.Projects) != 3 || dep.Projects[0].Project != "alpha" || dep.Projects[1].Project != "beta" || dep.Projects[2].Project != "zeta" {
		t.Fatalf("project order = %+v", dep.Projects)
	}
	alphaEnvs := dep.Projects[0].Environments
	if len(alphaEnvs) != 2 || alphaEnvs[0].Environment != "production" || alphaEnvs[1].Environment != "staging" {
		t.Fatalf("alpha envs = %+v", alphaEnvs)
	}
	if !slices.Equal(alphaEnvs[0].Components, []string{"billing-db", "users-db"}) {
		t.Fatalf("alpha production components = %v", alphaEnvs[0].Components)
	}
	if !slices.Equal(dep.Projects[1].Environments[0].Components, []string{"legacy-db"}) {
		t.Fatalf("beta dev components = %v", dep.Projects[1].Environments)
	}

	// DELETE without force returns 409 Conflict with error + dependents tree.
	s.rec.reset()
	rec = s.do(t, http.MethodDelete, "/api/plugins/postgres", nil)
	if rec.Code != http.StatusConflict {
		t.Fatalf("delete with dependents = %d %s, want 409", rec.Code, rec.Body.String())
	}
	var conflict struct {
		Error struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
		Dependents api.PluginDependentsResponse `json:"dependents"`
	}
	if err := json.NewDecoder(rec.Body).Decode(&conflict); err != nil {
		t.Fatalf("decode conflict: %v", err)
	}
	if conflict.Error.Code != "CONFLICT" || conflict.Error.Message != "Plugin is still in use by components" {
		t.Fatalf("conflict error = %+v", conflict.Error)
	}
	if conflict.Dependents.TotalComponents != 4 || len(conflict.Dependents.Projects) != 3 {
		t.Fatalf("conflict dependents = %+v", conflict.Dependents)
	}
	if s.rec.has(admin.User, "delete", "v1alpha1.Plugin") {
		t.Fatalf("delete without force should not have called Delete")
	}

	// DELETE with ?force=true patches moonrake.io/force-remove="true" and deletes via userClient.
	s.rec.reset()
	rec = s.do(t, http.MethodDelete, "/api/plugins/postgres?force=true", nil)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("force delete = %d %s, want 204", rec.Code, rec.Body.String())
	}
	if !s.rec.has(admin.User, "patch", "v1alpha1.Plugin") || !s.rec.has(admin.User, "delete", "v1alpha1.Plugin") {
		t.Fatalf("expected userClient patch + delete, got %+v", s.rec.snapshot())
	}

	// Because the plugin has a finalizer, fake client keeps it with DeletionTimestamp set;
	// verify the force-remove annotation was persisted!
	var after moonrakev1alpha1.Plugin
	if err := s.cl.Get(context.Background(), client.ObjectKey{Name: "postgres"}, &after); err != nil {
		t.Fatalf("get terminating plugin: %v", err)
	}
	if after.Annotations[moonrakev1alpha1.AnnotationForceRemove] != "true" {
		t.Fatalf("force-remove annotation = %q, want \"true\"", after.Annotations[moonrakev1alpha1.AnnotationForceRemove])
	}
	if after.DeletionTimestamp.IsZero() {
		t.Fatalf("expected DeletionTimestamp to be set after delete")
	}
}

func TestPluginSchemasAndUIAssetServer(t *testing.T) {
	_, regHost, puller := startPluginTestRegistry(t, "")
	ref := regHost + "/moonrake/plugin-pg:1.0.0"

	uiTar, err := oci.BuildTarGz(map[string][]byte{
		"entry.js":                 []byte("export default [];"),
		"assets/backups-abc123.js": []byte("export const panel = 'backups';"),
		"chunks/shared-xyz.js":     []byte("export const shared = true;"),
		"assets/panel.css":         []byte(".pg { display: block; }"),
		"panels/helper.mjs":        []byte("export const helper = true;"),
		"icons/logo.svg":           []byte("<svg></svg>"),
		"meta/manifest.json":       []byte(`{"ok":true}`),
		"bin/engine.wasm":          []byte{0x00, 0x61, 0x73, 0x6d},
	})
	if err != nil {
		t.Fatalf("BuildTarGz: %v", err)
	}

	digest, err := oci.Push(context.Background(), ref, oci.ArtifactInput{
		Manifest: testPluginManifest("postgres", "1.0.0", "1.0", nil),
		UI:       uiTar,
	}, oci.PushOptions{Insecure: true})
	if err != nil {
		t.Fatalf("push: %v", err)
	}

	plugin := &moonrakev1alpha1.Plugin{
		ObjectMeta: metav1.ObjectMeta{Name: "postgres"},
		Spec:       moonrakev1alpha1.PluginSpec{Ref: ref},
		Status: moonrakev1alpha1.PluginStatus{
			Phase:          moonrakev1alpha1.PluginPhaseReady,
			ResolvedDigest: digest,
			UIEntry:        "entry.js",
			Panels: []moonrakev1alpha1.PluginPanelSummary{{
				ID:             "backups",
				Title:          "Backups",
				ComponentTypes: []string{"postgres"},
			}},
		},
	}

	s := newTestServerWithOpts(t, admin, adminPolicy, []api.Option{api.WithPluginRegistry(puller)}, plugin)

	// GET /api/plugins/{name} exposes uiEntry and slimmed panels without entrypoint/requiredAction.
	pluginRec := s.do(t, http.MethodGet, "/api/plugins/postgres", nil)
	if pluginRec.Code != http.StatusOK {
		t.Fatalf("get plugin = %d %s", pluginRec.Code, pluginRec.Body.String())
	}
	var rawPlugin map[string]any
	if err := json.Unmarshal(pluginRec.Body.Bytes(), &rawPlugin); err != nil {
		t.Fatalf("decode raw plugin: %v", err)
	}
	rawStatus, _ := rawPlugin["status"].(map[string]any)
	if rawStatus["uiEntry"] != "entry.js" {
		t.Fatalf("status.uiEntry = %v, want entry.js", rawStatus["uiEntry"])
	}
	rawPanels, _ := rawStatus["panels"].([]any)
	if len(rawPanels) != 1 {
		t.Fatalf("status.panels = %+v, want 1 panel", rawPanels)
	}
	panelObj, _ := rawPanels[0].(map[string]any)
	if _, hasEP := panelObj["entrypoint"]; hasEP {
		t.Fatalf("panel summary must not include entrypoint: %+v", panelObj)
	}
	if _, hasRA := panelObj["requiredAction"]; hasRA {
		t.Fatalf("panel summary must not include requiredAction: %+v", panelObj)
	}

	// Schema endpoint returns raw JSON Schema 2020-12.
	rec := s.do(t, http.MethodGet, "/api/plugins/postgres/schemas/postgres", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("get schema = %d %s", rec.Code, rec.Body.String())
	}
	if ct := rec.Header().Get("Content-Type"); ct != "application/json" {
		t.Fatalf("schema content-type = %q, want application/json", ct)
	}
	var schema map[string]any
	if err := json.NewDecoder(rec.Body).Decode(&schema); err != nil {
		t.Fatalf("decode schema: %v", err)
	}
	if schema["$schema"] != "https://json-schema.org/draft/2020-12/schema" {
		t.Fatalf("schema = %+v", schema)
	}

	// Unknown component type returns 404.
	if rec := s.do(t, http.MethodGet, "/api/plugins/postgres/schemas/unknown", nil); rec.Code != http.StatusNotFound {
		t.Fatalf("unknown schema = %d, want 404", rec.Code)
	}

	// Schema endpoint falls back to spec.ref when status.resolvedDigest is empty.
	unresolvedPlugin := &moonrakev1alpha1.Plugin{
		ObjectMeta: metav1.ObjectMeta{Name: "postgres-pending"},
		Spec:       moonrakev1alpha1.PluginSpec{Ref: ref},
	}
	if err := s.cl.Create(context.Background(), unresolvedPlugin); err != nil {
		t.Fatalf("create unresolved plugin: %v", err)
	}
	if rec := s.do(t, http.MethodGet, "/api/plugins/postgres-pending/schemas/postgres", nil); rec.Code != http.StatusOK {
		t.Fatalf("schema fallback to spec.ref = %d %s, want 200", rec.Code, rec.Body.String())
	}

	// UI assets (entry.js + nested Vite chunks & CSS) served with correct Content-Type and immutable Cache-Control.
	for _, tc := range []struct {
		path   string
		wantCT string
		substr string
	}{
		{"entry.js", "application/javascript; charset=utf-8", "export default"},
		{"assets/backups-abc123.js", "application/javascript; charset=utf-8", "backups"},
		{"chunks/shared-xyz.js", "application/javascript; charset=utf-8", "shared"},
		{"assets/panel.css", "text/css; charset=utf-8", ".pg"},
		{"panels/helper.mjs", "application/javascript; charset=utf-8", "helper"},
		{"icons/logo.svg", "image/svg+xml", "<svg>"},
		{"meta/manifest.json", "application/json; charset=utf-8", `"ok":true`},
		{"bin/engine.wasm", "application/wasm", "asm"},
	} {
		rec := s.do(t, http.MethodGet, "/api/plugins/postgres/"+digest+"/ui/"+tc.path, nil)
		if rec.Code != http.StatusOK {
			t.Fatalf("GET ui/%s = %d %s", tc.path, rec.Code, rec.Body.String())
		}
		if ct := rec.Header().Get("Content-Type"); ct != tc.wantCT {
			t.Errorf("ui/%s Content-Type = %q, want %q", tc.path, ct, tc.wantCT)
		}
		if cc := rec.Header().Get("Cache-Control"); cc != "public, max-age=31536000, immutable" {
			t.Errorf("ui/%s Cache-Control = %q", tc.path, cc)
		}
		if !strings.Contains(rec.Body.String(), tc.substr) {
			t.Errorf("ui/%s body = %q, want substr %q", tc.path, rec.Body.String(), tc.substr)
		}
	}

	// Mismatched digest is rejected with 404 (prevents digest probing).
	wrongDigest := "sha256:" + strings.Repeat("0", 64)
	if rec := s.do(t, http.MethodGet, "/api/plugins/postgres/"+wrongDigest+"/ui/panels/backups.js", nil); rec.Code != http.StatusNotFound {
		t.Fatalf("mismatched digest = %d %s, want 404", rec.Code, rec.Body.String())
	}

	// Path traversal attempts are rejected.
	for _, bad := range []string{
		"/api/plugins/postgres/" + digest + "/ui/%2e%2e/manifest.json",
		"/api/plugins/postgres/" + digest + "/ui/panels/%2e%2e/%2e%2e/manifest.json",
		"/api/plugins/postgres/" + digest + "/ui/..%5cmanifest.json",
	} {
		rec := s.do(t, http.MethodGet, bad, nil)
		if rec.Code != http.StatusBadRequest {
			t.Errorf("traversal %s = %d %s, want 400", bad, rec.Code, rec.Body.String())
		}
	}

	// Missing UI file returns 404.
	if rec := s.do(t, http.MethodGet, "/api/plugins/postgres/"+digest+"/ui/panels/missing.js", nil); rec.Code != http.StatusNotFound {
		t.Fatalf("missing ui file = %d, want 404", rec.Code)
	}

	// Disabled plugin must NOT serve UI bundles even when Ready and digest matches.
	disabled := false
	disabledPlugin := &moonrakev1alpha1.Plugin{
		ObjectMeta: metav1.ObjectMeta{Name: "postgres-disabled"},
		Spec:       moonrakev1alpha1.PluginSpec{Ref: ref, Enabled: &disabled},
		Status: moonrakev1alpha1.PluginStatus{
			Phase:          moonrakev1alpha1.PluginPhaseReady,
			ResolvedDigest: digest,
			UIEntry:        "entry.js",
		},
	}
	if err := s.cl.Create(context.Background(), disabledPlugin); err != nil {
		t.Fatalf("create disabled plugin: %v", err)
	}
	if rec := s.do(t, http.MethodGet, "/api/plugins/postgres-disabled/"+digest+"/ui/entry.js", nil); rec.Code != http.StatusNotFound {
		t.Fatalf("disabled plugin ui = %d %s, want 404", rec.Code, rec.Body.String())
	}

	// Non-Ready plugin (e.g. PendingApproval or Degraded) must NOT serve UI bundles.
	for _, phase := range []moonrakev1alpha1.PluginPhase{
		moonrakev1alpha1.PluginPhasePendingApproval,
		moonrakev1alpha1.PluginPhaseDegraded,
		moonrakev1alpha1.PluginPhasePending,
	} {
		pName := "postgres-phase-" + strings.ToLower(string(phase))
		unready := &moonrakev1alpha1.Plugin{
			ObjectMeta: metav1.ObjectMeta{Name: pName},
			Spec:       moonrakev1alpha1.PluginSpec{Ref: ref},
			Status: moonrakev1alpha1.PluginStatus{
				Phase:          phase,
				ResolvedDigest: digest,
				UIEntry:        "entry.js",
			},
		}
		if err := s.cl.Create(context.Background(), unready); err != nil {
			t.Fatalf("create %s plugin: %v", phase, err)
		}
		if rec := s.do(t, http.MethodGet, "/api/plugins/"+pName+"/"+digest+"/ui/entry.js", nil); rec.Code != http.StatusNotFound {
			t.Fatalf("phase %s plugin ui = %d %s, want 404", phase, rec.Code, rec.Body.String())
		}
	}
}

func TestProjectScopedViewerCanLoadPluginSchemasAndUIBundles(t *testing.T) {
	_, regHost, puller := startPluginTestRegistry(t, "")
	ref := regHost + "/moonrake/plugin-pg:1.0.0"

	uiTar, err := oci.BuildTarGz(map[string][]byte{
		"entry.js":                 []byte("export default [];"),
		"assets/backups-abc123.js": []byte("export const panel = 'backups';"),
	})
	if err != nil {
		t.Fatalf("BuildTarGz: %v", err)
	}
	digest, err := oci.Push(context.Background(), ref, oci.ArtifactInput{
		Manifest: testPluginManifest("postgres", "1.0.0", "1.0", nil),
		UI:       uiTar,
	}, oci.PushOptions{Insecure: true})
	if err != nil {
		t.Fatalf("push: %v", err)
	}

	objs := []client.Object{
		project("acme"),
		project("other"),
		&moonrakev1alpha1.Plugin{
			ObjectMeta: metav1.ObjectMeta{Name: "cluster-pg"},
			Spec: moonrakev1alpha1.PluginSpec{
				Ref:   ref,
				Scope: moonrakev1alpha1.PluginScope{Type: moonrakev1alpha1.PluginScopeCluster},
			},
			Status: moonrakev1alpha1.PluginStatus{
				Phase:          moonrakev1alpha1.PluginPhaseReady,
				ResolvedDigest: digest,
				UIEntry:        "entry.js",
			},
		},
		&moonrakev1alpha1.Plugin{
			ObjectMeta: metav1.ObjectMeta{Name: "acme-pg"},
			Spec: moonrakev1alpha1.PluginSpec{
				Ref:   ref,
				Scope: moonrakev1alpha1.PluginScope{Type: moonrakev1alpha1.PluginScopeProjects, Projects: []string{"acme"}},
			},
			Status: moonrakev1alpha1.PluginStatus{
				Phase:          moonrakev1alpha1.PluginPhaseReady,
				ResolvedDigest: digest,
				UIEntry:        "entry.js",
			},
		},
		&moonrakev1alpha1.Plugin{
			ObjectMeta: metav1.ObjectMeta{Name: "other-pg"},
			Spec: moonrakev1alpha1.PluginSpec{
				Ref:   ref,
				Scope: moonrakev1alpha1.PluginScope{Type: moonrakev1alpha1.PluginScopeProjects, Projects: []string{"other"}},
			},
			Status: moonrakev1alpha1.PluginStatus{
				Phase:          moonrakev1alpha1.PluginPhaseReady,
				ResolvedDigest: digest,
				UIEntry:        "entry.js",
			},
		},
	}

	// Alice is ONLY a project viewer of "acme" (zero cluster plugin RBAC).
	viewerPolicy := authztest.Policy{
		{Subject: "oidc:alice", Verb: "list", Group: "moonrake.io", Resource: "components", Namespace: "acme"},
	}
	s := newTestServerWithOpts(t, alice, viewerPolicy, []api.Option{api.WithPluginRegistry(puller)}, objs...)

	// Cluster-scoped and acme-scoped schemas & UI bundles succeed with or without ?project=acme.
	for _, path := range []string{
		"/api/plugins/cluster-pg/schemas/postgres",
		"/api/plugins/cluster-pg/schemas/postgres?project=acme",
		"/api/plugins/acme-pg/schemas/postgres",
		"/api/plugins/acme-pg/schemas/postgres?project=acme",
		"/api/plugins/cluster-pg/" + digest + "/ui/entry.js",
		"/api/plugins/cluster-pg/" + digest + "/ui/assets/backups-abc123.js",
		"/api/plugins/acme-pg/" + digest + "/ui/entry.js?project=acme",
	} {
		rec := s.do(t, http.MethodGet, path, nil)
		if rec.Code != http.StatusOK {
			t.Fatalf("GET %s as acme viewer = %d %s, want 200", path, rec.Code, rec.Body.String())
		}
	}

	// Plugin scoped exclusively to "other" is forbidden for acme-only viewer.
	for _, path := range []string{
		"/api/plugins/other-pg/schemas/postgres",
		"/api/plugins/other-pg/schemas/postgres?project=acme",
		"/api/plugins/other-pg/" + digest + "/ui/entry.js",
		"/api/plugins/other-pg/" + digest + "/ui/entry.js?project=acme",
	} {
		rec := s.do(t, http.MethodGet, path, nil)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("GET %s as acme viewer = %d %s, want 403", path, rec.Code, rec.Body.String())
		}
	}

	// Asking with ?project=other returns 404 because alice cannot view "other".
	if rec := s.do(t, http.MethodGet, "/api/plugins/other-pg/schemas/postgres?project=other", nil); rec.Code != http.StatusNotFound {
		t.Fatalf("GET other-pg schema ?project=other = %d, want 404", rec.Code)
	}

	// User with NO project access at all gets 403.
	noAccess := newTestServerWithOpts(t, alice, nil, []api.Option{api.WithPluginRegistry(puller)}, objs...)
	if rec := noAccess.do(t, http.MethodGet, "/api/plugins/cluster-pg/schemas/postgres", nil); rec.Code != http.StatusForbidden {
		t.Fatalf("GET schema without project access = %d, want 403", rec.Code)
	}
	if rec := noAccess.do(t, http.MethodGet, "/api/plugins/cluster-pg/"+digest+"/ui/entry.js", nil); rec.Code != http.StatusForbidden {
		t.Fatalf("GET ui without project access = %d, want 403", rec.Code)
	}
}

func TestListPluginsProjectScopeFilteringAndCapabilities(t *testing.T) {
	objs := []client.Object{
		project("acme"),
		project("other"),
		&moonrakev1alpha1.Plugin{
			ObjectMeta: metav1.ObjectMeta{Name: "cluster-wide"},
			Spec:       moonrakev1alpha1.PluginSpec{Ref: "ghcr.io/moonrake/a:1.0.0", Scope: moonrakev1alpha1.PluginScope{Type: moonrakev1alpha1.PluginScopeCluster}},
			Status: moonrakev1alpha1.PluginStatus{
				Phase:       moonrakev1alpha1.PluginPhaseReady,
				Version:     "1.0.0",
				DisplayName: "Cluster Wide",
				Description: "Available to every project",
			},
		},
		&moonrakev1alpha1.Plugin{
			ObjectMeta: metav1.ObjectMeta{Name: "acme-only"},
			Spec:       moonrakev1alpha1.PluginSpec{Ref: "ghcr.io/moonrake/b:1.0.0", Scope: moonrakev1alpha1.PluginScope{Type: moonrakev1alpha1.PluginScopeProjects, Projects: []string{"acme"}}},
		},
		&moonrakev1alpha1.Plugin{
			ObjectMeta: metav1.ObjectMeta{Name: "other-only"},
			Spec:       moonrakev1alpha1.PluginSpec{Ref: "ghcr.io/moonrake/c:1.0.0", Scope: moonrakev1alpha1.PluginScope{Type: moonrakev1alpha1.PluginScopeProjects, Projects: []string{"other"}}},
		},
	}

	// Alice is only a viewer of project "acme" (no cluster plugins RBAC).
	viewerPolicy := authztest.Policy{
		{Subject: "oidc:alice", Verb: "list", Group: "moonrake.io", Resource: "components", Namespace: "acme"},
	}
	s := newTestServer(t, alice, viewerPolicy, objs...)

	// Cluster-wide GET /api/plugins is forbidden for project-only viewer.
	if rec := s.do(t, http.MethodGet, "/api/plugins", nil); rec.Code != http.StatusForbidden {
		t.Fatalf("GET /api/plugins as project viewer = %d, want 403", rec.Code)
	}

	// ?project=acme succeeds and returns only cluster-wide + acme-only plugins.
	rec := s.do(t, http.MethodGet, "/api/plugins?project=acme", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/plugins?project=acme = %d %s", rec.Code, rec.Body.String())
	}
	var got []api.PluginResponse
	if err := json.NewDecoder(rec.Body).Decode(&got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	var names []string
	for _, p := range got {
		names = append(names, p.Name)
	}
	if !slices.Equal(names, []string{"acme-only", "cluster-wide"}) {
		t.Fatalf("scoped plugins = %v, want [acme-only cluster-wide]", names)
	}
	if got[1].Status.DisplayName != "Cluster Wide" || got[1].Status.Description != "Available to every project" {
		t.Fatalf("cluster-wide status displayName/description = %q / %q", got[1].Status.DisplayName, got[1].Status.Description)
	}

	// ?project=other is denied because alice cannot view "other".
	if rec := s.do(t, http.MethodGet, "/api/plugins?project=other", nil); rec.Code != http.StatusNotFound {
		t.Fatalf("GET /api/plugins?project=other = %d, want 404", rec.Code)
	}

	// GlobalCapabilities exposes plugins.list and plugins.manage accurately.
	readOnlyPolicy := authztest.Policy{
		{Subject: "oidc:alice", Verb: "list", Group: "moonrake.io", Resource: "plugins", Namespace: ""},
	}
	roSrv := newTestServer(t, alice, readOnlyPolicy)
	roHandler := api.New(roSrv.cl, nil, authz.NewSAR(roSrv.cs, 0), "moonrake")
	caps, err := roHandler.GlobalCapabilities(context.Background(), alice)
	if err != nil {
		t.Fatalf("GlobalCapabilities: %v", err)
	}
	if !caps["plugins.list"] || caps["plugins.manage"] {
		t.Fatalf("read-only plugin caps = %+v, want plugins.list=true, plugins.manage=false", caps)
	}

	adminSrv := newTestServer(t, admin, adminPolicy)
	adminHandler := api.New(adminSrv.cl, nil, authz.NewSAR(adminSrv.cs, 0), "moonrake")
	adminCaps, err := adminHandler.GlobalCapabilities(context.Background(), admin)
	if err != nil {
		t.Fatalf("admin GlobalCapabilities: %v", err)
	}
	if !adminCaps["plugins.list"] || !adminCaps["plugins.manage"] {
		t.Fatalf("admin plugin caps = %+v, want both true", adminCaps)
	}
}
