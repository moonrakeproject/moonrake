package k8sbackend

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	appsv1 "k8s.io/api/apps/v1"
	batchv1 "k8s.io/api/batch/v1"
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
	"sigs.k8s.io/controller-runtime/pkg/client/interceptor"

	"github.com/moonrakeproject/moonrake/packages/core/oci"
	coreworkload "github.com/moonrakeproject/moonrake/packages/core/workload"
	"github.com/moonrakeproject/moonrake/runtimes/kubernetes/operator/internal/workload"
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
		{Group: "batch", Version: "v1"},
		{Group: "rbac.authorization.k8s.io", Version: "v1"},
		{Group: "postgresql.cnpg.io", Version: "v1"},
		{Group: "example.io", Version: "v1"},
	})
	mapper.Add(schema.GroupVersionKind{Group: "", Version: "v1", Kind: "Pod"}, meta.RESTScopeNamespace)
	mapper.Add(schema.GroupVersionKind{Group: "", Version: "v1", Kind: "ReplicationController"}, meta.RESTScopeNamespace)
	mapper.Add(schema.GroupVersionKind{Group: "", Version: "v1", Kind: "ConfigMap"}, meta.RESTScopeNamespace)
	mapper.Add(schema.GroupVersionKind{Group: "", Version: "v1", Kind: "Service"}, meta.RESTScopeNamespace)
	mapper.Add(schema.GroupVersionKind{Group: "", Version: "v1", Kind: "Secret"}, meta.RESTScopeNamespace)
	mapper.Add(schema.GroupVersionKind{Group: "", Version: "v1", Kind: "Namespace"}, meta.RESTScopeRoot)
	mapper.Add(schema.GroupVersionKind{Group: "", Version: "v1", Kind: "ServiceAccount"}, meta.RESTScopeNamespace)
	mapper.Add(schema.GroupVersionKind{Group: "apps", Version: "v1", Kind: "Deployment"}, meta.RESTScopeNamespace)
	mapper.Add(schema.GroupVersionKind{Group: "apps", Version: "v1", Kind: "StatefulSet"}, meta.RESTScopeNamespace)
	mapper.Add(schema.GroupVersionKind{Group: "apps", Version: "v1", Kind: "ReplicaSet"}, meta.RESTScopeNamespace)
	mapper.Add(schema.GroupVersionKind{Group: "apps", Version: "v1", Kind: "DaemonSet"}, meta.RESTScopeNamespace)
	mapper.Add(schema.GroupVersionKind{Group: "batch", Version: "v1", Kind: "Job"}, meta.RESTScopeNamespace)
	mapper.Add(schema.GroupVersionKind{Group: "batch", Version: "v1", Kind: "CronJob"}, meta.RESTScopeNamespace)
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
		{
			name: "rejects automountServiceAccountToken=true",
			obj: makeObj(map[string]any{
				"apiVersion": "apps/v1",
				"kind":       "Deployment",
				"metadata":   map[string]any{"name": "app"},
				"spec": map[string]any{
					"template": map[string]any{
						"spec": map[string]any{"automountServiceAccountToken": true},
					},
				},
			}),
			wantErr: "automountServiceAccountToken=true",
		},
		{
			name: "allows automountServiceAccountToken=false and default serviceAccountName",
			obj: makeObj(map[string]any{
				"apiVersion": "apps/v1",
				"kind":       "StatefulSet",
				"metadata":   map[string]any{"name": "valkey"},
				"spec": map[string]any{
					"template": map[string]any{
						"spec": map[string]any{
							"automountServiceAccountToken": false,
							"serviceAccountName":           "default",
							"containers": []any{map[string]any{
								"name":  "valkey",
								"image": "valkey/valkey:8.1-alpine",
								"ports": []any{map[string]any{"containerPort": int64(6379), "hostPort": int64(0)}},
								"securityContext": map[string]any{
									"procMount": "Default",
									"capabilities": map[string]any{
										"drop": []any{"ALL"},
										"add":  []any{"NET_BIND_SERVICE"},
									},
								},
							}},
						},
					},
				},
			}),
		},
		{
			name: "rejects custom serviceAccountName",
			obj: makeObj(map[string]any{
				"apiVersion": "apps/v1",
				"kind":       "Deployment",
				"metadata":   map[string]any{"name": "app"},
				"spec": map[string]any{
					"template": map[string]any{
						"spec": map[string]any{
							"serviceAccountName": "admin-sa",
						},
					},
				},
			}),
			wantErr: "serviceAccountName",
		},
		{
			name: "rejects custom deprecated serviceAccount",
			obj: makeObj(map[string]any{
				"apiVersion": "batch/v1",
				"kind":       "Job",
				"metadata":   map[string]any{"name": "migrate"},
				"spec": map[string]any{
					"template": map[string]any{
						"spec": map[string]any{
							"serviceAccount": "cluster-admin",
						},
					},
				},
			}),
			wantErr: "serviceAccount",
		},
		{
			name: "rejects hostPort as int64 on container",
			obj: makeObj(map[string]any{
				"apiVersion": "apps/v1",
				"kind":       "Deployment",
				"metadata":   map[string]any{"name": "app"},
				"spec": map[string]any{
					"template": map[string]any{
						"spec": map[string]any{
							"containers": []any{map[string]any{
								"name":  "web",
								"ports": []any{map[string]any{"containerPort": int64(8080), "hostPort": int64(80)}},
							}},
						},
					},
				},
			}),
			wantErr: "hostPort",
		},
		{
			name: "rejects hostPort as float64 on initContainer",
			obj: makeObj(map[string]any{
				"apiVersion": "apps/v1",
				"kind":       "Deployment",
				"metadata":   map[string]any{"name": "app"},
				"spec": map[string]any{
					"template": map[string]any{
						"spec": map[string]any{
							"initContainers": []any{map[string]any{
								"name":  "init",
								"ports": []any{map[string]any{"hostPort": float64(443)}},
							}},
						},
					},
				},
			}),
			wantErr: "hostPort",
		},
		{
			name: "rejects hostPort as json.Number",
			obj: makeObj(map[string]any{
				"apiVersion": "apps/v1",
				"kind":       "Deployment",
				"metadata":   map[string]any{"name": "app"},
				"spec": map[string]any{
					"template": map[string]any{
						"spec": map[string]any{
							"containers": []any{map[string]any{
								"name":  "web",
								"ports": []any{map[string]any{"hostPort": json.Number("9000")}},
							}},
						},
					},
				},
			}),
			wantErr: "hostPort",
		},
		{
			name: "rejects procMount=Unmasked",
			obj: makeObj(map[string]any{
				"apiVersion": "apps/v1",
				"kind":       "Deployment",
				"metadata":   map[string]any{"name": "app"},
				"spec": map[string]any{
					"template": map[string]any{
						"spec": map[string]any{
							"containers": []any{map[string]any{
								"name":            "web",
								"securityContext": map[string]any{"procMount": "Unmasked"},
							}},
						},
					},
				},
			}),
			wantErr: "procMount",
		},
		{
			name: "rejects SYS_ADMIN in capabilities.add",
			obj: makeObj(map[string]any{
				"apiVersion": "apps/v1",
				"kind":       "Deployment",
				"metadata":   map[string]any{"name": "app"},
				"spec": map[string]any{
					"template": map[string]any{
						"spec": map[string]any{
							"containers": []any{map[string]any{
								"name": "web",
								"securityContext": map[string]any{
									"capabilities": map[string]any{
										"add": []any{"SYS_ADMIN"},
									},
								},
							}},
						},
					},
				},
			}),
			wantErr: "SYS_ADMIN",
		},
		{
			name: "rejects ALL in capabilities.add on CronJob",
			obj: makeObj(map[string]any{
				"apiVersion": "batch/v1",
				"kind":       "CronJob",
				"metadata":   map[string]any{"name": "nightly"},
				"spec": map[string]any{
					"jobTemplate": map[string]any{
						"spec": map[string]any{
							"template": map[string]any{
								"spec": map[string]any{
									"containers": []any{map[string]any{
										"name": "job",
										"securityContext": map[string]any{
											"capabilities": map[string]any{
												"add": []any{"ALL"},
											},
										},
									}},
								},
							},
						},
					},
				},
			}),
			wantErr: "ALL",
		},
		{
			name: "rejects CAP_NET_BIND_SERVICE in capabilities.add",
			obj: makeObj(map[string]any{
				"apiVersion": "apps/v1",
				"kind":       "Deployment",
				"metadata":   map[string]any{"name": "app"},
				"spec": map[string]any{
					"template": map[string]any{
						"spec": map[string]any{
							"containers": []any{map[string]any{
								"name": "web",
								"securityContext": map[string]any{
									"capabilities": map[string]any{
										"add": []any{"CAP_NET_BIND_SERVICE"},
									},
								},
							}},
						},
					},
				},
			}),
			wantErr: "CAP_NET_BIND_SERVICE",
		},
		{
			name: "enforces PodSpec guard on ReplicaSet and Pod",
			obj: makeObj(map[string]any{
				"apiVersion": "apps/v1",
				"kind":       "ReplicaSet",
				"metadata":   map[string]any{"name": "rs"},
				"spec": map[string]any{
					"template": map[string]any{
						"spec": map[string]any{
							"serviceAccountName": "privileged-sa",
						},
					},
				},
			}),
			allowedBuiltInGVKs: []string{"apps/v1/ReplicaSet"},
			wantErr:            "serviceAccountName",
		},
		{
			name: "enforces PodSpec guard on bare Pod",
			obj: makeObj(map[string]any{
				"apiVersion": "v1",
				"kind":       "Pod",
				"metadata":   map[string]any{"name": "bare"},
				"spec": map[string]any{
					"containers": []any{map[string]any{
						"name": "c",
						"securityContext": map[string]any{
							"capabilities": map[string]any{
								"add": []any{"NET_ADMIN"},
							},
						},
					}},
				},
			}),
			allowedBuiltInGVKs: []string{"v1/Pod"},
			wantErr:            "NET_ADMIN",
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

func TestReconcileCoreResourceObjectStorageOnlyExposesS3Port(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name     string
		port     oci.StringOrInt
		wantPort int32
	}{
		{name: "default s3 port", port: "", wantPort: 8333},
		{name: "custom s3 port", port: "9000", wantPort: 9000},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()

			scheme := testScheme(t)
			mapper := testRESTMapper()
			inst := &v1alpha1.Instance{
				ObjectMeta: metav1.ObjectMeta{
					Name:      "storage",
					Namespace: "demo-prod",
					UID:       types.UID("uid-storage"),
				},
				Spec: v1alpha1.InstanceSpec{Component: "storage"},
			}
			comp := &v1alpha1.Component{
				ObjectMeta: metav1.ObjectMeta{Name: "storage", Namespace: "demo"},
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
					Outputs: []oci.OutputManifest{
						{Name: "S3_ENDPOINT", Value: "{{ .resource.endpoint }}"},
						{Name: "S3_ACCESS_KEY_ID", Value: "{{ .resource.accessKeyId }}", Sensitive: true},
						{Name: "S3_SECRET_ACCESS_KEY", Value: "{{ .resource.secretAccessKey }}", Sensitive: true},
					},
				},
				CoreSpec: oci.CoreResourceSpec{
					Kind: oci.CoreResourceObjectStorage,
					ObjectStorage: &oci.ObjectStorageResourceSpec{
						Port: tc.port,
					},
				},
			})
			if err != nil {
				t.Fatalf("ReconcileCoreResource(object-storage): %v", err)
			}
			if res.Outputs.StatusOutputs["S3_ENDPOINT"].Value == "" {
				t.Fatalf("expected non-empty S3_ENDPOINT output")
			}

			var svc corev1.Service
			if err := c.Get(context.Background(), client.ObjectKey{Namespace: "demo-prod", Name: "storage"}, &svc); err != nil {
				t.Fatalf("expected Service storage: %v", err)
			}
			if len(svc.Spec.Ports) != 1 {
				t.Fatalf("Service ports = %+v, want exactly 1 port (s3)", svc.Spec.Ports)
			}
			svcPort := svc.Spec.Ports[0]
			if svcPort.Name != "s3" || svcPort.Port != tc.wantPort || svcPort.TargetPort.IntVal != tc.wantPort {
				t.Errorf("Service port = %+v, want name=s3 port=%d targetPort=%d", svcPort, tc.wantPort, tc.wantPort)
			}

			var sts appsv1.StatefulSet
			if err := c.Get(context.Background(), client.ObjectKey{Namespace: "demo-prod", Name: "storage"}, &sts); err != nil {
				t.Fatalf("expected StatefulSet storage: %v", err)
			}
			if len(sts.Spec.Template.Spec.Containers) != 1 {
				t.Fatalf("expected 1 container, got %d", len(sts.Spec.Template.Spec.Containers))
			}
			ctr := sts.Spec.Template.Spec.Containers[0]
			if len(ctr.Ports) != 1 {
				t.Fatalf("container ports = %+v, want exactly 1 port (s3)", ctr.Ports)
			}
			if ctr.Ports[0].Name != "s3" || ctr.Ports[0].ContainerPort != tc.wantPort {
				t.Errorf("container port = %+v, want name=s3 containerPort=%d", ctr.Ports[0], tc.wantPort)
			}
			if ctr.ReadinessProbe == nil || ctr.ReadinessProbe.TCPSocket == nil || ctr.ReadinessProbe.TCPSocket.Port.IntVal != tc.wantPort {
				t.Errorf("ReadinessProbe = %+v, want TCPSocket port %d", ctr.ReadinessProbe, tc.wantPort)
			}
			if ctr.LivenessProbe == nil || ctr.LivenessProbe.TCPSocket == nil || ctr.LivenessProbe.TCPSocket.Port.IntVal != tc.wantPort {
				t.Errorf("LivenessProbe = %+v, want TCPSocket port %d", ctr.LivenessProbe, tc.wantPort)
			}
		})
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

