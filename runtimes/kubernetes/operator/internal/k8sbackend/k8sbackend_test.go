package k8sbackend

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	clientgoscheme "k8s.io/client-go/kubernetes/scheme"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"

	"github.com/moonrakeproject/moonrake/packages/core/oci"
	coreworkload "github.com/moonrakeproject/moonrake/packages/core/workload"
	v1alpha1 "github.com/moonrakeproject/moonrake/state/crd/api/v1alpha1"
)

func testScheme(t *testing.T) *runtime.Scheme {
	t.Helper()
	s := runtime.NewScheme()
	if err := clientgoscheme.AddToScheme(s); err != nil {
		t.Fatalf("add clientgo scheme: %v", err)
	}
	if err := v1alpha1.AddToScheme(s); err != nil {
		t.Fatalf("add v1alpha1 scheme: %v", err)
	}
	return s
}

func testRESTMapper() meta.RESTMapper {
	mapper := meta.NewDefaultRESTMapper([]schema.GroupVersion{
		{Group: "", Version: "v1"},
		{Group: "apps", Version: "v1"},
		{Group: "rbac.authorization.k8s.io", Version: "v1"},
		{Group: "postgresql.cnpg.io", Version: "v1"},
		{Group: "example.io", Version: "v1"},
	})
	mapper.Add(schema.GroupVersionKind{Group: "", Version: "v1", Kind: "ConfigMap"}, meta.RESTScopeNamespace)
	mapper.Add(schema.GroupVersionKind{Group: "", Version: "v1", Kind: "Service"}, meta.RESTScopeNamespace)
	mapper.Add(schema.GroupVersionKind{Group: "", Version: "v1", Kind: "Secret"}, meta.RESTScopeNamespace)
	mapper.Add(schema.GroupVersionKind{Group: "", Version: "v1", Kind: "Namespace"}, meta.RESTScopeRoot)
	mapper.Add(schema.GroupVersionKind{Group: "", Version: "v1", Kind: "ServiceAccount"}, meta.RESTScopeNamespace)
	mapper.Add(schema.GroupVersionKind{Group: "apps", Version: "v1", Kind: "Deployment"}, meta.RESTScopeNamespace)
	mapper.Add(schema.GroupVersionKind{Group: "apps", Version: "v1", Kind: "StatefulSet"}, meta.RESTScopeNamespace)
	mapper.Add(schema.GroupVersionKind{Group: "rbac.authorization.k8s.io", Version: "v1", Kind: "Role"}, meta.RESTScopeNamespace)
	mapper.Add(schema.GroupVersionKind{Group: "rbac.authorization.k8s.io", Version: "v1", Kind: "ClusterRole"}, meta.RESTScopeRoot)
	mapper.Add(schema.GroupVersionKind{Group: "postgresql.cnpg.io", Version: "v1", Kind: "Cluster"}, meta.RESTScopeNamespace)
	mapper.Add(schema.GroupVersionKind{Group: "example.io", Version: "v1", Kind: "Widget"}, meta.RESTScopeNamespace)
	return mapper
}

