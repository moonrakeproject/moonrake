package workload

import (
	"context"
	"testing"

	"github.com/moonrakeproject/moonrake/packages/core/oci"
)

func TestRenderCoreResource(t *testing.T) {
	t.Parallel()

	ctx := context.Background()

	db, err := RenderCoreResource(ctx, RenderCoreResourceArgs{
		Spec: oci.CoreResourceSpec{
			Kind: oci.CoreResourceDatabase,
			Database: &oci.DatabaseResourceSpec{
				Engine:         oci.DatabaseEnginePostgres,
				Version:        "{{ .settings.version }}",
				Database:       "{{ .settings.database }}",
				Username:       "{{ .settings.username }}",
				StorageSize:    "{{ .settings.storageSize }}",
				MaxConnections: "{{ .settings.maxConnections }}",
			},
		},
		Settings: map[string]any{
			"version":        "16",
			"database":       "mydb",
			"username":       "myuser",
			"storageSize":    "25Gi",
			"maxConnections": 250,
		},
		Instance: "pg",
	})
	if err != nil {
		t.Fatalf("RenderCoreResource(database): %v", err)
	}
	if db.Database.Engine != "postgres" || db.Database.Version != "16" || db.Database.MaxConnections != 250 || db.Database.StorageSize != "25Gi" {
		t.Errorf("unexpected rendered database: %+v", db.Database)
	}

	kv, err := RenderCoreResource(ctx, RenderCoreResourceArgs{
		Spec: oci.CoreResourceSpec{
			Kind: oci.CoreResourceKV,
			KV:   &oci.KVResourceSpec{MemoryMb: "512", Persistence: "aof"},
		},
		Instance: "cache",
	})
	if err != nil {
		t.Fatalf("RenderCoreResource(kv): %v", err)
	}
	if kv.KV.MemoryMb != 512 || kv.KV.Persistence != "aof" || kv.KV.Version != "8.1" {
		t.Errorf("unexpected rendered kv: %+v", kv.KV)
	}

	obj, err := RenderCoreResource(ctx, RenderCoreResourceArgs{
		Spec: oci.CoreResourceSpec{
			Kind:          oci.CoreResourceObjectStorage,
			ObjectStorage: &oci.ObjectStorageResourceSpec{Region: "eu-west-1", Port: "9000"},
		},
		Instance: "store",
	})
	if err != nil {
		t.Fatalf("RenderCoreResource(object-storage): %v", err)
	}
	if obj.ObjectStorage.Region != "eu-west-1" || obj.ObjectStorage.Port != 9000 || obj.ObjectStorage.StorageSize != "20Gi" {
		t.Errorf("unexpected rendered object storage: %+v", obj.ObjectStorage)
	}
}

func TestRenderOutputsWithFactsTaintPropagation(t *testing.T) {
	t.Parallel()

	out, err := RenderOutputsWithFacts(RenderOutputsWithFactsArgs{
		Declared: []oci.OutputManifest{
			{Name: "PGHOST", Value: "{{ .resource.host }}"},
			{Name: "PGPASSWORD", Value: "{{ .resource.password }}"},
			{Name: "DATABASE_URL", Value: "postgresql://app:{{ .outputs.PGPASSWORD }}@{{ .outputs.PGHOST }}:5432/app"},
			{Name: "EXTRACTED_URI", Sensitive: false},
		},
		ResourceFacts: map[string]string{
			"host":     "pg-rw.demo-prod.svc",
			"password": "super-secret-value",
		},
		SensitiveResourceKeys: map[string]bool{
			"password": true,
		},
		ExtractedOutputs: map[string]string{
			"EXTRACTED_URI": "postgresql://u:p@h/db",
		},
		SensitiveExtracted: map[string]bool{
			"EXTRACTED_URI": true,
		},
	})
	if err != nil {
		t.Fatalf("RenderOutputsWithFacts: %v", err)
	}

	if out.StatusOutputs["PGHOST"].Sensitive || out.StatusOutputs["PGHOST"].Value != "pg-rw.demo-prod.svc" {
		t.Errorf("PGHOST = %+v, want non-sensitive host", out.StatusOutputs["PGHOST"])
	}
	if !out.StatusOutputs["PGPASSWORD"].Sensitive || string(out.SecretData["PGPASSWORD"]) != "super-secret-value" {
		t.Errorf("PGPASSWORD should be auto-tainted sensitive")
	}
	if !out.StatusOutputs["DATABASE_URL"].Sensitive || string(out.SecretData["DATABASE_URL"]) != "postgresql://app:super-secret-value@pg-rw.demo-prod.svc:5432/app" {
		t.Errorf("DATABASE_URL should inherit sensitivity taint: status=%+v secret=%q", out.StatusOutputs["DATABASE_URL"], string(out.SecretData["DATABASE_URL"]))
	}
	if !out.StatusOutputs["EXTRACTED_URI"].Sensitive || string(out.SecretData["EXTRACTED_URI"]) != "postgresql://u:p@h/db" {
		t.Errorf("EXTRACTED_URI should be sensitive from SensitiveExtracted")
	}
}