func TestPrepareObjectForApplyDisablesAutomountServiceAccountToken(t *testing.T) {
	t.Parallel()

	scheme := testScheme(t)
	inst := &v1alpha1.Instance{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "app",
			Namespace: "demo-prod",
			UID:       types.UID("inst-uid-automount"),
		},
	}
	labels := map[string]string{"app.kubernetes.io/managed-by": "moonrake"}

	cases := []struct {
		name      string
		obj       map[string]any
		fieldPath []string
	}{
		{
			name: "Pod",
			obj: map[string]any{
				"apiVersion": "v1",
				"kind":       "Pod",
				"metadata":   map[string]any{"name": "app"},
				"spec":       map[string]any{"containers": []any{map[string]any{"name": "c", "image": "nginx"}}},
			},
			fieldPath: []string{"spec", "automountServiceAccountToken"},
		},
		{
			name: "Deployment",
			obj: map[string]any{
				"apiVersion": "apps/v1",
				"kind":       "Deployment",
				"metadata":   map[string]any{"name": "app"},
				"spec": map[string]any{
					"template": map[string]any{
						"spec": map[string]any{"containers": []any{map[string]any{"name": "c", "image": "nginx"}}},
					},
				},
			},
			fieldPath: []string{"spec", "template", "spec", "automountServiceAccountToken"},
		},
		{
			name: "StatefulSet",
			obj: map[string]any{
				"apiVersion": "apps/v1",
				"kind":       "StatefulSet",
				"metadata":   map[string]any{"name": "app"},
				"spec": map[string]any{
					"template": map[string]any{
						"spec": map[string]any{"containers": []any{map[string]any{"name": "c", "image": "nginx"}}},
					},
				},
			},
			fieldPath: []string{"spec", "template", "spec", "automountServiceAccountToken"},
		},
		{
			name: "ReplicaSet",
			obj: map[string]any{
				"apiVersion": "apps/v1",
				"kind":       "ReplicaSet",
				"metadata":   map[string]any{"name": "app"},
				"spec": map[string]any{
					"template": map[string]any{
						"spec": map[string]any{"containers": []any{map[string]any{"name": "c", "image": "nginx"}}},
					},
				},
			},
			fieldPath: []string{"spec", "template", "spec", "automountServiceAccountToken"},
		},
		{
			name: "ReplicationController",
			obj: map[string]any{
				"apiVersion": "v1",
				"kind":       "ReplicationController",
				"metadata":   map[string]any{"name": "app"},
				"spec": map[string]any{
					"template": map[string]any{
						"spec": map[string]any{"containers": []any{map[string]any{"name": "c", "image": "nginx"}}},
					},
				},
			},
			fieldPath: []string{"spec", "template", "spec", "automountServiceAccountToken"},
		},
		{
			name: "DaemonSet",
			obj: map[string]any{
				"apiVersion": "apps/v1",
				"kind":       "DaemonSet",
				"metadata":   map[string]any{"name": "app"},
				"spec": map[string]any{
					"template": map[string]any{
						"spec": map[string]any{"containers": []any{map[string]any{"name": "c", "image": "nginx"}}},
					},
				},
			},
			fieldPath: []string{"spec", "template", "spec", "automountServiceAccountToken"},
		},
		{
			name: "Job",
			obj: map[string]any{
				"apiVersion": "batch/v1",
				"kind":       "Job",
				"metadata":   map[string]any{"name": "app"},
				"spec": map[string]any{
					"template": map[string]any{
						"spec": map[string]any{"containers": []any{map[string]any{"name": "c", "image": "nginx"}}},
					},
				},
			},
			fieldPath: []string{"spec", "template", "spec", "automountServiceAccountToken"},
		},
		{
			name: "CronJob",
			obj: map[string]any{
				"apiVersion": "batch/v1",
				"kind":       "CronJob",
				"metadata":   map[string]any{"name": "app"},
				"spec": map[string]any{
					"jobTemplate": map[string]any{
						"spec": map[string]any{
							"template": map[string]any{
								"spec": map[string]any{"containers": []any{map[string]any{"name": "c", "image": "nginx"}}},
							},
						},
					},
				},
			},
			fieldPath: []string{"spec", "jobTemplate", "spec", "template", "spec", "automountServiceAccountToken"},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			u := &unstructured.Unstructured{Object: tc.obj}
			if err := prepareObjectForApply(u, inst, scheme, labels); err != nil {
				t.Fatalf("prepareObjectForApply(%s): %v", tc.name, err)
			}
			val, found, err := unstructured.NestedBool(u.Object, tc.fieldPath...)
			if err != nil {
				t.Fatalf("NestedBool(%v): %v", tc.fieldPath, err)
			}
			if !found || val {
				t.Fatalf("%s automountServiceAccountToken = (%v, found=%v), want (false, found=true)", tc.name, val, found)
			}
		})
	}
}

