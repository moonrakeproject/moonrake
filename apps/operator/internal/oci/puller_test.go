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
	"sync"
	"sync/atomic"
	"testing"

	"github.com/google/go-containerregistry/pkg/name"
	"github.com/google/go-containerregistry/pkg/registry"
	"github.com/google/go-containerregistry/pkg/v1/empty"
	"github.com/google/go-containerregistry/pkg/v1/mutate"
	"github.com/google/go-containerregistry/pkg/v1/remote"
	"github.com/google/go-containerregistry/pkg/v1/static"
	"github.com/google/go-containerregistry/pkg/v1/types"

	v1alpha1 "github.com/moonrakeproject/moonrake/apps/operator/api/v1alpha1"
)

func TestValidateRef(t *testing.T) {
	t.Parallel()

	const validDigest = "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

	tests := []struct {
		name    string
		ref     string
		wantErr bool
	}{
		{name: "pinned semver tag", ref: "ghcr.io/moonrakeproject/plugin-app:1.0.0"},
		{name: "pinned tag on host with port", ref: "127.0.0.1:5000/moonrake/plugin-db:0.2.1"},
		{name: "pinned digest", ref: "ghcr.io/moonrakeproject/plugin-app@" + validDigest},
		{name: "pinned tag and digest", ref: "ghcr.io/moonrakeproject/plugin-app:1.0.0@" + validDigest},
		{name: "empty ref", ref: "", wantErr: true},
		{name: "whitespace only", ref: "   ", wantErr: true},
		{name: "leading whitespace", ref: " ghcr.io/moonrakeproject/plugin-app:1.0.0", wantErr: true},
		{name: "explicit latest tag", ref: "ghcr.io/moonrakeproject/plugin-app:latest", wantErr: true},
		{name: "untagged implies latest", ref: "ghcr.io/moonrakeproject/plugin-app", wantErr: true},
		{name: "untagged with registry port", ref: "localhost:5000/moonrake/plugin-app", wantErr: true},
		{name: "empty tag after colon", ref: "ghcr.io/moonrakeproject/plugin-app:", wantErr: true},
		{name: "malformed digest", ref: "ghcr.io/moonrakeproject/plugin-app@sha256:nothex", wantErr: true},
		{name: "invalid characters", ref: "ghcr.io/MOONRAKE/plugin:1.0.0", wantErr: true},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			_, err := ValidateRef(tc.ref, name.Insecure)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("ValidateRef(%q) succeeded, expected error", tc.ref)
				}
				if !errors.Is(err, ErrInvalidReference) {
					t.Fatalf("ValidateRef(%q) error = %v, want ErrInvalidReference", tc.ref, err)
				}
				return
			}
			if err != nil {
				t.Fatalf("ValidateRef(%q) unexpected error: %v", tc.ref, err)
			}
		})
	}
}

