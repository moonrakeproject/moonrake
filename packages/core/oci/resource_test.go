package oci

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"slices"
	"testing"

	"github.com/google/go-containerregistry/pkg/registry"
)

func TestManifestProvisionsValidation(t *testing.T) {
	t.Parallel()

	t.Run("multi-provider with core database and kubernetes override", func(t *testing.T) {
		raw := `{
			"name": "moonrake",
			"version": "1.0.0",
			"pluginApiVersion": "1.0",
			"componentTypes": [{
				"id": "postgres",
				"displayName": "PostgreSQL",
				"provisions": [
					{
						"id": "cnpg",
						"displayName": "CloudNativePG",
						"runtime": "kubernetes",
						"config": {"type": "manifests", "manifests": ["manifests/cnpg.yaml"]},
						"outputs": [
							{"name": "DATABASE_URL", "backends": {"kubernetes": {"fromSecret": {"name": "{{ .instance }}-app", "key": "uri"}}}, "sensitive": true}
						]
					},
					{
						"id": "core",
						"displayName": "Standard",
						"resource": {
							"kind": "database",
							"database": {"engine": "postgres", "version": "{{ .settings.version }}"}
						}
					}
				],
				"outputs": [
					{"name": "PGHOST", "value": "{{ .resource.host }}"},
					{"name": "DATABASE_URL", "value": "{{ .resource.url }}", "sensitive": true}
				]
			}]
		}`
		m, err := ParseManifest([]byte(raw))
		if err != nil {
			t.Fatalf("ParseManifest: %v", err)
		}
		summaries := m.ToStatusSummaries()
		if len(summaries.ComponentTypes) != 1 {
			t.Fatalf("got %d component types, want 1", len(summaries.ComponentTypes))
		}
		ct := summaries.ComponentTypes[0]
		if ct.CoreResource != CoreResourceDatabase {
			t.Errorf("CoreResource = %q, want %q", ct.CoreResource, CoreResourceDatabase)
		}
		if len(ct.SupportedRuntimes) != 0 {
			t.Errorf("SupportedRuntimes = %v, want empty (portable)", ct.SupportedRuntimes)
		}
		if len(ct.Providers) != 2 {
			t.Fatalf("got %d providers, want 2", len(ct.Providers))
		}
		if ct.Providers[0].ID != "cnpg" || ct.Providers[0].Runtime != "kubernetes" || ct.Providers[0].Available {
			t.Errorf("provider[0] = %+v, want cnpg/kubernetes/available=false", ct.Providers[0])
		}
		if ct.Providers[1].ID != "core" || ct.Providers[1].Runtime != "" || !ct.Providers[1].Available {
			t.Errorf("provider[1] = %+v, want core/portable/available=true", ct.Providers[1])
		}

		// Verify EffectiveOutputs merges provider override onto base outputs.
		merged := m.ComponentTypes[0].EffectiveOutputs(&m.ComponentTypes[0].Provisions[0])
		if len(merged) != 2 {
			t.Fatalf("merged outputs = %d, want 2", len(merged))
		}
		if len(merged[1].Backends["kubernetes"]) == 0 {
			t.Errorf("expected kubernetes backend ref on DATABASE_URL override")
		}
	})

	t.Run("kubernetes-only component sets SupportedRuntimes", func(t *testing.T) {
		m := &Manifest{
			Name:             "cnpg",
			Version:          "1.0.0",
			PluginAPIVersion: "1.0",
			ComponentTypes: []ComponentTypeManifest{{
				ID: "cnpg",
				Provisions: []ProvisionSpec{{
					ID:      "cnpg",
					Runtime: "kubernetes",
					Config:  json.RawMessage(`{"type":"manifests","manifests":["cluster.yaml"]}`),
				}},
			}},
		}
		if err := m.Validate(); err != nil {
			t.Fatalf("Validate: %v", err)
		}
		ct := m.ToStatusSummaries().ComponentTypes[0]
		if !slices.Equal(ct.SupportedRuntimes, []string{"kubernetes"}) {
			t.Errorf("SupportedRuntimes = %v, want [kubernetes]", ct.SupportedRuntimes)
		}
	})

	t.Run("rejects both workload and provisions", func(t *testing.T) {
		m := &Manifest{
			Name:             "bad",
			Version:          "1.0.0",
			PluginAPIVersion: "1.0",
			ComponentTypes: []ComponentTypeManifest{{
				ID:       "x",
				Workload: WorkloadSpec{Kind: WorkloadKindStateless, Image: "nginx:1.27"},
				Provisions: []ProvisionSpec{{
					Resource: &CoreResourceSpec{Kind: CoreResourceKV, KV: &KVResourceSpec{}},
				}},
			}},
		}
		if err := m.Validate(); err == nil {
			t.Fatal("expected error when both workload and provisions are set")
		}
	})

	t.Run("rejects unsupported database engine", func(t *testing.T) {
		m := &Manifest{
			Name:             "bad",
			Version:          "1.0.0",
			PluginAPIVersion: "1.0",
			ComponentTypes: []ComponentTypeManifest{{
				ID: "db",
				Provisions: []ProvisionSpec{{
					Resource: &CoreResourceSpec{
						Kind:     CoreResourceDatabase,
						Database: &DatabaseResourceSpec{Engine: "oracle"},
					},
				}},
			}},
		}
		if err := m.Validate(); err == nil {
			t.Fatal("expected error for unsupported database engine")
		}
	})
}