func TestReconcileInjectsAutomountServiceAccountTokenFalse(t *testing.T) {
	t.Parallel()

	scheme := testScheme(t)
	mapper := testRESTMapper()
	inst := &v1alpha1.Instance{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "web",
			Namespace: "demo-prod",
			UID:       types.UID("inst-uid-web"),
		},
		Spec: v1alpha1.InstanceSpec{Component: "web"},
	}
	comp := &v1alpha1.Component{
		ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "demo"},
	}
	c := fake.NewClientBuilder().WithScheme(scheme).WithObjects(inst).Build()

	_, err := Reconcile(context.Background(), ReconcileArgs{
		Client:      c,
		APIReader:   c,
		Scheme:      scheme,
		RESTMapper:  mapper,
		Instance:    inst,
		Component:   comp,
		Environment: "prod",
		Project:     "demo",
		Plugin:      "demo",
		InlineName:  "web-deploy",
		InlineYAML: `apiVersion: apps/v1
kind: Deployment
metadata:
  name: web
spec:
  replicas: 1
  selector:
    matchLabels:
      app: web
  template:
    metadata:
      labels:
        app: web
    spec:
      containers:
        - name: web
          image: nginx:1.27
`,
	})
	if err != nil {
		t.Fatalf("Reconcile: %v", err)
	}

	var deploy appsv1.Deployment
	if err := c.Get(context.Background(), client.ObjectKey{Namespace: "demo-prod", Name: "web"}, &deploy); err != nil {
		t.Fatalf("get Deployment: %v", err)
	}
	if deploy.Spec.Template.Spec.AutomountServiceAccountToken == nil || *deploy.Spec.Template.Spec.AutomountServiceAccountToken {
		t.Fatalf("Deployment AutomountServiceAccountToken = %v, want false", deploy.Spec.Template.Spec.AutomountServiceAccountToken)
	}
}

