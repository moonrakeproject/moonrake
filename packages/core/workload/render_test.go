package workload_test

import (
	"slices"
	"strings"
	"testing"

	"github.com/moonrakeproject/moonrake/packages/core/oci"
	"github.com/moonrakeproject/moonrake/packages/core/workload"
)

func TestEvalWhen(t *testing.T) {
	t.Parallel()

	settings := map[string]any{
		"enabled":  true,
		"disabled": false,
		"replicas": 3,
		"zero":     0,
		"name":     "hello",
		"empty":    "",
		"nested":   map[string]any{"tls": true},
	}

	cases := []struct {
		expr string
		want bool
	}{
		{"", true},
		{".enabled", true},
		{".disabled", false},
		{".missing", false},
		{".replicas > 1", true},
		{".zero", false},
		{".name", true},
		{".empty", false},
		{`.name == "hello"`, true},
		{".nested.tls", true},
	}

	for _, tc := range cases {
		got, err := workload.EvalWhen(t.Context(), tc.expr, settings)
		if err != nil {
			t.Fatalf("EvalWhen(%q) unexpected error: %v", tc.expr, err)
		}
		if got != tc.want {
			t.Errorf("EvalWhen(%q) = %v, want %v", tc.expr, got, tc.want)
		}
	}
}

func TestTemplateHelpers(t *testing.T) {
	t.Parallel()

	data := map[string]any{
		"settings": map[string]any{
			"pgUri":       "postgresql://app%20user:p%40ss%3Aword@pg.acme.svc:5432/mydb?sslmode=require",
			"image":       "localhost:5000/acme/api",
			"tag":         "1.2.0",
			"taggedImage": "nginx:1.27",
			"digestImage": "ghcr.io/acme/api@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
			"padded":      "  HeLLo  ",
			"obj":         map[string]any{"a": 1},
		},
	}

	cases := []struct {
		tmpl string
		want string
	}{
		{`{{ pgToJdbc .settings.pgUri }}`, "jdbc:postgresql://pg.acme.svc:5432/mydb?sslmode=require"},
		{`{{ pgToJdbc "" }}`, ""},
		{`{{ pgToJdbc .settings.missing }}`, ""},
		{`{{ pgUser .settings.pgUri }}`, "app user"},
		{`{{ pgPassword .settings.pgUri }}`, "p@ss:word"},
		{`{{ imageRef .settings.image .settings.tag }}`, "localhost:5000/acme/api:1.2.0"},
		{`{{ imageRef .settings.taggedImage "9.9.9" }}`, "nginx:1.27"},
		{`{{ imageRef .settings.digestImage "9.9.9" }}`, "ghcr.io/acme/api@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"},
		{`{{ imageRef "nginx" "1.27" }}`, "nginx:1.27"},
		{`{{ .settings.padded | trim | lower }}`, "hello"},
		{`{{ .settings.padded | trim | upper }}`, "HELLO"},
		{`{{ .settings.missing | default "fallback" }}`, "fallback"},
		{`{{ .settings.tag | default "fallback" }}`, "1.2.0"},
		{`{{ json .settings.obj }}`, `{"a":1}`},
	}

	for _, tc := range cases {
		got, err := workload.RenderTemplate(tc.tmpl, data)
		if err != nil {
			t.Fatalf("RenderTemplate(%q) error: %v", tc.tmpl, err)
		}
		if got != tc.want {
			t.Errorf("RenderTemplate(%q) = %q, want %q", tc.tmpl, got, tc.want)
		}
	}
}

func TestGenerateSecretValue(t *testing.T) {
	t.Parallel()

	for _, tc := range []struct {
		gen    string
		length int
	}{
		{oci.SecretGenerateAlphanumeric, 24},
		{oci.SecretGenerateHex, 32},
		{oci.SecretGenerateBase64, 40},
		{oci.SecretGenerateAlphanumeric, 0}, // defaults to 32
	} {
		val, err := workload.GenerateSecretValue(oci.WorkloadSecretSpec{Generate: tc.gen, Length: tc.length})
		if err != nil {
			t.Fatalf("GenerateSecretValue(%+v) error: %v", tc, err)
		}
		wantLen := tc.length
		if wantLen == 0 {
			wantLen = 32
		}
		if len(val) != wantLen {
			t.Fatalf("GenerateSecretValue(%+v) len = %d, want %d", tc, len(val), wantLen)
		}
	}
}