func TestSecurityGuard(t *testing.T) {
	t.Parallel()
	mapper := testRESTMapper()

	makeObj := func(raw map[string]any) *unstructured.Unstructured {
		return &unstructured.Unstructured{Object: raw}
	}

	cases := []struct {
		name               string
		obj                *unstructured.Unstructured
		declaredCRDs       []ResourceRef
		approvedCRDs       []string
		allowedBuiltInGVKs []string
		wantErr            string
	}{
		{
			name: "allows safe Deployment",
			obj: makeObj(map[string]any{
				"apiVersion": "apps/v1",
				"kind":       "Deployment",
				"metadata":   map[string]any{"name": "app"},
				"spec": map[string]any{
					"template": map[string]any{
						"spec": map[string]any{
							"containers": []any{map[string]any{"name": "web", "image": "nginx:1.27"}},
						},
					},
				},
			}),
		},
		{
			name: "rejects RBAC Role",
			obj: makeObj(map[string]any{
				"apiVersion": "rbac.authorization.k8s.io/v1",
				"kind":       "Role",
				"metadata":   map[string]any{"name": "evil"},
			}),
			wantErr: "forbidden",
		},
		{
			name: "rejects ServiceAccount",
			obj: makeObj(map[string]any{
				"apiVersion": "v1",
				"kind":       "ServiceAccount",
				"metadata":   map[string]any{"name": "evil"},
			}),
			wantErr: "forbidden",
		},
		{
			name: "rejects Namespace",
			obj: makeObj(map[string]any{
				"apiVersion": "v1",
				"kind":       "Namespace",
				"metadata":   map[string]any{"name": "other"},
			}),
			wantErr: "forbidden",
		},
		{
			name: "rejects cross-namespace object",
			obj: makeObj(map[string]any{
				"apiVersion": "v1",
				"kind":       "ConfigMap",
				"metadata":   map[string]any{"name": "cm", "namespace": "kube-system"},
			}),
			wantErr: "outside instance namespace",
		},
		{
			name: "rejects reserved Secret name",
			obj: makeObj(map[string]any{
				"apiVersion": "v1",
				"kind":       "Secret",
				"metadata":   map[string]any{"name": "moonrake-environment-variables"},
			}),
			wantErr: "Moonrake-reserved",
		},
		{
			name: "rejects unprefixed Secret",
			obj: makeObj(map[string]any{
				"apiVersion": "v1",
				"kind":       "Secret",
				"metadata":   map[string]any{"name": "other-secret"},
			}),
			wantErr: "prefixed",
		},
		{
			name: "rejects privileged container",
			obj: makeObj(map[string]any{
				"apiVersion": "apps/v1",
				"kind":       "Deployment",
				"metadata":   map[string]any{"name": "app"},
				"spec": map[string]any{
					"template": map[string]any{
						"spec": map[string]any{
							"containers": []any{map[string]any{
								"name":            "web",
								"securityContext": map[string]any{"privileged": true},
							}},
						},
					},
				},
			}),
			wantErr: "privileged=true",
		},
		{
			name: "rejects hostNetwork",
			obj: makeObj(map[string]any{
				"apiVersion": "apps/v1",
				"kind":       "Deployment",
				"metadata":   map[string]any{"name": "app"},
				"spec": map[string]any{
					"template": map[string]any{
						"spec": map[string]any{"hostNetwork": true},
					},
				},
			}),
			wantErr: "hostNetwork=true",
		},
		{
			name: "rejects helm hook",
			obj: makeObj(map[string]any{
				"apiVersion": "v1",
				"kind":       "ConfigMap",
				"metadata": map[string]any{
					"name":        "cm",
					"annotations": map[string]any{"helm.sh/hook": "pre-install"},
				},
			}),
			wantErr: "helm.sh/hook",
		},
		{
			name: "rejects unapproved CRD",
			obj: makeObj(map[string]any{
				"apiVersion": "postgresql.cnpg.io/v1",
				"kind":       "Cluster",
				"metadata":   map[string]any{"name": "pg"},
			}),
			declaredCRDs: []ResourceRef{{APIVersion: "postgresql.cnpg.io/v1", Kind: "Cluster"}},
			wantErr:      "not approved",
		},
		{
			name: "allows declared and approved CRD",
			obj: makeObj(map[string]any{
				"apiVersion": "postgresql.cnpg.io/v1",
				"kind":       "Cluster",
				"metadata":   map[string]any{"name": "pg"},
			}),
			declaredCRDs: []ResourceRef{{APIVersion: "postgresql.cnpg.io/v1", Kind: "Cluster"}},
			approvedCRDs: []string{"postgresql.cnpg.io/v1/Cluster"},
		},
		{
			name: "allows explicitly listed built-in GVK",
			obj: makeObj(map[string]any{
				"apiVersion": "postgresql.cnpg.io/v1",
				"kind":       "Cluster",
				"metadata":   map[string]any{"name": "pg"},
			}),
			allowedBuiltInGVKs: []string{"postgresql.cnpg.io/v1/Cluster"},
		},
		{
			name: "rejects unlisted non-default CRD even when another built-in GVK is allowed",
			obj: makeObj(map[string]any{
				"apiVersion": "example.io/v1",
				"kind":       "Widget",
				"metadata":   map[string]any{"name": "evil"},
			}),
			allowedBuiltInGVKs: []string{"postgresql.cnpg.io/v1/Cluster"},
			wantErr:            "not declared in requiredResources",
		},
		{
			name: "rejects hard-denied RBAC Role even if listed in AllowedBuiltInGVKs",
			obj: makeObj(map[string]any{
				"apiVersion": "rbac.authorization.k8s.io/v1",
				"kind":       "Role",
				"metadata":   map[string]any{"name": "evil"},
			}),
			allowedBuiltInGVKs: []string{"rbac.authorization.k8s.io/v1/Role"},
			wantErr:            "forbidden",
		},
		{
			name: "rejects hard-denied ServiceAccount even if listed in AllowedBuiltInGVKs",
			obj: makeObj(map[string]any{
				"apiVersion": "v1",
				"kind":       "ServiceAccount",
				"metadata":   map[string]any{"name": "evil"},
			}),
			allowedBuiltInGVKs: []string{"v1/ServiceAccount"},
			wantErr:            "forbidden",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := ValidateObject(ValidateObjectArgs{
				Object:             tc.obj,
				InstanceName:       "pg",
				Namespace:          "demo-prod",
				RESTMapper:         mapper,
				DeclaredCRDs:       tc.declaredCRDs,
				ApprovedCRDs:       tc.approvedCRDs,
				AllowedBuiltInGVKs: tc.allowedBuiltInGVKs,
			})
			if tc.wantErr == "" && err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if tc.wantErr != "" {
				if err == nil || !strings.Contains(err.Error(), tc.wantErr) {
					t.Fatalf("got err=%v, want substring %q", err, tc.wantErr)
				}
			}
		})
	}
}