func TestCheckAPICompatible(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name      string
		pluginAPI string
		supported string
		wantErr   bool
		wantIncmp bool
	}{
		{name: "exact 1.0", pluginAPI: "1.0", supported: "1.0"},
		{name: "1.0.0 with 1.0", pluginAPI: "1.0.0", supported: "1.0"},
		{name: "1.x minor bump compatible with 1.0", pluginAPI: "1.4", supported: "1.0"},
		{name: "1.2.3 compatible with 1.x", pluginAPI: "1.2.3", supported: "1.x"},
		{name: "1.3 compatible with ^1.0", pluginAPI: "1.3", supported: "^1.0"},
		{name: "v-prefixed compatible", pluginAPI: "v1.2.0", supported: "1.0"},
		{name: "prerelease 1.x compatible", pluginAPI: "1.1.0-beta.1", supported: "1.0"},
		{name: "0.1 matches 0.1", pluginAPI: "0.1", supported: "0.1"},
		{name: "0.2 matches 0.x", pluginAPI: "0.2", supported: "0.x"},
		{name: "2.0 incompatible with 1.0", pluginAPI: "2.0", supported: "1.0", wantErr: true, wantIncmp: true},
		{name: "2.0.0 incompatible with 1.x", pluginAPI: "2.0.0", supported: "1.x", wantErr: true, wantIncmp: true},
		{name: "0.9 incompatible with 1.0", pluginAPI: "0.9", supported: "1.0", wantErr: true, wantIncmp: true},
		{name: "0.2 incompatible with 0.1", pluginAPI: "0.2", supported: "0.1", wantErr: true, wantIncmp: true},
		{name: "empty plugin version", pluginAPI: "", supported: "1.0", wantErr: true, wantIncmp: true},
		{name: "single number invalid", pluginAPI: "1", supported: "1.0", wantErr: true, wantIncmp: true},
		{name: "non-numeric invalid", pluginAPI: "1.a", supported: "1.0", wantErr: true, wantIncmp: true},
		{name: "negative major invalid", pluginAPI: "-1.0", supported: "1.0", wantErr: true, wantIncmp: true},
		{name: "too many parts invalid", pluginAPI: "1.2.3.4", supported: "1.0", wantErr: true, wantIncmp: true},
		{name: "invalid supported range", pluginAPI: "1.0", supported: "bad", wantErr: true, wantIncmp: false},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			err := CheckAPICompatible(tc.pluginAPI, tc.supported)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("CheckAPICompatible(%q, %q) succeeded, expected error", tc.pluginAPI, tc.supported)
				}
				if tc.wantIncmp && !errors.Is(err, ErrIncompatibleAPI) {
					t.Fatalf("CheckAPICompatible(%q, %q) error = %v, want ErrIncompatibleAPI", tc.pluginAPI, tc.supported, err)
				}
				return
			}
			if err != nil {
				t.Fatalf("CheckAPICompatible(%q, %q) unexpected error: %v", tc.pluginAPI, tc.supported, err)
			}
		})
	}
}

