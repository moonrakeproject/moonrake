package k8sbackend

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"

	"github.com/moonrakeproject/moonrake/packages/core/oci"
)

func loadPluginTemplateArtifact(t *testing.T, relPaths ...string) *oci.CachedArtifact {
	t.Helper()
	componentsDir := filepath.Join("..", "..", "..", "..", "..", "plugins", "src", "components")
	files := make(map[string][]byte, len(relPaths))
	for _, rel := range relPaths {
		raw, err := os.ReadFile(filepath.Join(componentsDir, filepath.FromSlash(rel)))
		if err != nil {
			t.Fatalf("read plugin template %s: %v", rel, err)
		}
		files[rel] = raw
	}
	return &oci.CachedArtifact{
		RuntimeFiles: map[string]map[string][]byte{
			RuntimeName: files,
		},
	}
}

func TestPluginManifestTemplatesEscapeSpecialCharacters(t *testing.T) {
	t.Parallel()

	t.Run("minio-tenant prevents YAML and shell expansion injection", func(t *testing.T) {
		t.Parallel()
		const tmpl = "object-storage/minio-tenant.yaml"
		artifact := loadPluginTemplateArtifact(t, tmpl)

		trickyRegion := "us-east-1\n---\napiVersion: v1\nkind: Pod\nmetadata:\n  name: evil\n$(id)"
		objs, err := RenderManifestFiles(artifact, []string{tmpl}, map[string]any{
			"instance": "demo",
			"settings": map[string]any{
				"version":          "RELEASE.2025-04-22T22-12-26Z",
				"servers":          4,
				"volumesPerServer": 2,
				"storageSize":      "20Gi\n  injected: true",
				"region":           trickyRegion,
			},
			"secrets": map[string]string{
				"accessKeyId":     "ACCESS$(id)KEY",
				"secretAccessKey": "SECRET`whoami`\"KEY",
			},
		})
		if err != nil {
			t.Fatalf("RenderManifestFiles failed: %v", err)
		}
		if len(objs) != 2 {
			t.Fatalf("expected exactly 2 objects (Secret + Tenant), got %d", len(objs))
		}
		if objs[0].GetKind() != "Secret" || objs[1].GetKind() != "Tenant" {
			t.Fatalf("unexpected kinds: %s, %s", objs[0].GetKind(), objs[1].GetKind())
		}

		configEnv, found, err := unstructured.NestedString(objs[0].Object, "stringData", "config.env")
		if err != nil || !found {
			t.Fatalf("missing stringData.config.env: found=%v err=%v", found, err)
		}
		wantConfigEnv := "export MINIO_ROOT_USER='ACCESS$(id)KEY'\n" +
			"export MINIO_ROOT_PASSWORD='SECRET`whoami`\"KEY'\n" +
			"export MINIO_REGION_NAME='" + trickyRegion + "'\n"
		if configEnv != wantConfigEnv {
			t.Fatalf("config.env mismatch:\ngot:  %q\nwant: %q", configEnv, wantConfigEnv)
		}

		// Ensure no extra keys were injected into Tenant spec.pools[0].volumeClaimTemplate.spec.resources.requests
		pools, _, _ := unstructured.NestedSlice(objs[1].Object, "spec", "pools")
		if len(pools) != 1 {
			t.Fatalf("expected 1 pool, got %d", len(pools))
		}
		pool0, ok := pools[0].(map[string]any)
		if !ok {
			t.Fatalf("expected pool map, got %T", pools[0])
		}
		requests, _, _ := unstructured.NestedMap(pool0, "volumeClaimTemplate", "spec", "resources", "requests")
		if len(requests) != 1 || requests["storage"] != "20Gi\n  injected: true" {
			t.Fatalf("unexpected requests map: %#v", requests)
		}
	})

	t.Run("keycloak-cr escapes special characters in databaseUrl credentials, hostname, and resources", func(t *testing.T) {
		t.Parallel()
		const tmpl = "keycloak/keycloak-cr.yaml"
		artifact := loadPluginTemplateArtifact(t, tmpl)

		// URL-encoded password containing double quotes, backslash, colon, newline, and YAML doc separator.
		dbURL := "postgresql://user%22%3Aname:p%40ss%22%5C%0A---%0Aevil%3A1%26%3C%3E@db.internal:5432/kc?sslmode=require&app=a%22b"
		trickyHost := "auth.example.com\n---\napiVersion: v1\nkind: Secret\nmetadata:\n  name: evil"
		trickyCPU := "500m\n      evil: 1"
		trickyMem := "1Gi: \"injected\""

		objs, err := RenderManifestFiles(artifact, []string{tmpl}, map[string]any{
			"instance": "demo",
			"settings": map[string]any{
				"version":      "26.1",
				"replicas":     2,
				"hostname":     trickyHost,
				"proxyHeaders": "xforwarded",
				"databaseUrl":  dbURL,
				"cpu":          trickyCPU,
				"memory":       trickyMem,
			},
		})
		if err != nil {
			t.Fatalf("RenderManifestFiles failed: %v", err)
		}
		if len(objs) != 2 {
			t.Fatalf("expected exactly 2 objects (Secret + Keycloak), got %d", len(objs))
		}

		user, _, _ := unstructured.NestedString(objs[0].Object, "stringData", "username")
		pass, _, _ := unstructured.NestedString(objs[0].Object, "stringData", "password")
		if user != `user":name` {
			t.Fatalf("username = %q, want %q", user, `user":name`)
		}
		wantPass := "p@ss\"\\\n---\nevil:1&<>"
		if pass != wantPass {
			t.Fatalf("password = %q, want %q", pass, wantPass)
		}

		host, _, _ := unstructured.NestedString(objs[1].Object, "spec", "hostname", "hostname")
		if host != trickyHost {
			t.Fatalf("hostname = %q, want %q", host, trickyHost)
		}
		jdbcURL, _, _ := unstructured.NestedString(objs[1].Object, "spec", "db", "url")
		if !strings.HasPrefix(jdbcURL, "jdbc:postgresql://db.internal:5432/kc?") || !strings.Contains(jdbcURL, `app=a%22b`) {
			t.Fatalf("unexpected jdbc url: %q", jdbcURL)
		}
		reqMap, _, _ := unstructured.NestedMap(objs[1].Object, "spec", "resources", "requests")
		if len(reqMap) != 2 || reqMap["cpu"] != trickyCPU || reqMap["memory"] != trickyMem {
			t.Fatalf("unexpected resources.requests: %#v", reqMap)
		}
	})

	t.Run("seaweedfs-operator escapes secrets inside embedded JSON and YAML fields", func(t *testing.T) {
		t.Parallel()
		const tmpl = "object-storage/seaweedfs-operator.yaml"
		artifact := loadPluginTemplateArtifact(t, tmpl)

		trickyAccess := `ak"'\n---`
		trickySecret := `sk"\n{"evil":true}`
		objs, err := RenderManifestFiles(artifact, []string{tmpl}, map[string]any{
			"instance": "demo",
			"settings": map[string]any{
				"version":        "3.85\n  evil: true",
				"storageSize":    "20Gi\n---\nkind: Pod",
				"masterReplicas": 3,
				"volumeReplicas": 3,
				"filerReplicas":  2,
				"s3Replicas":     2,
				"s3Port":         8333,
			},
			"secrets": map[string]string{
				"accessKeyId":     trickyAccess,
				"secretAccessKey": trickySecret,
			},
		})
		if err != nil {
			t.Fatalf("RenderManifestFiles failed: %v", err)
		}
		if len(objs) != 2 {
			t.Fatalf("expected exactly 2 objects, got %d", len(objs))
		}

		rawJSON, _, _ := unstructured.NestedString(objs[0].Object, "stringData", "seaweedfs_s3_config.json")
		var parsed struct {
			Identities []struct {
				Name        string `json:"name"`
				Credentials []struct {
					AccessKey string `json:"accessKey"`
					SecretKey string `json:"secretKey"`
				} `json:"credentials"`
			} `json:"identities"`
		}
		if err := json.Unmarshal([]byte(rawJSON), &parsed); err != nil {
			t.Fatalf("seaweedfs_s3_config.json is invalid JSON: %v\nraw: %s", err, rawJSON)
		}
		if len(parsed.Identities) != 1 || len(parsed.Identities[0].Credentials) != 1 {
			t.Fatalf("unexpected parsed identities: %+v", parsed)
		}
		if parsed.Identities[0].Credentials[0].AccessKey != trickyAccess ||
			parsed.Identities[0].Credentials[0].SecretKey != trickySecret {
			t.Fatalf("credentials mismatch: %+v", parsed.Identities[0].Credentials[0])
		}
	})

	t.Run("cnpg, redis-operator, and altinity-chi prevent YAML document and key injection", func(t *testing.T) {
		t.Parallel()
		artifact := loadPluginTemplateArtifact(
			t,
			"database/cnpg.yaml",
			"kv/redis-operator.yaml",
			"clickhouse/altinity-chi.yaml",
		)

		injected := "val\"\n---\napiVersion: v1\nkind: Pod\nmetadata:\n  name: pwn"

		cnpgObjs, err := RenderManifestFiles(artifact, []string{"database/cnpg.yaml"}, map[string]any{
			"instance": "demo",
			"settings": map[string]any{
				"instances":      3,
				"version":        "17",
				"database":       injected,
				"username":       injected,
				"maxConnections": 100,
				"sharedBuffers":  injected,
				"storageSize":    injected,
				"cpu":            injected,
				"memory":         injected,
			},
		})
		if err != nil {
			t.Fatalf("cnpg render failed: %v", err)
		}
		if len(cnpgObjs) != 1 || cnpgObjs[0].GetKind() != "Cluster" {
			t.Fatalf("expected 1 Cluster, got %d", len(cnpgObjs))
		}
		maxConn, _, _ := unstructured.NestedString(cnpgObjs[0].Object, "spec", "postgresql", "parameters", "max_connections")
		if maxConn != "100" {
			t.Fatalf("max_connections = %q, want string \"100\"", maxConn)
		}
		dbName, _, _ := unstructured.NestedString(cnpgObjs[0].Object, "spec", "bootstrap", "initdb", "database")
		if dbName != injected {
			t.Fatalf("database = %q, want %q", dbName, injected)
		}

		redisObjs, err := RenderManifestFiles(artifact, []string{"kv/redis-operator.yaml"}, map[string]any{
			"instance": "demo",
			"settings": map[string]any{
				"version":     "7.2.5",
				"clusterSize": 3,
				"storageSize": injected,
			},
			"secrets": map[string]string{
				"password": injected,
			},
		})
		if err != nil {
			t.Fatalf("redis-operator render failed: %v", err)
		}
		if len(redisObjs) != 2 {
			t.Fatalf("expected 2 objects for redis-operator, got %d", len(redisObjs))
		}
		redisPass, _, _ := unstructured.NestedString(redisObjs[0].Object, "stringData", "password")
		if redisPass != injected {
			t.Fatalf("redis password = %q, want %q", redisPass, injected)
		}

		chiObjs, err := RenderManifestFiles(artifact, []string{"clickhouse/altinity-chi.yaml"}, map[string]any{
			"instance": "demo",
			"settings": map[string]any{
				"version":       "25.3",
				"username":      injected,
				"shardsCount":   1,
				"replicasCount": 2,
				"cpu":           injected,
				"memory":        injected,
				"storageSize":   injected,
			},
			"secrets": map[string]string{
				"password": injected,
			},
		})
		if err != nil {
			t.Fatalf("altinity-chi render failed: %v", err)
		}
		if len(chiObjs) != 1 || chiObjs[0].GetKind() != "ClickHouseInstallation" {
			t.Fatalf("expected 1 ClickHouseInstallation, got %d", len(chiObjs))
		}
		users, _, _ := unstructured.NestedMap(chiObjs[0].Object, "spec", "configuration", "users")
		if len(users) != 2 || users[injected+"/password"] != injected || users[injected+"/networks/ip"] != "::/0" {
			t.Fatalf("unexpected users map: %#v", users)
		}
	})
}