func TestReconcileManifestsPruneAndOutputs(t *testing.T) {
	t.Parallel()

	scheme := testScheme(t)
	mapper := testRESTMapper()

	inst := &v1alpha1.Instance{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "pg",
			Namespace: "demo-prod",
			UID:       types.UID("inst-uid-1"),
		},
		Spec: v1alpha1.InstanceSpec{Component: "pg"},
	}
	comp := &v1alpha1.Component{
		ObjectMeta: metav1.ObjectMeta{Name: "pg", Namespace: "demo"},
	}
	// Pre-create operator-generated Secret <instance>-app simulating CNPG.
	appSecret := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{Name: "pg-app", Namespace: "demo-prod"},
		Data: map[string][]byte{
			"username": []byte("app"),
			"password": []byte("s3cr3t"),
			"uri":      []byte("postgresql://app:s3cr3t@pg-rw.demo-prod.svc:5432/app"),
		},
	}

	c := fake.NewClientBuilder().WithScheme(scheme).WithObjects(inst, appSecret).Build()

	artifact := &oci.CachedArtifact{
		RuntimeFiles: map[string]map[string][]byte{
			"kubernetes": {
				"manifests/app.yaml": []byte(`apiVersion: v1
kind: ConfigMap
metadata:
  name: {{ .instance }}-cfg
data:
  mode: {{ .settings.mode }}
{{ if .settings.extraService }}
---
apiVersion: v1
kind: Service
metadata:
  name: {{ .instance }}-extra
spec:
  ports:
    - name: http
      port: 8080
{{ end }}
`),
			},
		},
	}

	cfg := &Config{
		Type:      TypeManifests,
		Manifests: []string{"manifests/app.yaml"},
		PodSelector: map[string]string{
			"cnpg.io/cluster": "{{ .instance }}",
		},
	}
	outputs := []oci.OutputManifest{
		{Name: "PGHOST", Value: "{{ .instance }}-rw.{{ .namespace }}.svc"},
		{
			Name:      "DATABASE_URL",
			Sensitive: true,
			Backends: map[string]json.RawMessage{
				RuntimeName: json.RawMessage(`{"fromSecret":{"name":"{{ .instance }}-app","key":"uri"}}`),
			},
		},
	}

	// Pass 1: apply both ConfigMap and Service.
	res, err := Reconcile(context.Background(), ReconcileArgs{
		Client:      c,
		APIReader:   c,
		Scheme:      scheme,
		RESTMapper:  mapper,
		Instance:    inst,
		Component:   comp,
		Environment: "prod",
		Project:     "demo",
		Plugin:      "cnpg",
		Artifact:    artifact,
		Config:      cfg,
		Settings:    map[string]any{"mode": "ha", "extraService": true},
		Outputs:     outputs,
	})
	if err != nil {
		t.Fatalf("Reconcile pass 1: %v", err)
	}
	if res.Outputs.StatusOutputs["PGHOST"].Value != "pg-rw.demo-prod.svc" {
		t.Errorf("PGHOST = %+v", res.Outputs.StatusOutputs["PGHOST"])
	}
	if !res.Outputs.StatusOutputs["DATABASE_URL"].Sensitive || string(res.Outputs.SecretData["DATABASE_URL"]) != "postgresql://app:s3cr3t@pg-rw.demo-prod.svc:5432/app" {
		t.Errorf("DATABASE_URL not extracted properly: %+v", res.Outputs)
	}
	if res.Runtime.PodSelector["cnpg.io/cluster"] != "pg" {
		t.Errorf("PodSelector = %v, want cnpg.io/cluster=pg", res.Runtime.PodSelector)
	}

	var svc corev1.Service
	if err := c.Get(context.Background(), client.ObjectKey{Namespace: "demo-prod", Name: "pg-extra"}, &svc); err != nil {
		t.Fatalf("expected pg-extra Service after pass 1: %v", err)
	}

	// Pass 2: disable extraService -> verify pg-extra Service is pruned!
	if _, err := Reconcile(context.Background(), ReconcileArgs{
		Client:      c,
		APIReader:   c,
		Scheme:      scheme,
		RESTMapper:  mapper,
		Instance:    inst,
		Component:   comp,
		Environment: "prod",
		Project:     "demo",
		Plugin:      "cnpg",
		Artifact:    artifact,
		Config:      cfg,
		Settings:    map[string]any{"mode": "ha", "extraService": false},
		Outputs:     outputs,
	}); err != nil {
		t.Fatalf("Reconcile pass 2: %v", err)
	}
	if err := c.Get(context.Background(), client.ObjectKey{Namespace: "demo-prod", Name: "pg-extra"}, &svc); err == nil {
		t.Fatal("expected pg-extra Service to be pruned after pass 2")
	}
}