func TestPullerInspectFetchAndOfflineCache(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	regHandler := newTestRegistry()

	var blobGets atomic.Int64
	countingHandler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet && strings.Contains(r.URL.Path, "/blobs/") {
			blobGets.Add(1)
		}
		regHandler.ServeHTTP(w, r)
	})

	srv := httptest.NewServer(countingHandler)
	defer srv.Close()

	regHost := serverHost(t, srv.URL)
	tagRef := regHost + "/moonrake/plugin-suite:1.2.0"

	manifest := sampleManifest("1.0")
	uiTar, err := BuildTarGz(map[string][]byte{
		"index.js":         []byte("export const panel = 'ok';\n"),
		"assets/style.css": []byte("body { color: #fff; }\n"),
	})
	if err != nil {
		t.Fatalf("BuildTarGz ui: %v", err)
	}
	backendChart, err := BuildTarGz(map[string][]byte{
		"backend/Chart.yaml": []byte("apiVersion: v2\nname: plugin-suite-backend\nversion: 1.2.0\n"),
	})
	if err != nil {
		t.Fatalf("BuildTarGz backend chart: %v", err)
	}
	chartA, err := BuildTarGz(map[string][]byte{
		"a/Chart.yaml": []byte("apiVersion: v2\nname: chart-a\nversion: 1.2.0\n"),
	})
	if err != nil {
		t.Fatalf("BuildTarGz chart a: %v", err)
	}
	chartB, err := BuildTarGz(map[string][]byte{
		"b/Chart.yaml": []byte("apiVersion: v2\nname: chart-b\nversion: 1.2.0\n"),
	})
	if err != nil {
		t.Fatalf("BuildTarGz chart b: %v", err)
	}
	migrationsTar, err := BuildTarGz(map[string][]byte{
		"a/1_to_2.json": []byte(`{"ops":[]}`),
	})
	if err != nil {
		t.Fatalf("BuildTarGz migrations: %v", err)
	}

	pushedDigest, err := Push(ctx, tagRef, ArtifactInput{
		Manifest:     manifest,
		UI:           uiTar,
		BackendChart: backendChart,
		ServiceCharts: map[string][]byte{
			"a": chartA,
			"b": chartB,
		},
		Migrations: migrationsTar,
	}, PushOptions{Insecure: true})
	if err != nil {
		t.Fatalf("Push failed: %v", err)
	}

	cacheDir := t.TempDir()
	puller := &Puller{
		CacheDir: cacheDir,
		Insecure: true,
	}

	// Reject :latest and untagged refs on both Inspect and Fetch.
	for _, badRef := range []string{
		regHost + "/moonrake/plugin-suite:latest",
		regHost + "/moonrake/plugin-suite",
	} {
		if _, err := puller.Inspect(ctx, badRef, nil); !errors.Is(err, ErrInvalidReference) {
			t.Fatalf("Inspect(%q) error = %v, want ErrInvalidReference", badRef, err)
		}
		if _, err := puller.Fetch(ctx, badRef, nil); !errors.Is(err, ErrInvalidReference) {
			t.Fatalf("Fetch(%q) error = %v, want ErrInvalidReference", badRef, err)
		}
	}

	// Inspect must fetch ONLY the manifest blob (1 blob GET) and leave cacheDir empty.
	blobGets.Store(0)
	inspected, err := puller.Inspect(ctx, tagRef, nil)
	if err != nil {
		t.Fatalf("Inspect failed: %v", err)
	}
	if inspected.Digest != pushedDigest {
		t.Fatalf("Inspect digest = %q, want %q", inspected.Digest, pushedDigest)
	}
	if inspected.Manifest.Name != manifest.Name || inspected.Manifest.Version != manifest.Version {
		t.Fatalf("Inspect manifest = %+v, want name=%q version=%q", inspected.Manifest, manifest.Name, manifest.Version)
	}
	if got := blobGets.Load(); got != 1 {
		t.Fatalf("Inspect performed %d blob GETs, want 1 (manifest config only)", got)
	}
	if entries, err := os.ReadDir(cacheDir); err != nil || len(entries) != 0 {
		t.Fatalf("Inspect should not populate cacheDir; entries=%v err=%v", entries, err)
	}
	if len(inspected.Summaries.ServiceTypes) != 2 {
		t.Fatalf("Inspect Summaries.ServiceTypes len = %d, want 2", len(inspected.Summaries.ServiceTypes))
	}
	if len(inspected.Summaries.Panels) != 1 || inspected.Summaries.Panels[0].ID != "overview" {
		t.Fatalf("Inspect Summaries.Panels = %+v, want overview panel", inspected.Summaries.Panels)
	}
	if len(inspected.Summaries.Actions) != 1 || inspected.Summaries.Actions[0].Role != v1alpha1.PluginActionRoleEditor {
		t.Fatalf("Inspect Summaries.Actions = %+v, want editor action", inspected.Summaries.Actions)
	}
	if len(inspected.Summaries.DeclaredPermissions) != 1 {
		t.Fatalf("Inspect Summaries.DeclaredPermissions len = %d, want 1", len(inspected.Summaries.DeclaredPermissions))
	}

	// First Fetch pulls all layers and populates digest-keyed cache.
	art, err := puller.Fetch(ctx, tagRef, nil)
	if err != nil {
		t.Fatalf("Fetch failed: %v", err)
	}
	if art.Digest != pushedDigest {
		t.Fatalf("Fetch digest = %q, want %q", art.Digest, pushedDigest)
	}

	hexPart := strings.TrimPrefix(pushedDigest, "sha256:")
	wantDir := filepath.Join(cacheDir, hexPart)
	if art.Dir != wantDir {
		t.Fatalf("art.Dir = %q, want %q", art.Dir, wantDir)
	}

	// Verify manifest.json, backend-chart.tgz, charts/a.tgz, charts/b.tgz, ui/, migrations/.
	if _, err := os.Stat(filepath.Join(art.Dir, "manifest.json")); err != nil {
		t.Fatalf("manifest.json missing: %v", err)
	}
	if p := art.BackendChartPath(); p == "" {
		t.Fatal("BackendChartPath() is empty, want backend-chart.tgz")
	} else {
		got, err := os.ReadFile(p)
		if err != nil || !bytes.Equal(got, backendChart) {
			t.Fatalf("backend-chart.tgz content mismatch (err=%v)", err)
		}
	}

	for id, wantBytes := range map[string][]byte{"a": chartA, "b": chartB} {
		p := art.ServiceChartPath(id)
		if p == "" {
			t.Fatalf("ServiceChartPath(%q) is empty", id)
		}
		got, err := os.ReadFile(p)
		if err != nil || !bytes.Equal(got, wantBytes) {
			t.Fatalf("charts/%s.tgz content mismatch (err=%v)", id, err)
		}
	}
	if p := art.ServiceChartPath("nonexistent"); p != "" {
		t.Fatalf("ServiceChartPath(nonexistent) = %q, want empty", p)
	}
	if p := art.ServiceChartPath("../evil"); p != "" {
		t.Fatalf("ServiceChartPath(../evil) = %q, want empty", p)
	}

	if uiDir := art.UIDir(); uiDir == "" {
		t.Fatal("UIDir() is empty")
	} else {
		got, err := os.ReadFile(filepath.Join(uiDir, "assets", "style.css"))
		if err != nil || string(got) != "body { color: #fff; }\n" {
			t.Fatalf("UI file mismatch: got %q err=%v", got, err)
		}
	}

	if migDir := art.MigrationsDir(); migDir == "" {
		t.Fatal("MigrationsDir() is empty")
	} else {
		got, err := os.ReadFile(filepath.Join(migDir, "a", "1_to_2.json"))
		if err != nil || string(got) != `{"ops":[]}` {
			t.Fatalf("migrations file mismatch: got %q err=%v", got, err)
		}
	}

	// Second Fetch with tag ref must resolve digest and hit cache with 0 blob GETs.
	blobGets.Store(0)
	art2, err := puller.Fetch(ctx, tagRef, nil)
	if err != nil {
		t.Fatalf("second Fetch (tag) failed: %v", err)
	}
	if art2.Digest != pushedDigest {
		t.Fatalf("second Fetch digest = %q, want %q", art2.Digest, pushedDigest)
	}
	if got := blobGets.Load(); got != 0 {
		t.Fatalf("second Fetch (tag) performed %d blob GETs, want 0", got)
	}

	// Shut down the registry completely; Fetch by digest must still succeed from local cache.
	srv.Close()

	digestRef := regHost + "/moonrake/plugin-suite@" + pushedDigest
	cachedArt, err := puller.Fetch(ctx, digestRef, nil)
	if err != nil {
		t.Fatalf("offline Fetch by digest failed after registry shutdown: %v", err)
	}
	if cachedArt.Digest != pushedDigest {
		t.Fatalf("offline Fetch digest = %q, want %q", cachedArt.Digest, pushedDigest)
	}
	if cachedArt.ServiceChartPath("a") == "" || cachedArt.ServiceChartPath("b") == "" {
		t.Fatal("offline Fetch missing cached service charts")
	}
}

