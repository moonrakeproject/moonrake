package k8sbackend

import (
	"archive/tar"
	"compress/gzip"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"testing"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"

	"github.com/moonrakeproject/moonrake/packages/core/oci"
)

func TestBuiltinPluginBundleRendersAndPassesGuard(t *testing.T) {
	distDir := filepath.Join("..", "..", "..", "..", "..", "plugins", ".moonrake", "dist")
	manifestPath := filepath.Join(distDir, "manifest.json")
	bundlePath := filepath.Join(distDir, "runtime-kubernetes.tar.gz")
	if _, err := os.Stat(manifestPath); err != nil {
		t.Skip("plugins/.moonrake/dist not present; run moonrake build in plugins/ to verify")
	}

	rawManifest, err := os.ReadFile(manifestPath)
	if err != nil {
		t.Fatalf("read manifest: %v", err)
	}
	manifest, err := oci.ParseManifest(rawManifest)
	if err != nil {
		t.Fatalf("oci.ParseManifest failed: %v", err)
	}

	// Extract runtime-kubernetes.tar.gz into temp artifact layout
	tmpDir := t.TempDir()
	k8sDir := filepath.Join(tmpDir, "runtimes", "kubernetes")
	if err := os.MkdirAll(k8sDir, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	f, err := os.Open(bundlePath)
	if err != nil {
		t.Fatalf("open bundle: %v", err)
	}
	defer func() { _ = f.Close() }()
	gz, err := gzip.NewReader(f)
	if err != nil {
		t.Fatalf("gzip: %v", err)
	}
	defer func() { _ = gz.Close() }()
	tr := tar.NewReader(gz)
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			t.Fatalf("tar: %v", err)
		}
		target := filepath.Join(k8sDir, filepath.FromSlash(hdr.Name))
		if hdr.FileInfo().IsDir() {
			_ = os.MkdirAll(target, 0o755)
			continue
		}
		_ = os.MkdirAll(filepath.Dir(target), 0o755)
		out, err := os.Create(target)
		if err != nil {
			t.Fatalf("create %s: %v", target, err)
		}
		if _, err := io.Copy(out, tr); err != nil {
			_ = out.Close()
			t.Fatalf("copy %s: %v", target, err)
		}
		_ = out.Close()
	}

	artifact := &oci.CachedArtifact{
		Dir:      tmpDir,
		Manifest: manifest,
	}

	// Default settings for each component's k8s provider
	defaults := map[string]map[string]any{
		"database:cnpg": {
			"version": "17", "instances": 3, "database": "app", "username": "postgres",
			"storageSize": "10Gi", "cpu": "500m", "memory": "512Mi", "maxConnections": 100, "sharedBuffers": "256MB",
		},
		"kv:valkey-helm": {
			"version": "8.1", "memoryMb": 256, "maxmemoryPolicy": "allkeys-lru", "persistence": "rdb", "storageSize": "1Gi",
		},
		"kv:redis-operator": {
			"version": "7.2.5", "clusterSize": 3, "storageSize": "5Gi",
		},
		"object-storage:seaweedfs-operator": {
			"version": "3.85", "storageSize": "20Gi", "region": "us-east-1", "s3Port": 8333,
			"publicDomain": "", "volumeSizeLimitMb": 1024, "masterReplicas": 3, "volumeReplicas": 3, "filerReplicas": 2, "s3Replicas": 2,
		},
		"object-storage:minio-operator": {
			"version": "RELEASE.2025-04-22T22-12-26Z", "servers": 4, "volumesPerServer": 2, "storageSize": "20Gi", "region": "us-east-1",
		},
		"clickhouse:clickhouse-operator": {
			"version": "25.3", "database": "default", "username": "default", "storageSize": "20Gi",
			"cpu": "1000m", "memory": "2Gi", "shardsCount": 1, "replicasCount": 2, "keeperReplicas": "3",
		},
		"clickhouse:altinity": {
			"version": "25.3", "database": "default", "username": "default", "storageSize": "20Gi",
			"cpu": "1000m", "memory": "2Gi", "shardsCount": 1, "replicasCount": 2,
		},
		"keycloak:operator": {
			"version": "26.1", "replicas": 2, "hostname": "auth.example.com", "proxyHeaders": "xforwarded",
			"databaseUrl": "postgresql://postgres:secret@db.acme-prod.svc:5432/app", "cpu": "500m", "memory": "1Gi",
		},
		"nats:helm": {
			"version": "2.15.3", "replicas": 3, "jetstreamEnabled": true, "maxMemoryMb": 256,
			"maxStorageGb": 10, "storageSize": "10Gi", "maxPayloadKb": 1024,
		},
		"meilisearch:helm": {
			"version": "1.56.0", "env": "production", "storageSize": "10Gi",
			"maxIndexingMemoryMb": 1024, "noAnalytics": true,
		},
	}

	tested := 0
	for _, ct := range manifest.ComponentTypes {
		for i := range ct.Provisions {
			p := &ct.Provisions[i]
			if p.Runtime != RuntimeName {
				continue
			}
			key := ct.ID + ":" + p.EffectiveID(i)
			cfg, err := ParseConfig(p.Config)
			if err != nil {
				t.Fatalf("%s: ParseConfig failed: %v", key, err)
			}
			settings := defaults[key]
			if settings == nil {
				t.Fatalf("missing test defaults for %s", key)
			}
			data := map[string]any{
				"instance":    "demo",
				"component":   "demo",
				"environment": "prod",
				"project":     "acme",
				"namespace":   "acme-prod",
				"settings":    settings,
				"secrets": map[string]string{
					"password":        "secretpass123",
					"token":           "secrettoken123",
					"masterKey":       "secretmasterkey123456",
					"accessKeyId":     "ACCESSKEY12345678901",
					"secretAccessKey": "SECRETKEY1234567890123456789012345678901",
				},
			}

			var objs []*unstructured.Unstructured
			switch cfg.Type {
			case TypeManifests:
				objs, err = RenderManifestFiles(artifact, cfg.Manifests, data)
			case TypeHelm:
				objs, err = RenderHelmChart(artifact, cfg.Helm, "demo", "acme-prod", data)
			}
			if err != nil {
				t.Fatalf("%s: render failed: %v", key, err)
			}
			if len(objs) == 0 {
				t.Fatalf("%s: rendered 0 objects", key)
			}

			approved := make([]string, 0, len(cfg.RequiredResources))
			for _, r := range cfg.RequiredResources {
				approved = append(approved, r.String())
			}
			for _, obj := range objs {
				if err := ValidateObject(ValidateObjectArgs{
					Object:       obj,
					Namespace:    "acme-prod",
					InstanceName: "demo",
					DeclaredCRDs: cfg.RequiredResources,
					ApprovedCRDs: approved,
				}); err != nil {
					b, _ := json.Marshal(obj.Object)
					t.Errorf("%s: guard rejected %s/%s %q: %v\n%s", key, obj.GetAPIVersion(), obj.GetKind(), obj.GetName(), err, string(b))
				}
			}
			t.Logf("%s: rendered & validated %d Kubernetes objects cleanly", key, len(objs))
			tested++
		}
	}
	if tested != 10 {
		t.Fatalf("expected 10 k8s providers tested, got %d", tested)
	}
}