func TestRenderHelmChartOffline(t *testing.T) {
	t.Parallel()

	dir := t.TempDir()
	chartDir := filepath.Join(dir, "runtimes", "kubernetes", "charts", "demo")
	if err := os.MkdirAll(filepath.Join(chartDir, "templates"), 0o750); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(chartDir, "Chart.yaml"), []byte("apiVersion: v2\nname: demo\nversion: 0.1.0\n"), 0o640); err != nil {
		t.Fatalf("write Chart.yaml: %v", err)
	}
	if err := os.WriteFile(filepath.Join(chartDir, "values.yaml"), []byte("replicas: 1\n"), 0o640); err != nil {
		t.Fatalf("write values.yaml: %v", err)
	}
	if err := os.WriteFile(filepath.Join(chartDir, "templates", "deploy.yaml"), []byte(`apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ .Release.Name }}
spec:
  replicas: {{ .Values.replicas }}
  template:
    spec:
      containers:
        - name: app
          image: nginx:1.27
`), 0o640); err != nil {
		t.Fatalf("write deploy.yaml: %v", err)
	}

	artifact := &oci.CachedArtifact{Dir: dir}
	objs, err := RenderHelmChart(artifact, &HelmConfig{
		Chart:  "charts/demo",
		Values: map[string]any{"replicas": "{{ .settings.replicas }}"},
	}, "web", "demo-prod", map[string]any{
		"settings": map[string]any{"replicas": 3},
	})
	if err != nil {
		t.Fatalf("RenderHelmChart: %v", err)
	}
	if len(objs) != 1 {
		t.Fatalf("got %d objects, want 1", len(objs))
	}
	reps, _, _ := unstructured.NestedInt64(objs[0].Object, "spec", "replicas")
	if reps != 3 {
		t.Errorf("replicas = %d, want 3", reps)
	}
}