func TestComputeAggregateHealthBatchResources(t *testing.T) {
	t.Parallel()

	makeJob := func(name string, specExtras, status map[string]any) *unstructured.Unstructured {
		spec := map[string]any{
			"template": map[string]any{
				"spec": map[string]any{
					"containers": []any{
						map[string]any{"name": "migrate", "image": "app:1.2.3"},
					},
				},
			},
		}
		for k, v := range specExtras {
			spec[k] = v
		}
		obj := map[string]any{
			"apiVersion": "batch/v1",
			"kind":       "Job",
			"metadata":   map[string]any{"name": name},
			"spec":       spec,
		}
		if status != nil {
			obj["status"] = status
		}
		return &unstructured.Unstructured{Object: obj}
	}

	makeCronJob := func(name string, status map[string]any) *unstructured.Unstructured {
		obj := map[string]any{
			"apiVersion": "batch/v1",
			"kind":       "CronJob",
			"metadata":   map[string]any{"name": name},
			"spec": map[string]any{
				"schedule": "0 * * * *",
				"jobTemplate": map[string]any{
					"spec": map[string]any{
						"template": map[string]any{
							"spec": map[string]any{
								"containers": []any{
									map[string]any{"name": "backup", "image": "backup:2.0"},
								},
							},
						},
					},
				},
			},
		}
		if status != nil {
			obj["status"] = status
		}
		return &unstructured.Unstructured{Object: obj}
	}

	cases := []struct {
		name       string
		objs       []*unstructured.Unstructured
		wantAvail  bool
		wantReason string
		wantMsgSub string
		wantImage  string
	}{
		{
			name:       "CronJob without status is ready and extracts image",
			objs:       []*unstructured.Unstructured{makeCronJob("nightly", nil)},
			wantAvail:  true,
			wantReason: v1alpha1.ReasonAvailable,
			wantImage:  "backup:2.0",
		},
		{
			name:       "CronJob with empty status is ready",
			objs:       []*unstructured.Unstructured{makeCronJob("nightly", map[string]any{})},
			wantAvail:  true,
			wantReason: v1alpha1.ReasonAvailable,
			wantImage:  "backup:2.0",
		},
		{
			name:       "Job without status is pending",
			objs:       []*unstructured.Unstructured{makeJob("migrate", nil, nil)},
			wantAvail:  false,
			wantReason: v1alpha1.ReasonDeploying,
			wantMsgSub: "waiting for job completion",
			wantImage:  "app:1.2.3",
		},
		{
			name:       "Job with empty status is pending",
			objs:       []*unstructured.Unstructured{makeJob("migrate", nil, map[string]any{})},
			wantAvail:  false,
			wantReason: v1alpha1.ReasonDeploying,
			wantMsgSub: "waiting for job completion",
			wantImage:  "app:1.2.3",
		},
		{
			name:       "Job with active pod is running",
			objs:       []*unstructured.Unstructured{makeJob("migrate", nil, map[string]any{"active": int64(1)})},
			wantAvail:  false,
			wantReason: v1alpha1.ReasonDeploying,
			wantMsgSub: "job running",
			wantImage:  "app:1.2.3",
		},
		{
			name:       "Job with failed count and no Complete condition is not ready",
			objs:       []*unstructured.Unstructured{makeJob("migrate", nil, map[string]any{"failed": int64(2)})},
			wantAvail:  false,
			wantReason: v1alpha1.ReasonDeploying,
			wantMsgSub: "2 failed attempt(s)",
			wantImage:  "app:1.2.3",
		},
		{
			name:       "Job retrying with active and failed pods is not ready",
			objs:       []*unstructured.Unstructured{makeJob("migrate", nil, map[string]any{"active": int64(1), "failed": int64(1)})},
			wantAvail:  false,
			wantReason: v1alpha1.ReasonDeploying,
			wantMsgSub: "job retrying (1 active, 1 failed)",
			wantImage:  "app:1.2.3",
		},
		{
			name: "Job with Failed=True condition message is not ready",
			objs: []*unstructured.Unstructured{makeJob("migrate", nil, map[string]any{
				"failed": int64(3),
				"conditions": []any{
					map[string]any{
						"type":    "Failed",
						"status":  "True",
						"reason":  "BackoffLimitExceeded",
						"message": "Job has reached the specified backoff limit",
					},
				},
			})},
			wantAvail:  false,
			wantReason: v1alpha1.ReasonDeploying,
			wantMsgSub: "Job has reached the specified backoff limit",
			wantImage:  "app:1.2.3",
		},
		{
			name: "Job with Failed=True condition reason fallback is not ready",
			objs: []*unstructured.Unstructured{makeJob("migrate", nil, map[string]any{
				"conditions": []any{
					map[string]any{
						"type":   "Failed",
						"status": "True",
						"reason": "DeadlineExceeded",
					},
				},
			})},
			wantAvail:  false,
			wantReason: v1alpha1.ReasonDeploying,
			wantMsgSub: "DeadlineExceeded",
			wantImage:  "app:1.2.3",
		},
		{
			name: "Job with Failed=True without message or reason falls back to job failed",
			objs: []*unstructured.Unstructured{makeJob("migrate", nil, map[string]any{
				"conditions": []any{
					map[string]any{
						"type":   "Failed",
						"status": "True",
					},
				},
			})},
			wantAvail:  false,
			wantReason: v1alpha1.ReasonDeploying,
			wantMsgSub: "job failed",
			wantImage:  "app:1.2.3",
		},
		{
			name: "Job with Failed=True takes precedence over succeeded count",
			objs: []*unstructured.Unstructured{makeJob("migrate", nil, map[string]any{
				"succeeded": int64(1),
				"failed":    int64(2),
				"conditions": []any{
					map[string]any{
						"type":    "Failed",
						"status":  "True",
						"message": "backoff exceeded",
					},
				},
			})},
			wantAvail:  false,
			wantReason: v1alpha1.ReasonDeploying,
			wantMsgSub: "backoff exceeded",
			wantImage:  "app:1.2.3",
		},
		{
			name: "Job with Complete=True then Failed=True treats Failed as authoritative",
			objs: []*unstructured.Unstructured{makeJob("migrate", nil, map[string]any{
				"conditions": []any{
					map[string]any{"type": "Complete", "status": "True"},
					map[string]any{"type": "Failed", "status": "True", "reason": "PodFailurePolicy"},
				},
			})},
			wantAvail:  false,
			wantReason: v1alpha1.ReasonDeploying,
			wantMsgSub: "PodFailurePolicy",
			wantImage:  "app:1.2.3",
		},
		{
			name: "Job with FailureTarget=True is not ready",
			objs: []*unstructured.Unstructured{makeJob("migrate", nil, map[string]any{
				"succeeded": int64(1),
				"conditions": []any{
					map[string]any{"type": "FailureTarget", "status": "True", "reason": "BackoffLimitExceeded"},
				},
			})},
			wantAvail:  false,
			wantReason: v1alpha1.ReasonDeploying,
			wantMsgSub: "BackoffLimitExceeded",
			wantImage:  "app:1.2.3",
		},
		{
			name: "Job with Suspended=True is not ready",
			objs: []*unstructured.Unstructured{makeJob("migrate", nil, map[string]any{
				"conditions": []any{
					map[string]any{"type": "Suspended", "status": "True", "message": "Job suspended"},
				},
			})},
			wantAvail:  false,
			wantReason: v1alpha1.ReasonDeploying,
			wantMsgSub: "Job suspended",
			wantImage:  "app:1.2.3",
		},
		{
			name: "Job with Complete=False and Failed=False is not ready",
			objs: []*unstructured.Unstructured{makeJob("migrate", nil, map[string]any{
				"conditions": []any{
					map[string]any{"type": "Complete", "status": "False"},
					map[string]any{"type": "Failed", "status": "False"},
				},
			})},
			wantAvail:  false,
			wantReason: v1alpha1.ReasonDeploying,
			wantMsgSub: "waiting for job completion",
			wantImage:  "app:1.2.3",
		},
		{
			name: "Job with Complete=True is ready",
			objs: []*unstructured.Unstructured{makeJob("migrate", nil, map[string]any{
				"succeeded": int64(1),
				"conditions": []any{
					map[string]any{"type": "Complete", "status": "True"},
				},
			})},
			wantAvail:  true,
			wantReason: v1alpha1.ReasonAvailable,
			wantImage:  "app:1.2.3",
		},
		{
			name: "Job with Complete=True after earlier failed attempt is ready",
			objs: []*unstructured.Unstructured{makeJob("migrate", nil, map[string]any{
				"failed":    int64(1),
				"succeeded": int64(1),
				"conditions": []any{
					map[string]any{"type": "Complete", "status": "True"},
				},
			})},
			wantAvail:  true,
			wantReason: v1alpha1.ReasonAvailable,
			wantImage:  "app:1.2.3",
		},
		{
			name:       "Job with succeeded=1 and no conditions is ready",
			objs:       []*unstructured.Unstructured{makeJob("migrate", nil, map[string]any{"succeeded": int64(1)})},
			wantAvail:  true,
			wantReason: v1alpha1.ReasonAvailable,
			wantImage:  "app:1.2.3",
		},
		{
			name: "multi-completion Job with partial completions is not ready",
			objs: []*unstructured.Unstructured{makeJob("batch", map[string]any{"completions": int64(3)}, map[string]any{
				"succeeded": int64(1),
			})},
			wantAvail:  false,
			wantReason: v1alpha1.ReasonDeploying,
			wantMsgSub: "1/3 completions succeeded",
			wantImage:  "app:1.2.3",
		},
		{
			name: "multi-completion Job still running is not ready",
			objs: []*unstructured.Unstructured{makeJob("batch", map[string]any{"completions": int64(3)}, map[string]any{
				"succeeded": int64(1),
				"active":    int64(1),
			})},
			wantAvail:  false,
			wantReason: v1alpha1.ReasonDeploying,
			wantMsgSub: "job running",
			wantImage:  "app:1.2.3",
		},
		{
			name: "multi-completion Job reaching desired completions is ready",
			objs: []*unstructured.Unstructured{makeJob("batch", map[string]any{"completions": int64(3)}, map[string]any{
				"succeeded": int64(3),
			})},
			wantAvail:  true,
			wantReason: v1alpha1.ReasonAvailable,
			wantImage:  "app:1.2.3",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			avail, reason, msg, _, _, img := computeAggregateHealth(tc.objs, nil)
			if avail != tc.wantAvail {
				t.Errorf("available = %v, want %v (reason=%q, msg=%q)", avail, tc.wantAvail, reason, msg)
			}
			if reason != tc.wantReason {
				t.Errorf("reason = %q, want %q", reason, tc.wantReason)
			}
			if tc.wantMsgSub != "" && !strings.Contains(msg, tc.wantMsgSub) {
				t.Errorf("message = %q, want substring %q", msg, tc.wantMsgSub)
			}
			if img != tc.wantImage {
				t.Errorf("image = %q, want %q", img, tc.wantImage)
			}
		})
	}
}

