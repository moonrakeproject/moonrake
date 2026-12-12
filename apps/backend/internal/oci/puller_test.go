package oci

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/google/go-containerregistry/pkg/name"
	"github.com/google/go-containerregistry/pkg/registry"

	v1alpha1 "github.com/moonrakeproject/moonrake/apps/operator/api/v1alpha1"
)

func newTestRegistry() http.Handler {
	return registry.New(registry.Logger(log.New(io.Discard, "", 0)))
}

func serverHost(t *testing.T, rawURL string) string {
	t.Helper()
	u, err := url.Parse(rawURL)
	if err != nil {
		t.Fatalf("parse url %q: %v", rawURL, err)
	}
	return u.Host
}

func sampleManifest(apiVersion string) *Manifest {
	return &Manifest{
		Name:             "postgres",
		DisplayName:      "PostgreSQL",
		Description:      "Managed PostgreSQL databases",
		Version:          "1.2.0",
		PluginAPIVersion: apiVersion,
		UIEntry:          "entry.js",
		ComponentTypes: []ComponentTypeManifest{{
			ID:             "postgres",
			DisplayName:    "PostgreSQL",
			SchemaVersion:  1,
			SettingsSchema: json.RawMessage(`{"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object","properties":{"version":{"type":"string"}}}`),
			Outputs:        []OutputManifest{{Name: "url", Sensitive: true}},
		}},
		Panels: []PanelManifest{{
			ID:             "backups",
			Title:          "Backups",
			ComponentTypes: []string{"postgres"},
		}},
		Actions: []ActionManifest{{
			ID:             "backup",
			DisplayName:    "Run Backup",
			ComponentTypes: []string{"postgres"},
			Role:           v1alpha1.PluginActionRoleDeployer,
			Mutating:       true,
		}},
		Permissions: []v1alpha1.PluginPolicyRule{{
			APIGroups: []string{"apps"},
			Resources: []string{"statefulsets"},
			Verbs:     []string{"get", "list", "watch"},
		}},
	}
}

func TestValidateRef(t *testing.T) {
	t.Parallel()

	const validDigest = "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

	tests := []struct {
		name    string
		ref     string
		wantErr bool
	}{
		{name: "pinned semver tag", ref: "ghcr.io/moonrakeproject/plugin-pg:1.0.0"},
		{name: "pinned tag on host with port", ref: "127.0.0.1:5000/moonrake/plugin-pg:0.2.1"},
		{name: "pinned digest", ref: "ghcr.io/moonrakeproject/plugin-pg@" + validDigest},
		{name: "pinned tag and digest", ref: "ghcr.io/moonrakeproject/plugin-pg:1.0.0@" + validDigest},
		{name: "empty ref", ref: "", wantErr: true},
		{name: "explicit latest tag", ref: "ghcr.io/moonrakeproject/plugin-pg:latest", wantErr: true},
		{name: "untagged implies latest", ref: "ghcr.io/moonrakeproject/plugin-pg", wantErr: true},
		{name: "untagged with port", ref: "localhost:5000/moonrake/plugin-pg", wantErr: true},
		{name: "empty tag", ref: "ghcr.io/moonrakeproject/plugin-pg:", wantErr: true},
		{name: "malformed digest", ref: "ghcr.io/moonrakeproject/plugin-pg@sha256:bad", wantErr: true},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			_, err := ValidateRef(tc.ref, name.Insecure)
			if tc.wantErr {
				if !errors.Is(err, ErrInvalidReference) {
					t.Fatalf("ValidateRef(%q) err = %v, want ErrInvalidReference", tc.ref, err)
				}
				return
			}
			if err != nil {
				t.Fatalf("ValidateRef(%q) unexpected err = %v", tc.ref, err)
			}
		})
	}
}

func TestRefWithDigest(t *testing.T) {
	t.Parallel()
	const d = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

	tests := []struct {
		ref    string
		digest string
		want   string
	}{
		{"ghcr.io/moonrake/pg:1.0.0", d, "ghcr.io/moonrake/pg@" + d},
		{"127.0.0.1:5000/moonrake/pg:1.0.0", d, "127.0.0.1:5000/moonrake/pg@" + d},
		{"ghcr.io/moonrake/pg@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", d, "ghcr.io/moonrake/pg@" + d},
		{"ghcr.io/moonrake/pg:1.0.0", "", "ghcr.io/moonrake/pg:1.0.0"},
	}

	for _, tc := range tests {
		if got := RefWithDigest(tc.ref, tc.digest); got != tc.want {
			t.Errorf("RefWithDigest(%q, %q) = %q, want %q", tc.ref, tc.digest, got, tc.want)
		}
	}
}