func TestPushAndFetchRuntimeBundles(t *testing.T) {
	t.Parallel()

	srv := httptest.NewServer(registry.New())
	defer srv.Close()

	regHost := srv.Listener.Addr().String()
	ref := regHost + "/moonrake/k8s-plugin:1.0.0"

	k8sTar, err := BuildTarGz(map[string][]byte{
		"manifests/cluster.yaml": []byte("apiVersion: postgresql.cnpg.io/v1\nkind: Cluster\n"),
	})
	if err != nil {
		t.Fatalf("BuildTarGz: %v", err)
	}

	manifest := &Manifest{
		Name:             "cnpg",
		Version:          "1.0.0",
		PluginAPIVersion: "1.0",
		ComponentTypes: []ComponentTypeManifest{{
			ID: "cnpg",
			Provisions: []ProvisionSpec{{
				ID:      "cnpg",
				Runtime: "kubernetes",
				Config:  json.RawMessage(`{"type":"manifests","manifests":["manifests/cluster.yaml"]}`),
			}},
		}},
	}

	digest, err := Push(context.Background(), ref, ArtifactInput{
		Manifest: manifest,
		RuntimeBundles: map[string][]byte{
			"kubernetes": k8sTar,
		},
	}, PushOptions{Insecure: true, Transport: srv.Client().Transport})
	if err != nil {
		t.Fatalf("Push: %v", err)
	}
	if digest == "" {
		t.Fatal("expected non-empty digest")
	}

	puller := NewPuller(t.TempDir())
	puller.Insecure = true
	puller.Transport = srv.Client().Transport

	artifact, err := puller.Fetch(context.Background(), ref, nil)
	if err != nil {
		t.Fatalf("Fetch: %v", err)
	}
	if artifact.RuntimeDir("kubernetes") == "" {
		t.Fatal("expected RuntimeDir(kubernetes) to exist")
	}
	got, err := artifact.ReadRuntimeFile("kubernetes", "manifests/cluster.yaml")
	if err != nil {
		t.Fatalf("ReadRuntimeFile: %v", err)
	}
	if string(got) != "apiVersion: postgresql.cnpg.io/v1\nkind: Cluster\n" {
		t.Errorf("unexpected file content: %q", string(got))
	}
	if _, err := artifact.ReadRuntimeFile("kubernetes", "../manifest.json"); err == nil {
		t.Error("expected path traversal rejection")
	}
}