func TestReconcileBatchCronJobAndJob(t *testing.T) {
	t.Parallel()

	scheme := testScheme(t)
	mapper := testRESTMapper()

	t.Run("CronJob is immediately available with empty status", func(t *testing.T) {
		inst := &v1alpha1.Instance{
			ObjectMeta: metav1.ObjectMeta{
				Name:      "cron",
				Namespace: "demo-prod",
				UID:       types.UID("inst-uid-cron"),
			},
			Spec: v1alpha1.InstanceSpec{Component: "cron"},
		}
		comp := &v1alpha1.Component{
			ObjectMeta: metav1.ObjectMeta{Name: "cron", Namespace: "demo"},
		}
		c := fake.NewClientBuilder().WithScheme(scheme).WithObjects(inst).Build()

		res, err := Reconcile(context.Background(), ReconcileArgs{
			Client:      c,
			APIReader:   c,
			Scheme:      scheme,
			RESTMapper:  mapper,
			Instance:    inst,
			Component:   comp,
			Environment: "prod",
			Project:     "demo",
			Plugin:      "demo",
			InlineName:  "cron",
			InlineYAML: `apiVersion: batch/v1
kind: CronJob
metadata:
  name: cron
spec:
  schedule: "*/5 * * * *"
  jobTemplate:
    spec:
      template:
        spec:
          restartPolicy: OnFailure
          containers:
            - name: runner
              image: busybox:1.36
`,
		})
		if err != nil {
			t.Fatalf("Reconcile CronJob: %v", err)
		}
		if !res.Available || res.AvailReason != v1alpha1.ReasonAvailable {
			t.Fatalf("CronJob Available=(%v, %q, %q), want (true, %q)", res.Available, res.AvailReason, res.AvailMessage, v1alpha1.ReasonAvailable)
		}
		if res.RequeueAfter != 0 {
			t.Errorf("RequeueAfter = %v, want 0", res.RequeueAfter)
		}
		if res.Image != "busybox:1.36" {
			t.Errorf("Image = %q, want busybox:1.36", res.Image)
		}
		var cj batchv1.CronJob
		if err := c.Get(context.Background(), client.ObjectKey{Namespace: "demo-prod", Name: "cron"}, &cj); err != nil {
			t.Fatalf("expected CronJob to be applied: %v", err)
		}
	})

	t.Run("Job stays deploying until Complete condition is True", func(t *testing.T) {
		inst := &v1alpha1.Instance{
			ObjectMeta: metav1.ObjectMeta{
				Name:      "migrate",
				Namespace: "demo-prod",
				UID:       types.UID("inst-uid-job"),
			},
			Spec: v1alpha1.InstanceSpec{Component: "migrate"},
		}
		comp := &v1alpha1.Component{
			ObjectMeta: metav1.ObjectMeta{Name: "migrate", Namespace: "demo"},
		}
		c := fake.NewClientBuilder().WithScheme(scheme).WithStatusSubresource(&batchv1.Job{}).WithObjects(inst).Build()

		jobYAML := `apiVersion: batch/v1
kind: Job
metadata:
  name: migrate
spec:
  template:
    spec:
      restartPolicy: Never
      containers:
        - name: migrate
          image: busybox:1.36
`
		reconcileJob := func() *ReconcileResult {
			t.Helper()
			res, err := Reconcile(context.Background(), ReconcileArgs{
				Client:      c,
				APIReader:   c,
				Scheme:      scheme,
				RESTMapper:  mapper,
				Instance:    inst,
				Component:   comp,
				Environment: "prod",
				Project:     "demo",
				Plugin:      "demo",
				InlineName:  "migrate",
				InlineYAML:  jobYAML,
			})
			if err != nil {
				t.Fatalf("Reconcile Job: %v", err)
			}
			return res
		}

		// Initial apply: empty status -> Deploying.
		res := reconcileJob()
		if res.Available || res.AvailReason != v1alpha1.ReasonDeploying {
			t.Fatalf("initial Job Available=(%v, %q, %q), want (false, %q)", res.Available, res.AvailReason, res.AvailMessage, v1alpha1.ReasonDeploying)
		}
		if res.Image != "busybox:1.36" {
			t.Errorf("Image = %q, want busybox:1.36", res.Image)
		}

		// Update Job status to running -> still Deploying.
		var job batchv1.Job
		if err := c.Get(context.Background(), client.ObjectKey{Namespace: "demo-prod", Name: "migrate"}, &job); err != nil {
			t.Fatalf("get Job: %v", err)
		}
		job.Status = batchv1.JobStatus{Active: 1}
		if err := c.Status().Update(context.Background(), &job); err != nil {
			t.Fatalf("update Job status running: %v", err)
		}
		res = reconcileJob()
		if res.Available || !strings.Contains(res.AvailMessage, "job running") {
			t.Fatalf("running Job Available=(%v, %q, %q), want (false, contains 'job running')", res.Available, res.AvailReason, res.AvailMessage)
		}

		// Update Job status to Failed -> still Deploying (not Available).
		if err := c.Get(context.Background(), client.ObjectKey{Namespace: "demo-prod", Name: "migrate"}, &job); err != nil {
			t.Fatalf("get Job: %v", err)
		}
		job.Status = batchv1.JobStatus{
			Failed: 1,
			Conditions: []batchv1.JobCondition{{
				Type:    batchv1.JobFailed,
				Status:  corev1.ConditionTrue,
				Reason:  "BackoffLimitExceeded",
				Message: "backoff limit reached",
			}},
		}
		if err := c.Status().Update(context.Background(), &job); err != nil {
			t.Fatalf("update Job status failed: %v", err)
		}
		res = reconcileJob()
		if res.Available || !strings.Contains(res.AvailMessage, "backoff limit reached") {
			t.Fatalf("failed Job Available=(%v, %q, %q), want (false, contains 'backoff limit reached')", res.Available, res.AvailReason, res.AvailMessage)
		}

		// Update Job status to Complete -> Available.
		if err := c.Get(context.Background(), client.ObjectKey{Namespace: "demo-prod", Name: "migrate"}, &job); err != nil {
			t.Fatalf("get Job: %v", err)
		}
		job.Status = batchv1.JobStatus{
			Succeeded: 1,
			Conditions: []batchv1.JobCondition{{
				Type:   batchv1.JobComplete,
				Status: corev1.ConditionTrue,
			}},
		}
		if err := c.Status().Update(context.Background(), &job); err != nil {
			t.Fatalf("update Job status complete: %v", err)
		}
		res = reconcileJob()
		if !res.Available || res.AvailReason != v1alpha1.ReasonAvailable {
			t.Fatalf("complete Job Available=(%v, %q, %q), want (true, %q)", res.Available, res.AvailReason, res.AvailMessage, v1alpha1.ReasonAvailable)
		}
	})
}