func TestCheckAPICompatible(t *testing.T) {
	t.Parallel()

	if err := CheckAPICompatible("1.0", "1.0"); err != nil {
		t.Fatalf("1.0 should be compatible with 1.0: %v", err)
	}
	if err := CheckAPICompatible("1.4.2", "1.0"); err != nil {
		t.Fatalf("1.4.2 should be compatible with 1.0: %v", err)
	}
	if err := CheckAPICompatible("2.0", "1.0"); !errors.Is(err, ErrIncompatibleAPI) {
		t.Fatalf("2.0 err = %v, want ErrIncompatibleAPI", err)
	}
	if err := CheckAPICompatible("not-a-version", "1.0"); !errors.Is(err, ErrIncompatibleAPI) {
		t.Fatalf("invalid version err = %v, want ErrIncompatibleAPI", err)
	}
}

func TestPullerInspectFetchCacheAndReadUIFile(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	regHandler := newTestRegistry()

	var blobGets atomic.Int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet && strings.Contains(r.URL.Path, "/blobs/") {
			blobGets.Add(1)
		}
		regHandler.ServeHTTP(w, r)
	}))
	defer srv.Close()

	regHost := serverHost(t, srv.URL)
	tagRef := regHost + "/moonrake/plugin-pg:1.2.0"

	uiTar, err := BuildTarGz(map[string][]byte{
		"panels/backups.js": []byte("export default function Backups() {}\n"),
		"styles/panel.css":  []byte(".panel { color: red; }\n"),
	})
	if err != nil {
		t.Fatalf("BuildTarGz: %v", err)
	}

	pushedDigest, err := Push(ctx, tagRef, ArtifactInput{
		Manifest: sampleManifest("1.0"),
		UI:       uiTar,
	}, PushOptions{Insecure: true})
	if err != nil {
		t.Fatalf("Push: %v", err)
	}

	cacheDir := t.TempDir()
	puller := NewPuller(cacheDir)
	puller.Insecure = true

	// Inspect only fetches the manifest config blob, not the UI layer.
	blobGets.Store(0)
	inspected, err := puller.Inspect(ctx, tagRef, nil)
	if err != nil {
		t.Fatalf("Inspect: %v", err)
	}
	if inspected.Digest != pushedDigest {
		t.Fatalf("Inspect digest = %q, want %q", inspected.Digest, pushedDigest)
	}
	if !inspected.Compatible || inspected.IncompatibleReason != "" {
		t.Fatalf("Inspect compatibility = %v (%q), want compatible", inspected.Compatible, inspected.IncompatibleReason)
	}
	if inspected.Manifest.Name != "postgres" || inspected.Manifest.Version != "1.2.0" {
		t.Fatalf("Inspect manifest = %+v", inspected.Manifest)
	}
	if got := blobGets.Load(); got != 1 {
		t.Fatalf("Inspect fetched %d blobs, want 1 (manifest only)", got)
	}

	// FetchAssets downloads manifest + UI layer and unpacks into <cacheDir>/<sha256-hex>/.
	assets, err := puller.FetchAssets(ctx, tagRef, nil)
	if err != nil {
		t.Fatalf("FetchAssets: %v", err)
	}
	if assets.Digest != pushedDigest {
		t.Fatalf("FetchAssets digest = %q, want %q", assets.Digest, pushedDigest)
	}
	hexPart := strings.TrimPrefix(pushedDigest, "sha256:")
	wantDir := filepath.Join(cacheDir, hexPart)
	if assets.Dir != wantDir {
		t.Fatalf("assets.Dir = %q, want %q", assets.Dir, wantDir)
	}

	jsBytes, err := assets.ReadUIFile("panels/backups.js")
	if err != nil || !strings.Contains(string(jsBytes), "export default function Backups") {
		t.Fatalf("ReadUIFile(panels/backups.js) = %q, %v", string(jsBytes), err)
	}

	// Traversal attempts are rejected.
	for _, bad := range []string{"../manifest.json", "panels/../../manifest.json", "/etc/passwd", `panels\backups.js`, "", "."} {
		if _, err := assets.ReadUIFile(bad); !errors.Is(err, ErrPathTraversal) {
			t.Errorf("ReadUIFile(%q) err = %v, want ErrPathTraversal", bad, err)
		}
	}

	// Missing file returns os.ErrNotExist.
	if _, err := assets.ReadUIFile("panels/missing.js"); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("ReadUIFile(missing) err = %v, want os.ErrNotExist", err)
	}

	// Close registry and verify digest-pinned FetchAssets serves strictly from local cache.
	srv.Close()
	digestRef := RefWithDigest(tagRef, pushedDigest)
	offlineAssets, err := puller.FetchAssets(ctx, digestRef, nil)
	if err != nil {
		t.Fatalf("offline FetchAssets: %v", err)
	}
	cssBytes, err := offlineAssets.ReadUIFile("styles/panel.css")
	if err != nil || !strings.Contains(string(cssBytes), "color: red") {
		t.Fatalf("offline ReadUIFile = %q, %v", string(cssBytes), err)
	}
}