func TestReconcileCoreResources(t *testing.T) {
	t.Parallel()

	scheme := testScheme(t)
	mapper := testRESTMapper()
	inst := &v1alpha1.Instance{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "db",
			Namespace: "demo-prod",
			UID:       types.UID("uid-db"),
		},
		Spec: v1alpha1.InstanceSpec{Component: "db"},
	}
	comp := &v1alpha1.Component{
		ObjectMeta: metav1.ObjectMeta{Name: "db", Namespace: "demo"},
	}
	c := fake.NewClientBuilder().WithScheme(scheme).WithObjects(inst).Build()

	res, err := ReconcileCoreResource(context.Background(), ReconcileCoreResourceArgs{
		ReconcileArgs: ReconcileArgs{
			Client:      c,
			APIReader:   c,
			Scheme:      scheme,
			RESTMapper:  mapper,
			Instance:    inst,
			Component:   comp,
			Environment: "prod",
			Project:     "demo",
			Plugin:      "moonrake",
			Settings:    map[string]any{"version": "17", "database": "app", "username": "postgres", "storageSize": "10Gi"},
			Outputs: []oci.OutputManifest{
				{Name: "PGHOST", Value: "{{ .resource.host }}"},
				{Name: "PGPASSWORD", Value: "{{ .resource.password }}", Sensitive: true},
				{Name: "DATABASE_URL", Value: "{{ .resource.url }}", Sensitive: true},
			},
		},
		CoreSpec: oci.CoreResourceSpec{
			Kind: oci.CoreResourceDatabase,
			Database: &oci.DatabaseResourceSpec{
				Engine:      oci.DatabaseEnginePostgres,
				Version:     "{{ .settings.version }}",
				Database:    "{{ .settings.database }}",
				Username:    "{{ .settings.username }}",
				StorageSize: "{{ .settings.storageSize }}",
			},
		},
	})
	if err != nil {
		t.Fatalf("ReconcileCoreResource: %v", err)
	}
	if res.Outputs.StatusOutputs["PGHOST"].Value != "db.demo-prod.svc" {
		t.Errorf("PGHOST = %+v", res.Outputs.StatusOutputs["PGHOST"])
	}
	if !res.Outputs.StatusOutputs["DATABASE_URL"].Sensitive || !strings.HasPrefix(string(res.Outputs.SecretData["DATABASE_URL"]), "postgresql://postgres:") {
		t.Errorf("unexpected DATABASE_URL output: %+v", res.Outputs)
	}
	var sts appsv1.StatefulSet
	if err := c.Get(context.Background(), client.ObjectKey{Namespace: "demo-prod", Name: "db"}, &sts); err != nil {
		t.Fatalf("expected StatefulSet db: %v", err)
	}
}