func TestRenderWorkloadAndSecretTainting(t *testing.T) {
	t.Parallel()

	spec := oci.WorkloadSpec{
		Kind:     oci.WorkloadKindStateful,
		Image:    `{{ imageRef "postgres" .settings.version }}`,
		Replicas: `{{ .settings.replicas | default 1 }}`,
		Args: []oci.WorkloadArg{
			{Values: []string{"-c", "listen_addresses=*"}},
			{When: ".maxConnections > 0", Values: []string{"-c", "max_connections={{.settings.maxConnections}}"}},
			{When: ".disabledFlag", Values: []string{"--never"}},
		},
		Env: map[string]oci.WorkloadEnvValue{
			"POSTGRES_USER":     {Value: "{{.settings.user}}"},
			"POSTGRES_PASSWORD": {Value: "{{.secrets.password}}"},
			"POSTGRES_DB":       {Value: "{{.settings.database}}"},
			"SSL_MODE":          {When: ".ssl", Value: "require"},
			"SKIP_ME":           {When: ".disabledFlag", Value: "nope"},
		},
		Ports: []oci.WorkloadPort{
			{Name: "postgres", Port: "5432"},
		},
		Files: []oci.WorkloadFile{
			{Path: "/etc/pg/custom.conf", Content: "max_connections = {{.settings.maxConnections}}"},
			{Path: "/etc/pg/secret.key", Content: "key={{.secrets.password}}", Secret: true},
			{Path: "/etc/pg/skip.conf", Content: "skip", When: ".disabledFlag"},
		},
		Volumes: []oci.WorkloadVolume{
			{Name: "data", MountPath: "/var/lib/postgresql/data", Size: "{{.settings.storageSize}}"},
		},
		Resources: &oci.WorkloadResources{
			CPU:         "250m",
			Memory:      "512Mi",
			CPULimit:    "1",
			MemoryLimit: "1Gi",
		},
		Probes: &oci.WorkloadProbes{
			Readiness: &oci.WorkloadProbe{
				Exec:          []string{"pg_isready", "-U", "{{.settings.user}}"},
				PeriodSeconds: 5,
			},
			Liveness: &oci.WorkloadProbe{
				TCPSocket:     &oci.WorkloadTCPSocketAction{Port: "postgres"},
				PeriodSeconds: 10,
			},
		},
		Route: &oci.WorkloadRoute{
			When:       ".publicHost",
			Host:       "{{.settings.publicHost}}",
			Port:       "postgres",
			PathPrefix: "/pg",
		},
	}

	outputs := []oci.OutputManifest{
		// Deliberately declare DATABASE_URL before PGHOST & PGPASSWORD and omit Sensitive: true
		// to verify multi-pass resolution AND automatic taint propagation.
		{
			Name:      "DATABASE_URL",
			Value:     "postgresql://{{.settings.user}}:{{.outputs.PGPASSWORD}}@{{.outputs.PGHOST}}:{{.service.port.postgres}}/{{.settings.database}}",
			Sensitive: false,
		},
		{Name: "PGHOST", Value: "{{.service.host}}"},
		{Name: "PGPORT", Value: "{{.service.port.postgres}}"},
		{Name: "PGPASSWORD", Value: "{{.secrets.password}}", Sensitive: false},
		{Name: "ROUTE_URL", Value: "{{.route.url}}"},
	}

	rendered, err := workload.Render(t.Context(), workload.RenderArgs{
		Spec:        spec,
		Outputs:     outputs,
		Settings:    map[string]any{"version": "16", "user": "app", "database": "appdb", "maxConnections": 200, "storageSize": "10Gi", "ssl": true, "publicHost": "pg.example.com"},
		Secrets:     map[string]string{"password": "super-secret-value"},
		Instance:    "pg",
		Component:   "pg",
		Environment: "staging",
		Project:     "acme",
		Namespace:   "acme-staging",
		RouteScheme: "https",
	})
	if err != nil {
		t.Fatalf("Render failed: %v", err)
	}

	if rendered.Image != "postgres:16" {
		t.Fatalf("image = %q, want postgres:16", rendered.Image)
	}
	if rendered.Replicas != 1 {
		t.Fatalf("replicas = %d, want 1", rendered.Replicas)
	}
	wantArgs := []string{"-c", "listen_addresses=*", "-c", "max_connections=200"}
	if !slices.Equal(rendered.Args, wantArgs) {
		t.Fatalf("args = %v, want %v", rendered.Args, wantArgs)
	}

	// Verify POSTGRES_PASSWORD uses SecretKeyRef to pg-secrets (never plaintext).
	envByName := map[string]workload.RenderedEnvVar{}
	for _, ev := range rendered.Env {
		envByName[ev.Name] = ev
	}
	if _, skipped := envByName["SKIP_ME"]; skipped {
		t.Fatal("SKIP_ME should have been excluded by when condition")
	}
	pwEnv := envByName["POSTGRES_PASSWORD"]
	if pwEnv.Value != "" || pwEnv.SecretKeyRef == nil ||
		pwEnv.SecretKeyRef.Name != "pg-secrets" || pwEnv.SecretKeyRef.Key != "password" {
		t.Fatalf("POSTGRES_PASSWORD must use SecretKeyRef to pg-secrets, got %+v", pwEnv)
	}
	if envByName["SSL_MODE"].Value != "require" {
		t.Fatalf("SSL_MODE = %+v", envByName["SSL_MODE"])
	}

	// Verify config vs secret files separation.
	if len(rendered.ConfigFiles) != 1 || rendered.ConfigFiles["custom.conf"] != "max_connections = 200" {
		t.Fatalf("unexpected ConfigFiles: %+v", rendered.ConfigFiles)
	}
	if len(rendered.SecretFiles) != 1 || string(rendered.SecretFiles["secret.key"]) != "key=super-secret-value" {
		t.Fatalf("unexpected SecretFiles: %+v", rendered.SecretFiles)
	}

	// Verify volumes & resources.
	if len(rendered.Volumes) != 1 || rendered.Volumes[0].Size != "10Gi" {
		t.Fatalf("unexpected Volumes: %+v", rendered.Volumes)
	}
	if rendered.Resources.CPURequest != "250m" || rendered.Resources.MemoryLimit != "1Gi" {
		t.Fatalf("unexpected Resources: %+v", rendered.Resources)
	}

	// Verify probes resolved port name "postgres" -> 5432.
	if rendered.LivenessProbe == nil || rendered.LivenessProbe.TCPSocket == nil || rendered.LivenessProbe.TCPSocket.Port != 5432 {
		t.Fatalf("unexpected liveness probe: %+v", rendered.LivenessProbe)
	}
	if rendered.Route == nil || rendered.Route.URL != "https://pg.example.com/pg" {
		t.Fatalf("unexpected route: %+v", rendered.Route)
	}

	// Verify outputs: non-sensitive in status, secret-derived automatically tainted sensitive!
	if got := rendered.Outputs.StatusOutputs["PGHOST"]; got.Sensitive || got.Value != "pg.acme-staging.svc" {
		t.Fatalf("PGHOST = %+v", got)
	}
	if got := rendered.Outputs.StatusOutputs["ROUTE_URL"]; got.Sensitive || got.Value != "https://pg.example.com/pg" {
		t.Fatalf("ROUTE_URL = %+v", got)
	}
	for _, key := range []string{"PGPASSWORD", "DATABASE_URL"} {
		got := rendered.Outputs.StatusOutputs[key]
		if !got.Sensitive || got.Value != "" {
			t.Fatalf("%s must be automatically tainted sensitive with empty status value, got %+v", key, got)
		}
		if !strings.Contains(string(rendered.Outputs.SecretData[key]), "super-secret-value") {
			t.Fatalf("SecretData[%s] missing password: %q", key, string(rendered.Outputs.SecretData[key]))
		}
	}
	wantDSN := "postgresql://app:super-secret-value@pg.acme-staging.svc:5432/appdb"
	if string(rendered.Outputs.SecretData["DATABASE_URL"]) != wantDSN {
		t.Fatalf("DATABASE_URL = %q, want %q", string(rendered.Outputs.SecretData["DATABASE_URL"]), wantDSN)
	}
}