func TestReconcileUsesSharedReconcileSecrets(t *testing.T) {
	t.Parallel()

	scheme := testScheme(t)
	mapper := testRESTMapper()
	inst := &v1alpha1.Instance{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "svc",
			Namespace: "demo-prod",
			UID:       types.UID("inst-uid-svc-secrets"),
		},
		Spec: v1alpha1.InstanceSpec{Component: "svc"},
	}
	comp := &v1alpha1.Component{
		ObjectMeta: metav1.ObjectMeta{Name: "svc", Namespace: "demo"},
	}
	c := fake.NewClientBuilder().WithScheme(scheme).WithObjects(inst).Build()

	artifact := &oci.CachedArtifact{
		RuntimeFiles: map[string]map[string][]byte{
			"kubernetes": {
				"manifests/secret.yaml": []byte(`apiVersion: v1
kind: ConfigMap
metadata:
  name: {{ .instance }}-cfg
data:
  token: {{ .secrets.token }}
`),
			},
		},
	}
	cfg := &Config{
		Type:      TypeManifests,
		Manifests: []string{"manifests/secret.yaml"},
		Secrets: map[string]oci.WorkloadSecretSpec{
			"token": {Generate: oci.SecretGenerateAlphanumeric, Length: 24},
		},
	}
	args := ReconcileArgs{
		Client:      c,
		APIReader:   c,
		Scheme:      scheme,
		RESTMapper:  mapper,
		Instance:    inst,
		Component:   comp,
		Environment: "prod",
		Project:     "demo",
		Plugin:      "demo",
		Artifact:    artifact,
		Config:      cfg,
	}

	if _, err := Reconcile(context.Background(), args); err != nil {
		t.Fatalf("Reconcile pass 1: %v", err)
	}
	var cm corev1.ConfigMap
	if err := c.Get(context.Background(), client.ObjectKey{Namespace: inst.Namespace, Name: "svc-cfg"}, &cm); err != nil {
		t.Fatalf("get ConfigMap: %v", err)
	}
	firstToken := cm.Data["token"]
	if len(firstToken) != 24 {
		t.Fatalf("token length = %d, want 24", len(firstToken))
	}

	var sec corev1.Secret
	if err := c.Get(context.Background(), client.ObjectKey{Namespace: inst.Namespace, Name: workload.SecretsSecretName(inst.Name)}, &sec); err != nil {
		t.Fatalf("get secrets Secret: %v", err)
	}
	if string(sec.Data["token"]) != firstToken {
		t.Fatalf("Secret token = %q, want %q", string(sec.Data["token"]), firstToken)
	}
	if !metav1.IsControlledBy(&sec, inst) {
		t.Fatal("expected secrets Secret to be controlled by instance")
	}

	// Pass 2 must preserve the same immutable generated secret value.
	if _, err := Reconcile(context.Background(), args); err != nil {
		t.Fatalf("Reconcile pass 2: %v", err)
	}
	if err := c.Get(context.Background(), client.ObjectKey{Namespace: inst.Namespace, Name: "svc-cfg"}, &cm); err != nil {
		t.Fatalf("get ConfigMap pass 2: %v", err)
	}
	if cm.Data["token"] != firstToken {
		t.Fatalf("token rotated on pass 2: got %q, want %q", cm.Data["token"], firstToken)
	}
}