func TestPullerIncompatibleAPIVersion(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	srv := httptest.NewServer(newTestRegistry())
	t.Cleanup(srv.Close)

	regHost := serverHost(t, srv.URL)
	ref := regHost + "/moonrake/plugin-future:2.0.0"

	if _, err := Push(ctx, ref, ArtifactInput{
		Manifest: sampleManifest("2.0"),
	}, PushOptions{Insecure: true}); err != nil {
		t.Fatalf("Push failed: %v", err)
	}

	cacheDir := t.TempDir()
	puller := &Puller{
		CacheDir:            cacheDir,
		SupportedAPIVersion: "1.0",
		Insecure:            true,
	}

	if _, err := puller.Inspect(ctx, ref, nil); !errors.Is(err, ErrIncompatibleAPI) {
		t.Fatalf("Inspect error = %v, want ErrIncompatibleAPI", err)
	}
	if _, err := puller.Fetch(ctx, ref, nil); !errors.Is(err, ErrIncompatibleAPI) {
		t.Fatalf("Fetch error = %v, want ErrIncompatibleAPI", err)
	}

	// Incompatible artifact must not leave anything in cacheDir.
	if entries, err := os.ReadDir(cacheDir); err != nil || len(entries) != 0 {
		t.Fatalf("cacheDir should remain empty after incompatible Fetch; entries=%v err=%v", entries, err)
	}
}