func TestRenderCNPGClusterJSON(t *testing.T) {
	t.Parallel()

	validDB := func() *coreworkload.RenderedDatabase {
		return &coreworkload.RenderedDatabase{
			Engine:         oci.DatabaseEnginePostgres,
			Version:        "17",
			Database:       "app",
			Username:       "postgres",
			StorageSize:    "10Gi",
			CPU:            "500m",
			Memory:         "512Mi",
			MaxConnections: 100,
			SharedBuffers:  "256MB",
		}
	}

	t.Run("renders valid CNPG Cluster JSON and decodes cleanly", func(t *testing.T) {
		raw, err := renderCNPGClusterJSON("pg-main", validDB())
		if err != nil {
			t.Fatalf("renderCNPGClusterJSON: %v", err)
		}
		objs, err := DecodeInlineManifests("core-database-cnpg", raw)
		if err != nil {
			t.Fatalf("DecodeInlineManifests: %v", err)
		}
		if len(objs) != 1 {
			t.Fatalf("got %d objects, want 1", len(objs))
		}
		obj := objs[0]
		if obj.GetAPIVersion() != "postgresql.cnpg.io/v1" || obj.GetKind() != "Cluster" || obj.GetName() != "pg-main" {
			t.Fatalf("unexpected header: apiVersion=%q kind=%q name=%q", obj.GetAPIVersion(), obj.GetKind(), obj.GetName())
		}
		if img, _, _ := unstructured.NestedString(obj.Object, "spec", "imageName"); img != "ghcr.io/cloudnative-pg/postgresql:17" {
			t.Errorf("imageName = %q", img)
		}
		if dbName, _, _ := unstructured.NestedString(obj.Object, "spec", "bootstrap", "initdb", "database"); dbName != "app" {
			t.Errorf("database = %q", dbName)
		}
		if owner, _, _ := unstructured.NestedString(obj.Object, "spec", "bootstrap", "initdb", "owner"); owner != "postgres" {
			t.Errorf("owner = %q", owner)
		}
		if mc, _, _ := unstructured.NestedString(obj.Object, "spec", "postgresql", "parameters", "max_connections"); mc != "100" {
			t.Errorf("max_connections = %q", mc)
		}
		if sb, _, _ := unstructured.NestedString(obj.Object, "spec", "postgresql", "parameters", "shared_buffers"); sb != "256MB" {
			t.Errorf("shared_buffers = %q", sb)
		}
		if sz, _, _ := unstructured.NestedString(obj.Object, "spec", "storage", "size"); sz != "10Gi" {
			t.Errorf("storage.size = %q", sz)
		}
		if cpu, _, _ := unstructured.NestedString(obj.Object, "spec", "resources", "requests", "cpu"); cpu != "500m" {
			t.Errorf("resources.requests.cpu = %q", cpu)
		}
		if mem, _, _ := unstructured.NestedString(obj.Object, "spec", "resources", "limits", "memory"); mem != "512Mi" {
			t.Errorf("resources.limits.memory = %q", mem)
		}
	})

	t.Run("omits optional empty cpu, memory, and sharedBuffers cleanly", func(t *testing.T) {
		db := validDB()
		db.CPU = ""
		db.Memory = ""
		db.SharedBuffers = ""
		raw, err := renderCNPGClusterJSON("pg-min", db)
		if err != nil {
			t.Fatalf("renderCNPGClusterJSON: %v", err)
		}
		objs, err := DecodeInlineManifests("core-database-cnpg", raw)
		if err != nil {
			t.Fatalf("DecodeInlineManifests: %v", err)
		}
		if _, found, _ := unstructured.NestedMap(objs[0].Object, "spec", "resources"); found {
			t.Errorf("expected spec.resources to be omitted when cpu and memory are empty")
		}
		if _, found, _ := unstructured.NestedString(objs[0].Object, "spec", "postgresql", "parameters", "shared_buffers"); found {
			t.Errorf("expected shared_buffers to be omitted when empty")
		}
	})

	injectionCases := []struct {
		name   string
		mutate func(*coreworkload.RenderedDatabase)
	}{
		{
			name: "version YAML doc separator injection",
			mutate: func(db *coreworkload.RenderedDatabase) {
				db.Version = "17\n---\napiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: pwned"
			},
		},
		{
			name: "version colon/digest injection",
			mutate: func(db *coreworkload.RenderedDatabase) {
				db.Version = "17@sha256:deadbeef"
			},
		},
		{
			name: "database newline and YAML key injection",
			mutate: func(db *coreworkload.RenderedDatabase) {
				db.Database = "app\n      secret:\n        name: stolen"
			},
		},
		{
			name: "database quotes and colon",
			mutate: func(db *coreworkload.RenderedDatabase) {
				db.Database = `app": "injected`
			},
		},
		{
			name: "username YAML doc separator injection",
			mutate: func(db *coreworkload.RenderedDatabase) {
				db.Username = "postgres\n---\napiVersion: apps/v1\nkind: Deployment"
			},
		},
		{
			name: "storageSize YAML injection",
			mutate: func(db *coreworkload.RenderedDatabase) {
				db.StorageSize = "10Gi\n  storageClass: evil"
			},
		},
		{
			name: "storageSize non-positive",
			mutate: func(db *coreworkload.RenderedDatabase) {
				db.StorageSize = "-1Gi"
			},
		},
		{
			name: "cpu YAML injection",
			mutate: func(db *coreworkload.RenderedDatabase) {
				db.CPU = "500m\n    privileged: true"
			},
		},
		{
			name: "memory YAML injection",
			mutate: func(db *coreworkload.RenderedDatabase) {
				db.Memory = "512Mi\n---\napiVersion: v1\nkind: Service"
			},
		},
		{
			name: "sharedBuffers quote escape and newline injection",
			mutate: func(db *coreworkload.RenderedDatabase) {
				db.SharedBuffers = "256MB\"\n      extra_param: \"evil"
			},
		},
		{
			name: "sharedBuffers control character",
			mutate: func(db *coreworkload.RenderedDatabase) {
				db.SharedBuffers = "256MB\r\n"
			},
		},
		{
			name: "negative maxConnections",
			mutate: func(db *coreworkload.RenderedDatabase) {
				db.MaxConnections = -1
			},
		},
	}

	for _, tc := range injectionCases {
		t.Run("rejects "+tc.name, func(t *testing.T) {
			db := validDB()
			tc.mutate(db)
			if _, err := renderCNPGClusterJSON("pg-main", db); err == nil {
				t.Fatalf("expected error for %s, got nil", tc.name)
			}
		})
	}
}