func TestReconcileCoreResourceReconcilesSecretsOnce(t *testing.T) {
	t.Parallel()

	scheme := testScheme(t)
	mapper := testRESTMapper()
	inst := &v1alpha1.Instance{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "db",
			Namespace: "demo-prod",
			UID:       types.UID("uid-db-once"),
		},
		Spec: v1alpha1.InstanceSpec{Component: "db"},
	}
	comp := &v1alpha1.Component{
		ObjectMeta: metav1.ObjectMeta{Name: "db", Namespace: "demo"},
	}

	secretName := workload.SecretsSecretName(inst.Name)
	var getCalls, createCalls, updateCalls int

	c := fake.NewClientBuilder().
		WithScheme(scheme).
		WithObjects(inst).
		WithInterceptorFuncs(interceptor.Funcs{
			Get: func(ctx context.Context, cl client.WithWatch, key client.ObjectKey, obj client.Object, opts ...client.GetOption) error {
				if _, isSecret := obj.(*corev1.Secret); isSecret && key.Name == secretName {
					getCalls++
				}
				return cl.Get(ctx, key, obj, opts...)
			},
			Create: func(ctx context.Context, cl client.WithWatch, obj client.Object, opts ...client.CreateOption) error {
				if _, isSecret := obj.(*corev1.Secret); isSecret && obj.GetName() == secretName {
					createCalls++
				}
				return cl.Create(ctx, obj, opts...)
			},
			Update: func(ctx context.Context, cl client.WithWatch, obj client.Object, opts ...client.UpdateOption) error {
				if _, isSecret := obj.(*corev1.Secret); isSecret && obj.GetName() == secretName {
					updateCalls++
				}
				return cl.Update(ctx, obj, opts...)
			},
		}).
		Build()

	args := ReconcileCoreResourceArgs{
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
	}

	// Pass 1: secret does not exist yet -> exactly 1 Get and 1 Create, 0 Updates.
	res1, err := ReconcileCoreResource(context.Background(), args)
	if err != nil {
		t.Fatalf("ReconcileCoreResource pass 1: %v", err)
	}
	if getCalls != 1 || createCalls != 1 || updateCalls != 0 {
		t.Fatalf("pass 1 secret calls = (get=%d, create=%d, update=%d), want (1, 1, 0)", getCalls, createCalls, updateCalls)
	}

	pw1 := string(res1.Outputs.SecretData["PGPASSWORD"])
	if len(pw1) != 32 {
		t.Fatalf("PGPASSWORD length = %d, want 32", len(pw1))
	}
	wantURL := "postgresql://postgres:" + pw1 + "@db.demo-prod.svc:5432/app"
	if gotURL := string(res1.Outputs.SecretData["DATABASE_URL"]); gotURL != wantURL {
		t.Fatalf("DATABASE_URL = %q, want %q", gotURL, wantURL)
	}

	var sec corev1.Secret
	if err := c.Get(context.Background(), client.ObjectKey{Namespace: inst.Namespace, Name: secretName}, &sec); err != nil {
		t.Fatalf("get managed Secret: %v", err)
	}
	if string(sec.Data["password"]) != pw1 {
		t.Fatalf("managed Secret password = %q, want %q", string(sec.Data["password"]), pw1)
	}

	var sts appsv1.StatefulSet
	if err := c.Get(context.Background(), client.ObjectKey{Namespace: inst.Namespace, Name: inst.Name}, &sts); err != nil {
		t.Fatalf("get StatefulSet: %v", err)
	}
	var pwEnv *corev1.EnvVar
	for i := range sts.Spec.Template.Spec.Containers[0].Env {
		if sts.Spec.Template.Spec.Containers[0].Env[i].Name == "POSTGRES_PASSWORD" {
			pwEnv = &sts.Spec.Template.Spec.Containers[0].Env[i]
			break
		}
	}
	if pwEnv == nil || pwEnv.ValueFrom == nil || pwEnv.ValueFrom.SecretKeyRef == nil {
		t.Fatalf("expected POSTGRES_PASSWORD SecretKeyRef, got %+v", pwEnv)
	}
	if pwEnv.ValueFrom.SecretKeyRef.Name != secretName || pwEnv.ValueFrom.SecretKeyRef.Key != "password" {
		t.Fatalf("POSTGRES_PASSWORD SecretKeyRef = %+v, want %s/password", pwEnv.ValueFrom.SecretKeyRef, secretName)
	}

	// Pass 2: secret already exists -> exactly 1 Get, 0 Creates, 0 Updates.
	getCalls, createCalls, updateCalls = 0, 0, 0
	res2, err := ReconcileCoreResource(context.Background(), args)
	if err != nil {
		t.Fatalf("ReconcileCoreResource pass 2: %v", err)
	}
	if getCalls != 1 || createCalls != 0 || updateCalls != 0 {
		t.Fatalf("pass 2 secret calls = (get=%d, create=%d, update=%d), want (1, 0, 0)", getCalls, createCalls, updateCalls)
	}
	if pw2 := string(res2.Outputs.SecretData["PGPASSWORD"]); pw2 != pw1 {
		t.Fatalf("PGPASSWORD changed across passes: got %q, want %q", pw2, pw1)
	}
}