func TestPullerRejectsPathTraversal(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	srv := httptest.NewServer(newTestRegistry())
	t.Cleanup(srv.Close)

	regHost := serverHost(t, srv.URL)

	tests := []struct {
		name     string
		entry    tar.Header
		body     []byte
		asChart  bool
		chartKey string
	}{
		{
			name:  "parent traversal in UI layer",
			entry: tar.Header{Name: "../evil.txt", Mode: 0o644, Typeflag: tar.TypeReg},
			body:  []byte("pwned"),
		},
		{
			name:  "nested parent traversal in UI layer",
			entry: tar.Header{Name: "a/../../evil.txt", Mode: 0o644, Typeflag: tar.TypeReg},
			body:  []byte("pwned"),
		},
		{
			name:  "absolute path in UI layer",
			entry: tar.Header{Name: "/etc/passwd", Mode: 0o644, Typeflag: tar.TypeReg},
			body:  []byte("pwned"),
		},
		{
			name:  "windows backslash traversal in UI layer",
			entry: tar.Header{Name: `..\evil.txt`, Mode: 0o644, Typeflag: tar.TypeReg},
			body:  []byte("pwned"),
		},
		{
			name:  "symlink in UI layer",
			entry: tar.Header{Name: "link", Linkname: "/etc/passwd", Typeflag: tar.TypeSymlink},
		},
		{
			name:     "parent traversal in chart tarball",
			entry:    tar.Header{Name: "../evil-chart.yaml", Mode: 0o644, Typeflag: tar.TypeReg},
			body:     []byte("pwned"),
			asChart:  true,
			chartKey: "a",
		},
		{
			name:     "traversal in service-type annotation",
			entry:    tar.Header{Name: "Chart.yaml", Mode: 0o644, Typeflag: tar.TypeReg},
			body:     []byte("ok"),
			asChart:  true,
			chartKey: "../evil",
		},
	}

	for i, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()

			archive := mustBuildRawTarGz(t, tc.entry, tc.body)
			input := ArtifactInput{Manifest: sampleManifest("1.0")}
			if tc.asChart {
				input.ServiceCharts = map[string][]byte{tc.chartKey: archive}
			} else {
				input.UI = archive
			}

			ref := regHost + "/moonrake/evil-plugin:1.0." + string(rune('0'+i))
			if _, err := Push(ctx, ref, input, PushOptions{Insecure: true}); err != nil {
				t.Fatalf("Push failed: %v", err)
			}

			cacheDir := t.TempDir()
			puller := &Puller{CacheDir: cacheDir, Insecure: true}

			_, err := puller.Fetch(ctx, ref, nil)
			if !errors.Is(err, ErrPathTraversal) {
				t.Fatalf("Fetch error = %v, want ErrPathTraversal", err)
			}

			// Atomic rollback: neither temp dir nor final dir should remain in cacheDir.
			if entries, err := os.ReadDir(cacheDir); err != nil || len(entries) != 0 {
				t.Fatalf("cacheDir not clean after rejected Fetch; entries=%v err=%v", entries, err)
			}
		})
	}
}

func TestPullerRejectsOversizedLayer(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	srv := httptest.NewServer(newTestRegistry())
	t.Cleanup(srv.Close)

	regHost := serverHost(t, srv.URL)
	ref := regHost + "/moonrake/big-plugin:1.0.0"

	// Highly compressible payload to test decompressed extraction bound too.
	bigUI, err := BuildTarGz(map[string][]byte{
		"bundle.js": bytes.Repeat([]byte("a"), 8192),
	})
	if err != nil {
		t.Fatalf("BuildTarGz: %v", err)
	}

	if _, err := Push(ctx, ref, ArtifactInput{
		Manifest: sampleManifest("1.0"),
		UI:       bigUI,
	}, PushOptions{Insecure: true}); err != nil {
		t.Fatalf("Push failed: %v", err)
	}

	cacheDir := t.TempDir()
	puller := &Puller{
		CacheDir:        cacheDir,
		Insecure:        true,
		MaxExtractBytes: 1024,
	}

	if _, err := puller.Fetch(ctx, ref, nil); !errors.Is(err, ErrLayerTooLarge) {
		t.Fatalf("Fetch error = %v, want ErrLayerTooLarge", err)
	}
	if entries, err := os.ReadDir(cacheDir); err != nil || len(entries) != 0 {
		t.Fatalf("cacheDir not clean after oversized Fetch; entries=%v err=%v", entries, err)
	}
}