func TestReconcileCoreResourceCNPG(t *testing.T) {
	t.Parallel()

	scheme := testScheme(t)
	mapper := testRESTMapper()
	inst := &v1alpha1.Instance{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "pg",
			Namespace: "demo-prod",
			UID:       types.UID("uid-pg-cnpg"),
		},
		Spec: v1alpha1.InstanceSpec{Component: "pg"},
	}
	comp := &v1alpha1.Component{
		ObjectMeta: metav1.ObjectMeta{Name: "pg", Namespace: "demo"},
	}
	appSecret := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{Name: "pg-app", Namespace: "demo-prod"},
		Data: map[string][]byte{
			"password": []byte("cnpg-pass"),
			"uri":      []byte("postgresql://postgres:cnpg-pass@pg-rw.demo-prod.svc:5432/app"),
		},
	}

	coreSpec := oci.CoreResourceSpec{
		Kind: oci.CoreResourceDatabase,
		Database: &oci.DatabaseResourceSpec{
			Engine:        oci.DatabaseEnginePostgres,
			Version:       "{{ .settings.version }}",
			Database:      "{{ .settings.database }}",
			Username:      "{{ .settings.username }}",
			StorageSize:   "{{ .settings.storageSize }}",
			CPU:           "{{ .settings.cpu }}",
			Memory:        "{{ .settings.memory }}",
			SharedBuffers: "{{ .settings.sharedBuffers }}",
		},
	}
	outputs := []oci.OutputManifest{
		{Name: "PGHOST", Value: "{{ .resource.host }}"},
		{Name: "DATABASE_URL", Value: "{{ .resource.url }}", Sensitive: true},
	}

	t.Run("reconciles valid CNPG Cluster", func(t *testing.T) {
		c := fake.NewClientBuilder().WithScheme(scheme).WithObjects(inst, appSecret).Build()
		res, err := ReconcileCoreResource(context.Background(), ReconcileCoreResourceArgs{
			ReconcileArgs: ReconcileArgs{
				Client:      c,
				APIReader:   c,
				Scheme:      scheme,
				RESTMapper:  mapper,
				Instance:    inst,
				Component:   comp,
				Environment: "prod",
				Project:     "demo",
				Plugin:      "moonrake",
				Settings: map[string]any{
					"version":       "17",
					"database":      "app",
					"username":      "postgres",
					"storageSize":   "10Gi",
					"cpu":           "500m",
					"memory":        "512Mi",
					"sharedBuffers": "256MB",
				},
				Outputs: outputs,
			},
			CoreSpec:  coreSpec,
			Providers: CoreProviderOptions{DatabasePostgres: "cnpg"},
		})
		if err != nil {
			t.Fatalf("ReconcileCoreResource CNPG: %v", err)
		}
		if res.Outputs.StatusOutputs["PGHOST"].Value != "pg-rw.demo-prod.svc" {
			t.Errorf("PGHOST = %+v", res.Outputs.StatusOutputs["PGHOST"])
		}
		if string(res.Outputs.SecretData["DATABASE_URL"]) != "postgresql://postgres:cnpg-pass@pg-rw.demo-prod.svc:5432/app" {
			t.Errorf("unexpected DATABASE_URL: %q", string(res.Outputs.SecretData["DATABASE_URL"]))
		}

		got := &unstructured.Unstructured{}
		got.SetGroupVersionKind(schema.GroupVersionKind{Group: "postgresql.cnpg.io", Version: "v1", Kind: "Cluster"})
		if err := c.Get(context.Background(), client.ObjectKey{Namespace: "demo-prod", Name: "pg"}, got); err != nil {
			t.Fatalf("expected CNPG Cluster pg: %v", err)
		}
		if img, _, _ := unstructured.NestedString(got.Object, "spec", "imageName"); img != "ghcr.io/cloudnative-pg/postgresql:17" {
			t.Errorf("applied Cluster imageName = %q", img)
		}
	})

	t.Run("rejects YAML injection in CNPG settings before apply", func(t *testing.T) {
		c := fake.NewClientBuilder().WithScheme(scheme).WithObjects(inst, appSecret).Build()
		_, err := ReconcileCoreResource(context.Background(), ReconcileCoreResourceArgs{
			ReconcileArgs: ReconcileArgs{
				Client:      c,
				APIReader:   c,
				Scheme:      scheme,
				RESTMapper:  mapper,
				Instance:    inst,
				Component:   comp,
				Environment: "prod",
				Project:     "demo",
				Plugin:      "moonrake",
				Settings: map[string]any{
					"version": "17\n---\napiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: injected\ndata:\n  pwn: yes",
				},
				Outputs: outputs,
			},
			CoreSpec:  coreSpec,
			Providers: CoreProviderOptions{DatabasePostgres: "cnpg"},
		})
		if err == nil {
			t.Fatal("expected error for injected YAML in CNPG settings, got nil")
		}
		var cm corev1.ConfigMap
		if getErr := c.Get(context.Background(), client.ObjectKey{Namespace: "demo-prod", Name: "injected"}, &cm); getErr == nil {
			t.Fatal("injected ConfigMap should not have been created")
		}
	})
}
