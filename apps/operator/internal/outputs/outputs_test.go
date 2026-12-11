package outputs_test

import (
	"slices"
	"testing"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	clientgoscheme "k8s.io/client-go/kubernetes/scheme"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"

	"github.com/moonrakeproject/moonrake/apps/operator/internal/oci"
	"github.com/moonrakeproject/moonrake/apps/operator/internal/outputs"
)

func TestExtractOutputsAndSensitiveIsolation(t *testing.T) {
	scheme := runtime.NewScheme()
	_ = clientgoscheme.AddToScheme(scheme)

	authSecret := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "pg-auth",
			Namespace: "acme-staging",
		},
		Data: map[string][]byte{
			"username": []byte("appuser"),
			"password": []byte("s3cr3t!"),
			"database": []byte("appdb"),
		},
	}
	pgSvc := &corev1.Service{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "pg",
			Namespace: "acme-staging",
		},
		Spec: corev1.ServiceSpec{
			Ports: []corev1.ServicePort{
				{Name: "postgres", Port: 5432},
			},
		},
	}

	c := fake.NewClientBuilder().WithScheme(scheme).WithObjects(authSecret, pgSvc).Build()

	res, err := outputs.Extract(t.Context(), outputs.ExtractArgs{
		Reader:       c,
		Namespace:    "acme-staging",
		InstanceName: "pg",
		Declared: []oci.OutputManifest{
			{Name: "PGHOST", Source: "service:{{.instance}}:host"},
			{Name: "PGPORT", Source: "service:{{.instance}}:port"},
			{Name: "PGUSER", Source: "secret:{{.instance}}-auth:username"},
			{Name: "PGDATABASE", Source: "secret:{{.instance}}-auth:database"},
			{Name: "PGPASSWORD", Sensitive: true, Source: "secret:{{.instance}}-auth:password"},
			{Name: "SSLMODE", Source: "literal:require"},
			{
				Name:      "DATABASE_URL",
				Sensitive: true,
				Source:    "template:postgres://{{.outputs.PGUSER}}:{{.outputs.PGPASSWORD}}@{{.outputs.PGHOST}}:{{.outputs.PGPORT}}/{{.outputs.PGDATABASE}}?sslmode={{.outputs.SSLMODE}}",
			},
		},
	})
	if err != nil {
		t.Fatalf("Extract failed: %v", err)
	}
	if len(res.Missing) != 0 {
		t.Fatalf("expected no missing outputs, got %v", res.Missing)
	}

	// Non-sensitive outputs appear in StatusOutputs with plaintext values and NOT in SecretData.
	wantPlain := map[string]string{
		"PGHOST":     "pg.acme-staging.svc",
		"PGPORT":     "5432",
		"PGUSER":     "appuser",
		"PGDATABASE": "appdb",
		"SSLMODE":    "require",
	}
	for k, want := range wantPlain {
		got, ok := res.StatusOutputs[k]
		if !ok || got.Sensitive || got.Value != want {
			t.Errorf("StatusOutputs[%s] = %+v, want {Value:%q Sensitive:false}", k, got, want)
		}
		if _, leaked := res.SecretData[k]; leaked {
			t.Errorf("non-sensitive output %s should not be in SecretData", k)
		}
	}

	// Sensitive outputs have empty Value in StatusOutputs and full value in SecretData.
	wantSecret := map[string]string{
		"PGPASSWORD":   "s3cr3t!",
		"DATABASE_URL": "postgres://appuser:s3cr3t!@pg.acme-staging.svc:5432/appdb?sslmode=require",
	}
	for k, want := range wantSecret {
		got, ok := res.StatusOutputs[k]
		if !ok || !got.Sensitive || got.Value != "" {
			t.Errorf("StatusOutputs[%s] = %+v, want {Value:\"\" Sensitive:true}", k, got)
		}
		if string(res.SecretData[k]) != want {
			t.Errorf("SecretData[%s] = %q, want %q", k, string(res.SecretData[k]), want)
		}
	}
}

func TestExtractReportsMissingResourcesAndDependentTemplates(t *testing.T) {
	scheme := runtime.NewScheme()
	_ = clientgoscheme.AddToScheme(scheme)
	c := fake.NewClientBuilder().WithScheme(scheme).Build()

	res, err := outputs.Extract(t.Context(), outputs.ExtractArgs{
		Reader:       c,
		Namespace:    "acme-staging",
		InstanceName: "pg",
		Declared: []oci.OutputManifest{
			{Name: "PGHOST", Source: "service:{{.instance}}:host"},
			{Name: "PGPORT", Source: "service:{{.instance}}:port"},
			{Name: "PGPASSWORD", Sensitive: true, Source: "secret:{{.instance}}-auth:password"},
			{Name: "DATABASE_URL", Sensitive: true, Source: "template:postgres://u:{{.outputs.PGPASSWORD}}@{{.outputs.PGHOST}}:{{.outputs.PGPORT}}/db"},
		},
	})
	if err != nil {
		t.Fatalf("Extract returned unexpected error: %v", err)
	}
	wantMissing := []string{"DATABASE_URL", "PGPASSWORD", "PGPORT"}
	if !slices.Equal(res.Missing, wantMissing) {
		t.Fatalf("Missing = %v, want %v", res.Missing, wantMissing)
	}
	if res.StatusOutputs["PGHOST"].Value != "pg.acme-staging.svc" {
		t.Errorf("PGHOST = %+v", res.StatusOutputs["PGHOST"])
	}
}