func TestPullerSupportsLayerStoredManifest(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	srv := httptest.NewServer(newTestRegistry())
	t.Cleanup(srv.Close)

	regHost := serverHost(t, srv.URL)
	refStr := regHost + "/moonrake/layer-manifest:1.0.0"
	parsedRef, err := name.ParseReference(refStr, name.Insecure)
	if err != nil {
		t.Fatalf("ParseReference: %v", err)
	}

	manifestBytes, err := json.Marshal(sampleManifest("1.0"))
	if err != nil {
		t.Fatalf("Marshal: %v", err)
	}
	uiTar, err := BuildTarGz(map[string][]byte{"main.js": []byte("console.log('hi');")})
	if err != nil {
		t.Fatalf("BuildTarGz: %v", err)
	}

	// Build an OCI image where manifest.json is stored as a layer rather than config.
	img := mutate.MediaType(empty.Image, types.OCIManifestSchema1)
	img, err = mutate.Append(img,
		mutate.Addendum{
			Layer:     static.NewLayer(manifestBytes, MediaTypeManifest),
			MediaType: MediaTypeManifest,
		},
		mutate.Addendum{
			Layer:     static.NewLayer(uiTar, MediaTypeUI),
			MediaType: MediaTypeUI,
		},
	)
	if err != nil {
		t.Fatalf("mutate.Append: %v", err)
	}

	if err := remote.Write(parsedRef, img, remote.WithContext(ctx)); err != nil {
		t.Fatalf("remote.Write: %v", err)
	}

	puller := &Puller{CacheDir: t.TempDir(), Insecure: true}
	inspected, err := puller.Inspect(ctx, refStr, nil)
	if err != nil {
		t.Fatalf("Inspect failed: %v", err)
	}
	if inspected.Manifest.Name != "suite" {
		t.Fatalf("Inspect manifest name = %q, want suite", inspected.Manifest.Name)
	}

	art, err := puller.Fetch(ctx, refStr, nil)
	if err != nil {
		t.Fatalf("Fetch failed: %v", err)
	}
	if art.UIDir() == "" {
		t.Fatal("expected UIDir to be populated")
	}
}

func TestPullerDockerConfigAuth(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	regHandler := newTestRegistry()

	const (
		wantUser = "moonrake"
		wantPass = "s3cr3t-token"
	)

	authHandler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		user, pass, ok := r.BasicAuth()
		if !ok || user != wantUser || pass != wantPass {
			w.Header().Set("WWW-Authenticate", `Basic realm="moonrake"`)
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		regHandler.ServeHTTP(w, r)
	})

	srv := httptest.NewServer(authHandler)
	defer srv.Close()

	regHost := serverHost(t, srv.URL)
	ref := regHost + "/moonrake/private-plugin:1.0.0"

	dockerCfg, err := json.Marshal(map[string]any{
		"auths": map[string]any{
			regHost: map[string]any{
				"auth": base64.StdEncoding.EncodeToString([]byte(wantUser + ":" + wantPass)),
			},
		},
	})
	if err != nil {
		t.Fatalf("marshal dockerconfigjson: %v", err)
	}

	if _, err := Push(ctx, ref, ArtifactInput{
		Manifest: sampleManifest("1.0"),
	}, PushOptions{
		Insecure:   true,
		PullSecret: dockerCfg,
	}); err != nil {
		t.Fatalf("authenticated Push failed: %v", err)
	}

	puller := &Puller{CacheDir: t.TempDir(), Insecure: true}

	// Without credentials, Inspect should fail.
	if _, err := puller.Inspect(ctx, ref, nil); err == nil {
		t.Fatal("unauthenticated Inspect succeeded, want error")
	}

	// With dockerconfigjson credentials, Inspect and Fetch succeed.
	inspected, err := puller.Inspect(ctx, ref, dockerCfg)
	if err != nil {
		t.Fatalf("authenticated Inspect failed: %v", err)
	}
	if inspected.Manifest.Name != "suite" {
		t.Fatalf("unexpected manifest name %q", inspected.Manifest.Name)
	}

	if _, err := puller.Fetch(ctx, ref, dockerCfg); err != nil {
		t.Fatalf("authenticated Fetch failed: %v", err)
	}
}

