package oci

import (
	"encoding/json"
	"slices"
	"testing"
)

func TestWorkloadSpecUnmarshalAndRoundTrip(t *testing.T) {
	t.Parallel()

	raw := `{
		"name": "postgres",
		"version": "1.0.0",
		"pluginApiVersion": "1.0",
		"capabilities": ["component:read", "jobs:run"],
		"componentTypes": [
			{
				"id": "postgres",
				"workload": {
					"kind": "stateful",
					"image": "postgres:{{.settings.version}}",
					"replicas": 2,
					"command": [
						"docker-entrypoint.sh",
						{"when": ".customCmd", "value": "postgres"}
					],
					"args": [
						"-c",
						{"when": ".maxConnections > 0", "value": ["-c", "max_connections={{.settings.maxConnections}}"]}
					],
					"env": {
						"POSTGRES_USER": "postgres",
						"POSTGRES_SSL": {"when": ".ssl", "value": "on"}
					},
					"inheritEnvVars": false,
					"ports": [
						{"name": "postgres", "port": 5432, "protocol": "TCP"}
					],
					"secrets": {
						"password": {"generate": "alphanumeric", "length": 32}
					},
					"files": [
						{"path": "/etc/postgresql/custom.conf", "content": "max_connections = 200", "when": ".customConf"},
						{"path": "/etc/postgresql/secret.key", "content": "{{.secrets.password}}", "secret": true}
					],
					"volumes": [
						{"name": "data", "mountPath": "/var/lib/postgresql/data", "size": "{{.settings.storageSize}}"}
					],
					"resources": {
						"cpu": "250m",
						"memory": "512Mi",
						"cpuLimit": "1",
						"memoryLimit": "1Gi"
					},
					"probes": {
						"readiness": {"exec": ["pg_isready", "-U", "postgres"], "initialDelaySeconds": 5, "periodSeconds": 10},
						"liveness": {"tcpSocket": {"port": 5432}, "periodSeconds": 15}
					},
					"route": {
						"when": ".public",
						"host": "{{.settings.host}}",
						"port": 5432,
						"pathPrefix": "/"
					}
				},
				"outputs": [
					{"name": "PGHOST", "value": "{{.service.host}}"},
					{"name": "PGPASSWORD", "value": "{{.secrets.password}}", "sensitive": true}
				]
			}
		]
	}`

	m, err := ParseManifest([]byte(raw))
	if err != nil {
		t.Fatalf("ParseManifest failed: %v", err)
	}
	w := m.ComponentTypes[0].Workload
	if w.Replicas != "2" {
		t.Fatalf("replicas = %q, want 2", w.Replicas)
	}
	if len(w.Command) != 2 || !slices.Equal(w.Command[0].Values, []string{"docker-entrypoint.sh"}) || w.Command[1].When != ".customCmd" {
		t.Fatalf("unexpected command: %+v", w.Command)
	}
	if len(w.Args) != 2 || !slices.Equal(w.Args[1].Values, []string{"-c", "max_connections={{.settings.maxConnections}}"}) {
		t.Fatalf("unexpected args: %+v", w.Args)
	}
	if w.Env["POSTGRES_USER"].Value != "postgres" || w.Env["POSTGRES_USER"].When != "" {
		t.Fatalf("unexpected POSTGRES_USER env: %+v", w.Env["POSTGRES_USER"])
	}
	if w.Env["POSTGRES_SSL"].Value != "on" || w.Env["POSTGRES_SSL"].When != ".ssl" {
		t.Fatalf("unexpected POSTGRES_SSL env: %+v", w.Env["POSTGRES_SSL"])
	}
	if w.Ports[0].Port != "5432" {
		t.Fatalf("port = %q, want 5432", w.Ports[0].Port)
	}

	// Verify round-trip JSON marshaling preserves structure cleanly.
	remarshaled, err := json.Marshal(m)
	if err != nil {
		t.Fatalf("Marshal failed: %v", err)
	}
	m2, err := ParseManifest(remarshaled)
	if err != nil {
		t.Fatalf("re-parse failed: %v", err)
	}
	if m2.ComponentTypes[0].Workload.Replicas != "2" ||
		!slices.Equal(m2.ComponentTypes[0].Workload.Args[1].Values, w.Args[1].Values) {
		t.Fatalf("round-trip mismatch: %+v", m2.ComponentTypes[0].Workload)
	}
}

func TestManifestValidationErrors(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name string
		raw  string
	}{
		{
			name: "invalid capability",
			raw:  `{"name":"p","version":"1.0.0","pluginApiVersion":"1.0","capabilities":["k8s:admin"]}`,
		},
		{
			name: "duplicate capability",
			raw:  `{"name":"p","version":"1.0.0","pluginApiVersion":"1.0","capabilities":["jobs:run","jobs:run"]}`,
		},
		{
			name: "invalid workload kind",
			raw:  `{"name":"p","version":"1.0.0","pluginApiVersion":"1.0","componentTypes":[{"id":"c","workload":{"kind":"daemonset","image":"nginx:1.27"}}]}`,
		},
		{
			name: "missing workload image",
			raw:  `{"name":"p","version":"1.0.0","pluginApiVersion":"1.0","componentTypes":[{"id":"c","workload":{"kind":"stateless"}}]}`,
		},
		{
			name: "invalid secret generator",
			raw:  `{"name":"p","version":"1.0.0","pluginApiVersion":"1.0","componentTypes":[{"id":"c","workload":{"kind":"stateless","image":"nginx:1.27","secrets":{"pw":{"generate":"rsa"}}}}]}`,
		},
		{
			name: "duplicate port name",
			raw:  `{"name":"p","version":"1.0.0","pluginApiVersion":"1.0","componentTypes":[{"id":"c","workload":{"kind":"stateless","image":"nginx:1.27","ports":[{"name":"http","port":80},{"name":"http","port":8080}]}}]}`,
		},
		{
			name: "duplicate file path",
			raw:  `{"name":"p","version":"1.0.0","pluginApiVersion":"1.0","componentTypes":[{"id":"c","workload":{"kind":"stateless","image":"nginx:1.27","files":[{"path":"/etc/a","content":"1"},{"path":"/etc/a","content":"2"}]}}]}`,
		},
		{
			name: "relative file path",
			raw:  `{"name":"p","version":"1.0.0","pluginApiVersion":"1.0","componentTypes":[{"id":"c","workload":{"kind":"stateless","image":"nginx:1.27","files":[{"path":"etc/a","content":"1"}]}}]}`,
		},
		{
			name: "duplicate volume name",
			raw:  `{"name":"p","version":"1.0.0","pluginApiVersion":"1.0","componentTypes":[{"id":"c","workload":{"kind":"stateful","image":"postgres:16","volumes":[{"name":"data","mountPath":"/a","size":"1Gi"},{"name":"data","mountPath":"/b","size":"2Gi"}]}}]}`,
		},
		{
			name: "probe with multiple handlers",
			raw:  `{"name":"p","version":"1.0.0","pluginApiVersion":"1.0","componentTypes":[{"id":"c","workload":{"kind":"stateless","image":"nginx:1.27","probes":{"readiness":{"httpGet":{"path":"/","port":80},"tcpSocket":{"port":80}}}}}]}`,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if _, err := ParseManifest([]byte(tc.raw)); err == nil {
				t.Fatalf("ParseManifest succeeded for %s, want error", tc.name)
			}
		})
	}
}