func TestRenderOutputsDetectsCycles(t *testing.T) {
	t.Parallel()

	_, err := workload.RenderOutputs([]oci.OutputManifest{
		{Name: "A", Value: "{{.outputs.B}}"},
		{Name: "B", Value: "{{.outputs.A}}"},
	}, map[string]any{}, nil)
	if err == nil || !strings.Contains(err.Error(), "cyclic") {
		t.Fatalf("expected cyclic output error, got %v", err)
	}
}

func TestRenderFilesUniqueKeysOnCollision(t *testing.T) {
	t.Parallel()

	spec := oci.WorkloadSpec{
		Kind:  oci.WorkloadKindStateless,
		Image: "nginx:1.27",
		Files: []oci.WorkloadFile{
			// Config files with a pre-claimed suffixed key (/b/2-conf) and chained collisions.
			{Path: "/a/conf", Content: "config-a"},
			{Path: "/b/2-conf", Content: "config-b"},
			{Path: "/c/conf", Content: "config-c"},
			{Path: "/d/3-conf", Content: "config-d"},
			{Path: "/e/conf", Content: "config-e"},
			// Secret files with the same collision pattern.
			{Path: "/sa/token", Content: "secret-a", Secret: true},
			{Path: "/sb/7-token", Content: "secret-b", Secret: true},
			{Path: "/sc/token", Content: "secret-c", Secret: true},
		},
	}

	rendered, err := workload.Render(t.Context(), workload.RenderArgs{
		Spec:        spec,
		Instance:    "web",
		Component:   "web",
		Environment: "prod",
		Project:     "acme",
		Namespace:   "acme-prod",
	})
	if err != nil {
		t.Fatalf("Render failed: %v", err)
	}

	wantConfigByPath := map[string]string{
		"/a/conf":   "config-a",
		"/b/2-conf": "config-b",
		"/c/conf":   "config-c",
		"/d/3-conf": "config-d",
		"/e/conf":   "config-e",
	}
	if len(rendered.ConfigFiles) != len(wantConfigByPath) {
		t.Fatalf("len(ConfigFiles) = %d, want %d: %+v", len(rendered.ConfigFiles), len(wantConfigByPath), rendered.ConfigFiles)
	}
	if len(rendered.ConfigMounts) != len(wantConfigByPath) {
		t.Fatalf("len(ConfigMounts) = %d, want %d: %+v", len(rendered.ConfigMounts), len(wantConfigByPath), rendered.ConfigMounts)
	}
	seenConfigKeys := map[string]bool{}
	for _, m := range rendered.ConfigMounts {
		if seenConfigKeys[m.SubPath] {
			t.Fatalf("duplicate ConfigMount SubPath %q", m.SubPath)
		}
		seenConfigKeys[m.SubPath] = true
		wantContent, ok := wantConfigByPath[m.MountPath]
		if !ok {
			t.Fatalf("unexpected ConfigMount path %q", m.MountPath)
		}
		gotContent, exists := rendered.ConfigFiles[m.SubPath]
		if !exists {
			t.Fatalf("ConfigFiles missing key %q for mount %q", m.SubPath, m.MountPath)
		}
		if gotContent != wantContent {
			t.Errorf("ConfigFiles[%q] (mount %q) = %q, want %q", m.SubPath, m.MountPath, gotContent, wantContent)
		}
	}

	wantSecretByPath := map[string]string{
		"/sa/token":   "secret-a",
		"/sb/7-token": "secret-b",
		"/sc/token":   "secret-c",
	}
	if len(rendered.SecretFiles) != len(wantSecretByPath) {
		t.Fatalf("len(SecretFiles) = %d, want %d: %+v", len(rendered.SecretFiles), len(wantSecretByPath), rendered.SecretFiles)
	}
	if len(rendered.SecretMounts) != len(wantSecretByPath) {
		t.Fatalf("len(SecretMounts) = %d, want %d: %+v", len(rendered.SecretMounts), len(wantSecretByPath), rendered.SecretMounts)
	}
	seenSecretKeys := map[string]bool{}
	for _, m := range rendered.SecretMounts {
		if seenSecretKeys[m.SubPath] {
			t.Fatalf("duplicate SecretMount SubPath %q", m.SubPath)
		}
		seenSecretKeys[m.SubPath] = true
		wantContent, ok := wantSecretByPath[m.MountPath]
		if !ok {
			t.Fatalf("unexpected SecretMount path %q", m.MountPath)
		}
		gotContent, exists := rendered.SecretFiles[m.SubPath]
		if !exists {
			t.Fatalf("SecretFiles missing key %q for mount %q", m.SubPath, m.MountPath)
		}
		if string(gotContent) != wantContent {
			t.Errorf("SecretFiles[%q] (mount %q) = %q, want %q", m.SubPath, m.MountPath, string(gotContent), wantContent)
		}
	}
}