func TestRenderOutputsWithFactsPopulatesSecrets(t *testing.T) {
	t.Parallel()

	t.Run("populates secrets from args.Secrets without BaseData secrets", func(t *testing.T) {
		t.Parallel()

		baseData := map[string]any{
			"service": map[string]any{"host": "cache.demo.svc"},
		}
		out, err := RenderOutputsWithFacts(RenderOutputsWithFactsArgs{
			Declared: []oci.OutputManifest{
				{Name: "HOST", Value: "{{ .service.host }}"},
				{Name: "PASSWORD", Value: "{{ .secrets.password }}"},
				{Name: "INDIRECT_KEY", Value: `{{ index . "secrets" "apiKey" }}`},
				{Name: "REDIS_URL", Value: "redis://:{{ .outputs.PASSWORD }}@{{ .outputs.HOST }}:6379"},
			},
			BaseData: baseData,
			Secrets: map[string]string{
				"password": "s3cr3t-password",
				"apiKey":   "k-12345",
			},
		})
		if err != nil {
			t.Fatalf("RenderOutputsWithFacts: %v", err)
		}

		if _, mutated := baseData["secrets"]; mutated {
			t.Errorf("caller BaseData must not be mutated with secrets key")
		}

		if got := out.StatusOutputs["HOST"]; got.Sensitive || got.Value != "cache.demo.svc" {
			t.Errorf("HOST = %+v, want non-sensitive cache.demo.svc", got)
		}
		if _, inSecrets := out.SecretData["HOST"]; inSecrets {
			t.Errorf("HOST should not be stored in SecretData")
		}

		wantSecrets := map[string]string{
			"PASSWORD":     "s3cr3t-password",
			"INDIRECT_KEY": "k-12345",
			"REDIS_URL":    "redis://:s3cr3t-password@cache.demo.svc:6379",
		}
		for name, wantVal := range wantSecrets {
			gotStatus := out.StatusOutputs[name]
			if !gotStatus.Sensitive || gotStatus.Value != "" {
				t.Errorf("%s status = %+v, want sensitive with empty value", name, gotStatus)
			}
			if gotSecret := string(out.SecretData[name]); gotSecret != wantVal {
				t.Errorf("SecretData[%s] = %q, want %q", name, gotSecret, wantVal)
			}
		}
	})

	t.Run("args.Secrets overrides BaseData secrets when non-empty", func(t *testing.T) {
		t.Parallel()

		out, err := RenderOutputsWithFacts(RenderOutputsWithFactsArgs{
			Declared: []oci.OutputManifest{
				{Name: "TOKEN", Value: "{{ .secrets.token }}"},
			},
			BaseData: map[string]any{
				"secrets": map[string]string{"token": "stale-token"},
			},
			Secrets: map[string]string{"token": "fresh-token"},
		})
		if err != nil {
			t.Fatalf("RenderOutputsWithFacts: %v", err)
		}

		if !out.StatusOutputs["TOKEN"].Sensitive || out.StatusOutputs["TOKEN"].Value != "" {
			t.Errorf("TOKEN status = %+v, want sensitive with empty value", out.StatusOutputs["TOKEN"])
		}
		if got := string(out.SecretData["TOKEN"]); got != "fresh-token" {
			t.Errorf("SecretData[TOKEN] = %q, want %q", got, "fresh-token")
		}
	})

	t.Run("preserves BaseData secrets when args.Secrets is empty", func(t *testing.T) {
		t.Parallel()

		out, err := RenderOutputsWithFacts(RenderOutputsWithFactsArgs{
			Declared: []oci.OutputManifest{
				{Name: "TOKEN", Value: "{{ .secrets.token }}"},
			},
			BaseData: map[string]any{
				"secrets": map[string]string{"token": "base-only-token"},
			},
		})
		if err != nil {
			t.Fatalf("RenderOutputsWithFacts: %v", err)
		}

		if !out.StatusOutputs["TOKEN"].Sensitive || out.StatusOutputs["TOKEN"].Value != "" {
			t.Errorf("TOKEN status = %+v, want sensitive with empty value", out.StatusOutputs["TOKEN"])
		}
		if got := string(out.SecretData["TOKEN"]); got != "base-only-token" {
			t.Errorf("SecretData[TOKEN] = %q, want %q", got, "base-only-token")
		}
	})
}