func TestPullerInspectIncompatibleVersion(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	srv := httptest.NewServer(newTestRegistry())
	defer srv.Close()

	ref := serverHost(t, srv.URL) + "/moonrake/plugin-future:2.0.0"
	if _, err := Push(ctx, ref, ArtifactInput{
		Manifest: sampleManifest("2.0"),
	}, PushOptions{Insecure: true}); err != nil {
		t.Fatalf("Push: %v", err)
	}

	puller := NewPuller(t.TempDir())
	puller.Insecure = true

	res, err := puller.Inspect(ctx, ref, nil)
	if err != nil {
		t.Fatalf("Inspect unexpected error: %v", err)
	}
	if res.Compatible {
		t.Fatalf("expected Compatible=false for pluginApiVersion 2.0")
	}
	if res.IncompatibleReason == "" {
		t.Fatalf("expected non-empty IncompatibleReason")
	}
	if res.Manifest.PluginAPIVersion != "2.0" {
		t.Fatalf("PluginAPIVersion = %q, want 2.0", res.Manifest.PluginAPIVersion)
	}

	if _, err := puller.FetchAssets(ctx, ref, nil); !errors.Is(err, ErrIncompatibleAPI) {
		t.Fatalf("FetchAssets err = %v, want ErrIncompatibleAPI", err)
	}
}

func TestPullerRejectsZipSlipInUILayer(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	srv := httptest.NewServer(newTestRegistry())
	defer srv.Close()

	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	evil := []byte("pwned")
	if err := tw.WriteHeader(&tar.Header{
		Name:     "../escape.js",
		Mode:     0o644,
		Size:     int64(len(evil)),
		Typeflag: tar.TypeReg,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := tw.Write(evil); err != nil {
		t.Fatal(err)
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}

	ref := serverHost(t, srv.URL) + "/moonrake/evil:1.0.0"
	if _, err := Push(ctx, ref, ArtifactInput{
		Manifest: sampleManifest("1.0"),
		UI:       buf.Bytes(),
	}, PushOptions{Insecure: true}); err != nil {
		t.Fatalf("Push: %v", err)
	}

	puller := NewPuller(t.TempDir())
	puller.Insecure = true
	if _, err := puller.FetchAssets(ctx, ref, nil); !errors.Is(err, ErrPathTraversal) {
		t.Fatalf("FetchAssets err = %v, want ErrPathTraversal", err)
	}
}

func TestPullerWithPullSecret(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	regHandler := newTestRegistry()
	wantAuth := "Basic " + base64.StdEncoding.EncodeToString([]byte("moonuser:moonpass"))

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != wantAuth {
			w.Header().Set("WWW-Authenticate", `Basic realm="test"`)
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		regHandler.ServeHTTP(w, r)
	}))
	defer srv.Close()

	regHost := serverHost(t, srv.URL)
	dockerCfg, err := json.Marshal(map[string]any{
		"auths": map[string]any{
			regHost: map[string]string{
				"username": "moonuser",
				"password": "moonpass",
			},
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	ref := regHost + "/moonrake/private-plugin:1.0.0"
	if _, err := Push(ctx, ref, ArtifactInput{
		Manifest: sampleManifest("1.0"),
	}, PushOptions{Insecure: true, PullSecret: dockerCfg}); err != nil {
		t.Fatalf("Push with auth: %v", err)
	}

	puller := NewPuller(t.TempDir())
	puller.Insecure = true

	if _, err := puller.Inspect(ctx, ref, nil); err == nil {
		t.Fatalf("expected Inspect without pull secret to fail")
	}

	res, err := puller.Inspect(ctx, ref, dockerCfg)
	if err != nil {
		t.Fatalf("Inspect with pull secret: %v", err)
	}
	if res.Manifest.Name != "postgres" {
		t.Fatalf("manifest name = %q, want postgres", res.Manifest.Name)
	}
}

func TestManifestUIEntryValidationAndSlimPanels(t *testing.T) {
	t.Parallel()

	t.Run("panels require uiEntry", func(t *testing.T) {
		t.Parallel()
		m := sampleManifest("1.0")
		m.UIEntry = ""
		if err := m.Validate(); err == nil {
			t.Fatalf("expected error when panels is non-empty and uiEntry is empty")
		}
	})

	t.Run("rejects traversal in uiEntry", func(t *testing.T) {
		t.Parallel()
		for _, bad := range []string{"../entry.js", "/entry.js", "a\\b.js", "."} {
			m := sampleManifest("1.0")
			m.UIEntry = bad
			if err := m.Validate(); err == nil {
				t.Errorf("expected Validate error for uiEntry=%q", bad)
			}
		}
	})

	t.Run("to status summaries preserves slimmed panels", func(t *testing.T) {
		t.Parallel()
		m := sampleManifest("1.0")
		summaries := m.ToStatusSummaries()
		if len(summaries.Panels) != 1 || summaries.Panels[0].ID != "backups" || summaries.Panels[0].Title != "Backups" {
			t.Fatalf("summaries.Panels = %+v", summaries.Panels)
		}
	})
}