func TestPullerConcurrentFetch(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	srv := httptest.NewServer(newTestRegistry())
	t.Cleanup(srv.Close)

	regHost := serverHost(t, srv.URL)
	ref := regHost + "/moonrake/concurrent-plugin:1.0.0"

	uiTar, err := BuildTarGz(map[string][]byte{"index.js": []byte("export default 1;")})
	if err != nil {
		t.Fatalf("BuildTarGz: %v", err)
	}
	digest, err := Push(ctx, ref, ArtifactInput{
		Manifest: sampleManifest("1.0"),
		UI:       uiTar,
	}, PushOptions{Insecure: true})
	if err != nil {
		t.Fatalf("Push: %v", err)
	}

	puller := &Puller{CacheDir: t.TempDir(), Insecure: true}

	const workers = 6
	var wg sync.WaitGroup
	errs := make(chan error, workers)
	for range workers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			art, fetchErr := puller.Fetch(ctx, ref, nil)
			if fetchErr != nil {
				errs <- fetchErr
				return
			}
			if art.Digest != digest || art.UIDir() == "" {
				errs <- errors.New("unexpected artifact content from concurrent fetch")
			}
		}()
	}
	wg.Wait()
	close(errs)

	for err := range errs {
		t.Fatalf("concurrent Fetch failed: %v", err)
	}
}

func sampleManifest(apiVersion string) *Manifest {
	return &Manifest{
		Name:             "suite",
		DisplayName:      "Suite Plugin",
		Description:      "Multi-service-type test plugin",
		Icon:             "box",
		Version:          "1.2.0",
		Homepage:         "https://moonrake.io",
		Repository:       "https://github.com/moonrakeproject/plugin-suite",
		PluginAPIVersion: apiVersion,
		ServiceTypes: []ServiceTypeManifest{
			{
				ID:             "a",
				DisplayName:    "Service A",
				Icon:           "database",
				Description:    "Primary service",
				SchemaVersion:  1,
				SettingsSchema: json.RawMessage(`{"type":"object","properties":{"replicas":{"type":"integer"}}}`),
				Outputs: []OutputManifest{
					{Name: "url", Description: "Service URL"},
					{Name: "password", Description: "Admin password", Sensitive: true},
				},
				Chart: "charts/a.tgz",
			},
			{
				ID:            "b",
				DisplayName:   "Service B",
				SchemaVersion: 2,
				Chart:         "charts/b.tgz",
			},
		},
		Panels: []PanelManifest{
			{
				ID:             "overview",
				Title:          "Overview",
				Icon:           "activity",
				ServiceTypes:   []string{"a", "b"},
				Entrypoint:     "./index.js",
				RequiredAction: "inspect",
			},
		},
		Actions: []ActionManifest{
			{
				ID:           "restart",
				DisplayName:  "Restart",
				Description:  "Restart workload",
				ServiceTypes: []string{"a"},
				Role:         v1alpha1.PluginActionRoleEditor,
				Mutating:     true,
			},
		},
		Permissions: []v1alpha1.PluginPolicyRule{
			{
				APIGroups: []string{"apps"},
				Resources: []string{"deployments"},
				Verbs:     []string{"get", "list"},
			},
		},
		Backend: &BackendManifest{
			Port:       8080,
			HealthPath: "/healthz",
		},
	}
}

func newTestRegistry() http.Handler {
	return registry.New(registry.Logger(log.New(io.Discard, "", 0)))
}

func serverHost(t *testing.T, rawURL string) string {
	t.Helper()
	u, err := url.Parse(rawURL)
	if err != nil {
		t.Fatalf("parse server URL %q: %v", rawURL, err)
	}
	return u.Host
}

func mustBuildRawTarGz(t *testing.T, hdr tar.Header, body []byte) []byte {
	t.Helper()
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)

	hdr.Size = int64(len(body))
	if err := tw.WriteHeader(&hdr); err != nil {
		t.Fatalf("WriteHeader: %v", err)
	}
	if len(body) > 0 {
		if _, err := tw.Write(body); err != nil {
			t.Fatalf("Write: %v", err)
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatalf("tar Close: %v", err)
	}
	if err := gz.Close(); err != nil {
		t.Fatalf("gzip Close: %v", err)
	}
	return buf.Bytes()
}
