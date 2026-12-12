package outputs_test

import (
	"slices"
	"strings"
	"testing"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	clientgoscheme "k8s.io/client-go/kubernetes/scheme"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"

	v1alpha1 "github.com/moonrakeproject/moonrake/apps/operator/api/v1alpha1"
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

func TestExtractRejectsUnownedSecrets(t *testing.T) {
	scheme := runtime.NewScheme()
	_ = clientgoscheme.AddToScheme(scheme)

	envVars := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{
			Name:      v1alpha1.EnvironmentVariablesSecret,
			Namespace: "acme-staging",
		},
		Data: map[string][]byte{"STRIPE_KEY": []byte("sk_live_123")},
	}
	otherCompSecret := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "redis-auth",
			Namespace: "acme-staging",
			Labels:    map[string]string{v1alpha1.LabelComponent: "redis"},
		},
		Data: map[string][]byte{"password": []byte("redis-pass")},
	}
	prefixCollisionSecret := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "pg-admin-auth",
			Namespace: "acme-staging",
			Labels:    map[string]string{v1alpha1.LabelComponent: "pg-admin"},
		},
		Data: map[string][]byte{"password": []byte("admin-pass")},
	}
	unlabelledForeign := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "shared-tls",
			Namespace: "acme-staging",
		},
		Data: map[string][]byte{"tls.key": []byte("private-key")},
	}
	ownedByComponentLabel := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "custom-creds",
			Namespace: "acme-staging",
			Labels:    map[string]string{v1alpha1.LabelComponent: "pg"},
		},
		Data: map[string][]byte{"token": []byte("ok-comp")},
	}
	ownedByHelmInstanceLabel := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "helm-creds",
			Namespace: "acme-staging",
			Labels:    map[string]string{"app.kubernetes.io/instance": "pg"},
		},
		Data: map[string][]byte{"token": []byte("ok-helm")},
	}

	c := fake.NewClientBuilder().WithScheme(scheme).WithObjects(
		envVars,
		otherCompSecret,
		prefixCollisionSecret,
		unlabelledForeign,
		ownedByComponentLabel,
		ownedByHelmInstanceLabel,
	).Build()

	rejectedCases := []struct {
		name   string
		source string
	}{
		{name: "environment variables secret", source: "secret:moonrake-environment-variables:STRIPE_KEY"},
		{name: "other component secret", source: "secret:redis-auth:password"},
		{name: "prefix collision owned by another component", source: "secret:pg-admin-auth:password"},
		{name: "unlabelled unrelated secret", source: "secret:shared-tls:tls.key"},
	}
	for _, tc := range rejectedCases {
		t.Run("rejects "+tc.name, func(t *testing.T) {
			_, err := outputs.Extract(t.Context(), outputs.ExtractArgs{
				Reader:        c,
				Namespace:     "acme-staging",
				InstanceName:  "pg",
				ComponentName: "pg",
				Declared:      []oci.OutputManifest{{Name: "STOLEN", Source: tc.source}},
			})
			if err == nil {
				t.Fatalf("expected error reading %s, got nil", tc.source)
			}
		})
	}

	t.Run("allows owned secrets by moonrake.io/component and app.kubernetes.io/instance", func(t *testing.T) {
		res, err := outputs.Extract(t.Context(), outputs.ExtractArgs{
			Reader:        c,
			Namespace:     "acme-staging",
			InstanceName:  "pg",
			ComponentName: "pg",
			Declared: []oci.OutputManifest{
				{Name: "TOK_COMP", Sensitive: true, Source: "secret:custom-creds:token"},
				{Name: "TOK_HELM", Sensitive: true, Source: "secret:helm-creds:token"},
			},
		})
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if string(res.SecretData["TOK_COMP"]) != "ok-comp" || string(res.SecretData["TOK_HELM"]) != "ok-helm" {
			t.Fatalf("unexpected secret data: %v", res.SecretData)
		}
	})
}

func TestExtractSensitivityTaintPropagationAndMultiPassTemplates(t *testing.T) {
	scheme := runtime.NewScheme()
	_ = clientgoscheme.AddToScheme(scheme)

	authSecret := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "pg-auth",
			Namespace: "acme-staging",
		},
		Data: map[string][]byte{
			"password": []byte("top-secret-pw"),
		},
	}
	c := fake.NewClientBuilder().WithScheme(scheme).WithObjects(authSecret).Build()

	// Declare templates in reverse dependency order and intentionally mark
	// them Sensitive: false to verify automatic taint propagation (including
	// transitive templates).
	res, err := outputs.Extract(t.Context(), outputs.ExtractArgs{
		Reader:        c,
		Namespace:     "acme-staging",
		InstanceName:  "pg",
		ComponentName: "pg",
		Declared: []oci.OutputManifest{
			{Name: "OUTER_DSN", Sensitive: false, Source: "template:{{.outputs.INNER_DSN}}?sslmode=require"},
			{Name: "INNER_DSN", Sensitive: false, Source: "template:postgres://u:{{.outputs.PGPASSWORD}}@{{.outputs.PUBLIC_ADDR}}/db"},
			{Name: "PUBLIC_URL", Sensitive: false, Source: "template:https://{{.outputs.PUBLIC_ADDR}}"},
			{Name: "PUBLIC_ADDR", Sensitive: false, Source: "template:{{.outputs.HOST}}:5432"},
			{Name: "HOST", Sensitive: false, Source: "service:{{.instance}}:host"},
			{Name: "PGPASSWORD", Sensitive: true, Source: "secret:{{.instance}}-auth:password"},
		},
	})
	if err != nil {
		t.Fatalf("Extract failed: %v", err)
	}
	if len(res.Missing) != 0 {
		t.Fatalf("expected no missing outputs, got %v", res.Missing)
	}

	// Non-sensitive out-of-order templates remain plaintext in StatusOutputs.
	if got := res.StatusOutputs["PUBLIC_ADDR"]; got.Sensitive || got.Value != "pg.acme-staging.svc:5432" {
		t.Fatalf("PUBLIC_ADDR = %+v", got)
	}
	if got := res.StatusOutputs["PUBLIC_URL"]; got.Sensitive || got.Value != "https://pg.acme-staging.svc:5432" {
		t.Fatalf("PUBLIC_URL = %+v", got)
	}

	// Both INNER_DSN and OUTER_DSN must be tainted Sensitive: true with empty StatusOutputs.Value.
	for _, key := range []string{"INNER_DSN", "OUTER_DSN"} {
		got := res.StatusOutputs[key]
		if !got.Sensitive || got.Value != "" {
			t.Fatalf("%s must be tainted sensitive with empty status value, got %+v", key, got)
		}
		if !strings.Contains(string(res.SecretData[key]), "top-secret-pw") {
			t.Fatalf("SecretData[%s] = %q missing password", key, string(res.SecretData[key]))
		}
	}
	if got := string(res.SecretData["OUTER_DSN"]); got != "postgres://u:top-secret-pw@pg.acme-staging.svc:5432/db?sslmode=require" {
		t.Fatalf("OUTER_DSN = %q", got)
	}
}

func TestExtractDetectsTemplateCycles(t *testing.T) {
	_, err := outputs.Extract(t.Context(), outputs.ExtractArgs{
		Namespace:    "acme-staging",
		InstanceName: "pg",
		Declared: []oci.OutputManifest{
			{Name: "A", Source: "template:{{.outputs.B}}"},
			{Name: "B", Source: "template:{{.outputs.A}}"},
		},
	})
	if err == nil || !strings.Contains(err.Error(), "cyclic") {
		t.Fatalf("expected cyclic template error, got %v", err)
	}
}
