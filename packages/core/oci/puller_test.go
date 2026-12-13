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
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/go-containerregistry/pkg/name"
	"github.com/google/go-containerregistry/pkg/registry"
	"github.com/google/go-containerregistry/pkg/v1/empty"
	"github.com/google/go-containerregistry/pkg/v1/mutate"
	"github.com/google/go-containerregistry/pkg/v1/remote"
	"github.com/google/go-containerregistry/pkg/v1/static"
	"github.com/google/go-containerregistry/pkg/v1/types"

	"github.com/moonrakeproject/moonrake/packages/core/spec"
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
		"entry.js":         []byte("export const panels = {};\n"),
		"assets/style.css": []byte("body { color: #fff; }\n"),
	})
	if err != nil {
		t.Fatalf("BuildTarGz ui: %v", err)
	}
	migrationsTar, err := BuildTarGz(map[string][]byte{
		"meta/_journal.json": []byte(`{"version":"1","entries":[{"componentType":"b","schemaVersion":1,"tag":"0001_initial"}]}`),
		"b/0002_update.jq":   []byte(".\n"),
	})
	if err != nil {
		t.Fatalf("BuildTarGz migrations: %v", err)
	}
	pushedDigest, err := Push(ctx, tagRef, ArtifactInput{
		Manifest:   manifest,
		UI:         uiTar,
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
	if !inspected.Compatible || inspected.IncompatibleReason != "" {
		t.Fatalf("Inspect compatibility = (%v, %q), want compatible", inspected.Compatible, inspected.IncompatibleReason)
	}
	if inspected.Manifest.Name != manifest.Name || inspected.Manifest.Version != manifest.Version || inspected.Manifest.UIEntry != "entry.js" {
		t.Fatalf("Inspect manifest = %+v, want name=%q version=%q uiEntry=entry.js", inspected.Manifest, manifest.Name, manifest.Version)
	}
	if got := blobGets.Load(); got != 1 {
		t.Fatalf("Inspect performed %d blob GETs, want 1 (manifest config only)", got)
	}
	if entries, err := os.ReadDir(cacheDir); err != nil || len(entries) != 0 {
		t.Fatalf("Inspect should not populate cacheDir; entries=%v err=%v", entries, err)
	}
	if len(inspected.Summaries.ComponentTypes) != 2 {
		t.Fatalf("Inspect Summaries.ComponentTypes len = %d, want 2", len(inspected.Summaries.ComponentTypes))
	}
	if len(inspected.Summaries.Panels) != 1 || inspected.Summaries.Panels[0].ID != "overview" {
		t.Fatalf("Inspect Summaries.Panels = %+v, want overview panel", inspected.Summaries.Panels)
	}
	if len(inspected.Summaries.Actions) != 1 || inspected.Summaries.Actions[0].Role != spec.PluginActionRoleEditor {
		t.Fatalf("Inspect Summaries.Actions = %+v, want editor action", inspected.Summaries.Actions)
	}
	if len(inspected.Summaries.DeclaredCapabilities) != 1 || inspected.Summaries.DeclaredCapabilities[0] != spec.PluginCapabilityComponentRead {
		t.Fatalf("Inspect Summaries.DeclaredCapabilities = %+v, want [component:read]", inspected.Summaries.DeclaredCapabilities)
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

	// Verify manifest.json, ui/, migrations/, and ReadUIFile.
	if _, err := os.Stat(filepath.Join(art.Dir, "manifest.json")); err != nil {
		t.Fatalf("manifest.json missing: %v", err)
	}

	if uiDir := art.UIDir(); uiDir == "" {
		t.Fatal("UIDir() is empty")
	} else {
		got, err := os.ReadFile(filepath.Join(uiDir, "assets", "style.css"))
		if err != nil || string(got) != "body { color: #fff; }\n" {
			t.Fatalf("UI file mismatch: got %q err=%v", got, err)
		}
	}

	cssBytes, err := art.ReadUIFile("assets/style.css")
	if err != nil || string(cssBytes) != "body { color: #fff; }\n" {
		t.Fatalf("ReadUIFile(assets/style.css) = %q, %v", string(cssBytes), err)
	}
	for _, bad := range []string{"../manifest.json", "assets/../../manifest.json", "/etc/passwd", `assets\style.css`, "", "."} {
		if _, err := art.ReadUIFile(bad); !errors.Is(err, ErrPathTraversal) {
			t.Errorf("ReadUIFile(%q) err = %v, want ErrPathTraversal", bad, err)
		}
	}
	if _, err := art.ReadUIFile("assets/missing.css"); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("ReadUIFile(missing) err = %v, want os.ErrNotExist", err)
	}

	if migDir := art.MigrationsDir(); migDir == "" {
		t.Fatal("MigrationsDir() is empty")
	} else {
		got, err := os.ReadFile(filepath.Join(migDir, "b", "0002_update.jq"))
		if err != nil || string(got) != ".\n" {
			t.Fatalf("migration script mismatch: got %q err=%v", got, err)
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

	// Shut down the registry completely; Fetch and FetchAssets by digest must still succeed from local cache.
	srv.Close()

	digestRef := regHost + "/moonrake/plugin-suite@" + pushedDigest
	cachedArt, err := puller.Fetch(ctx, digestRef, nil)
	if err != nil {
		t.Fatalf("offline Fetch by digest failed after registry shutdown: %v", err)
	}
	if cachedArt.Digest != pushedDigest {
		t.Fatalf("offline Fetch digest = %q, want %q", cachedArt.Digest, pushedDigest)
	}
	if cachedArt.MigrationsDir() == "" {
		t.Fatal("offline Fetch missing cached migrations directory")
	}

	offlineAssets, err := puller.FetchAssets(ctx, digestRef, nil)
	if err != nil {
		t.Fatalf("offline FetchAssets by digest failed: %v", err)
	}
	if _, err := offlineAssets.ReadUIFile("entry.js"); err != nil {
		t.Fatalf("offline ReadUIFile(entry.js) failed: %v", err)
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

	res, err := puller.Inspect(ctx, ref, nil)
	if err != nil {
		t.Fatalf("Inspect unexpected error: %v", err)
	}
	if res.Compatible || res.IncompatibleReason == "" {
		t.Fatalf("Inspect expected Compatible=false and non-empty reason, got (%v, %q)", res.Compatible, res.IncompatibleReason)
	}

	if _, err := puller.Fetch(ctx, ref, nil); !errors.Is(err, ErrIncompatibleAPI) {
		t.Fatalf("Fetch error = %v, want ErrIncompatibleAPI", err)
	}
	if _, err := puller.FetchAssets(ctx, ref, nil); !errors.Is(err, ErrIncompatibleAPI) {
		t.Fatalf("FetchAssets error = %v, want ErrIncompatibleAPI", err)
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
		name         string
		entry        tar.Header
		body         []byte
		asMigrations bool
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
			name:         "parent traversal in migrations layer",
			entry:        tar.Header{Name: "../evil.jq", Mode: 0o644, Typeflag: tar.TypeReg},
			body:         []byte("."),
			asMigrations: true,
		},
		{
			name:         "symlink in migrations layer",
			entry:        tar.Header{Name: "meta/link.jq", Linkname: "/etc/passwd", Typeflag: tar.TypeSymlink},
			asMigrations: true,
		},
	}

	for i, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()

			archive := mustBuildRawTarGz(t, tc.entry, tc.body)
			input := ArtifactInput{Manifest: sampleManifest("1.0")}
			if tc.asMigrations {
				input.Migrations = archive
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

	// Also verify username/password style dockerconfigjson credentials.
	userPassCfg, err := json.Marshal(map[string]any{
		"auths": map[string]any{
			regHost: map[string]string{
				"username": wantUser,
				"password": wantPass,
			},
		},
	})
	if err != nil {
		t.Fatalf("marshal user/pass dockerconfigjson: %v", err)
	}
	if _, err := puller.Inspect(ctx, ref, userPassCfg); err != nil {
		t.Fatalf("username/password Inspect failed: %v", err)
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

func TestPullerFetchAssetsDoesNotPoisonFetchCache(t *testing.T) {
	t.Parallel()

	for _, tc := range []struct {
		name      string
		useDigest bool
	}{
		{name: "upgrade via digest ref", useDigest: true},
		{name: "upgrade via tag ref", useDigest: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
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
			tagRef := regHost + "/moonrake/plugin-upgrade:1.0.0"

			uiTar, err := BuildTarGz(map[string][]byte{
				"entry.js": []byte("export const ui = true;\n"),
			})
			if err != nil {
				t.Fatalf("BuildTarGz ui: %v", err)
			}
			migrationsTar, err := BuildTarGz(map[string][]byte{
				"meta/_journal.json": []byte(`{"version":"1","entries":[]}`),
				"b/0002_update.jq":   []byte(".\n"),
			})
			if err != nil {
				t.Fatalf("BuildTarGz migrations: %v", err)
			}
			k8sTar, err := BuildTarGz(map[string][]byte{
				"templates/deploy.yaml": []byte("kind: Deployment\n"),
			})
			if err != nil {
				t.Fatalf("BuildTarGz runtime: %v", err)
			}

			pushedDigest, err := Push(ctx, tagRef, ArtifactInput{
				Manifest:   sampleManifest("1.0"),
				UI:         uiTar,
				Migrations: migrationsTar,
				RuntimeBundles: map[string][]byte{
					"kubernetes": k8sTar,
				},
			}, PushOptions{Insecure: true})
			if err != nil {
				t.Fatalf("Push failed: %v", err)
			}

			digestRef := regHost + "/moonrake/plugin-upgrade@" + pushedDigest
			fetchRef := tagRef
			if tc.useDigest {
				fetchRef = digestRef
			}

			cacheDir := t.TempDir()
			puller := &Puller{CacheDir: cacheDir, Insecure: true}

			// 1. FetchAssets first: pulls only manifest + UI (2 blobs), no .complete marker.
			blobGets.Store(0)
			assetsArt, err := puller.FetchAssets(ctx, fetchRef, nil)
			if err != nil {
				t.Fatalf("FetchAssets failed: %v", err)
			}
			if assetsArt.Digest != pushedDigest {
				t.Fatalf("FetchAssets digest = %q, want %q", assetsArt.Digest, pushedDigest)
			}
			if got := blobGets.Load(); got != 2 {
				t.Fatalf("FetchAssets performed %d blob GETs, want 2 (manifest + UI only)", got)
			}
			if got, err := assetsArt.ReadUIFile("entry.js"); err != nil || string(got) != "export const ui = true;\n" {
				t.Fatalf("FetchAssets ReadUIFile = %q, err=%v", string(got), err)
			}
			if assetsArt.MigrationsDir() != "" {
				t.Fatalf("FetchAssets unexpectedly extracted migrations: %s", assetsArt.MigrationsDir())
			}
			if assetsArt.RuntimeDir("kubernetes") != "" {
				t.Fatalf("FetchAssets unexpectedly extracted runtime bundle: %s", assetsArt.RuntimeDir("kubernetes"))
			}
			if _, err := os.Stat(filepath.Join(assetsArt.Dir, fullCacheMarkerFile)); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("expected no %s marker after FetchAssets, err=%v", fullCacheMarkerFile, err)
			}

			// GetCached still reports the assets-only entry as cached.
			if cached, hit, err := puller.GetCached(pushedDigest); err != nil || !hit || cached == nil {
				t.Fatalf("GetCached after FetchAssets = (%v, %v, %v), want hit", cached, hit, err)
			}

			// Subsequent FetchAssets hits the assets-only cache with 0 blob GETs.
			blobGets.Store(0)
			if _, err := puller.FetchAssets(ctx, fetchRef, nil); err != nil {
				t.Fatalf("second FetchAssets failed: %v", err)
			}
			if got := blobGets.Load(); got != 0 {
				t.Fatalf("second FetchAssets performed %d blob GETs, want 0", got)
			}

			// 2. Full Fetch must NOT hit the assets-only cache; it must upgrade the cache dir.
			blobGets.Store(0)
			fullArt, err := puller.Fetch(ctx, fetchRef, nil)
			if err != nil {
				t.Fatalf("Fetch after FetchAssets failed: %v", err)
			}
			if fullArt.Digest != pushedDigest {
				t.Fatalf("Fetch digest = %q, want %q", fullArt.Digest, pushedDigest)
			}
			if got := blobGets.Load(); got != 4 {
				t.Fatalf("Fetch after FetchAssets performed %d blob GETs, want 4 (manifest + UI + migrations + runtime)", got)
			}
			if _, err := os.Stat(filepath.Join(fullArt.Dir, fullCacheMarkerFile)); err != nil {
				t.Fatalf("expected %s marker after Fetch: %v", fullCacheMarkerFile, err)
			}
			if got, err := fullArt.ReadUIFile("entry.js"); err != nil || string(got) != "export const ui = true;\n" {
				t.Fatalf("Fetch ReadUIFile = %q, err=%v", string(got), err)
			}
			if migDir := fullArt.MigrationsDir(); migDir == "" {
				t.Fatal("Fetch after FetchAssets missing MigrationsDir()")
			} else if got, err := os.ReadFile(filepath.Join(migDir, "b", "0002_update.jq")); err != nil || string(got) != ".\n" {
				t.Fatalf("migration file = %q, err=%v", string(got), err)
			}
			if got, err := fullArt.ReadRuntimeFile("kubernetes", "templates/deploy.yaml"); err != nil || string(got) != "kind: Deployment\n" {
				t.Fatalf("ReadRuntimeFile = %q, err=%v", string(got), err)
			}

			// Ensure no staging or backup directories were left behind.
			entries, err := os.ReadDir(cacheDir)
			if err != nil {
				t.Fatalf("ReadDir(cacheDir): %v", err)
			}
			if len(entries) != 1 || entries[0].Name() != strings.TrimPrefix(pushedDigest, "sha256:") {
				t.Fatalf("unexpected cacheDir entries after upgrade: %v", entries)
			}

			// 3. Subsequent Fetch and FetchAssets hit the upgraded full cache with 0 blob GETs.
			blobGets.Store(0)
			if _, err := puller.Fetch(ctx, tagRef, nil); err != nil {
				t.Fatalf("cached Fetch failed: %v", err)
			}
			if _, err := puller.FetchAssets(ctx, tagRef, nil); err != nil {
				t.Fatalf("cached FetchAssets after Fetch failed: %v", err)
			}
			if got := blobGets.Load(); got != 0 {
				t.Fatalf("cached Fetch/FetchAssets performed %d blob GETs, want 0", got)
			}

			// 4. Offline by digest works for both Fetch and FetchAssets after upgrade.
			srv.Close()
			offlineFull, err := puller.Fetch(ctx, digestRef, nil)
			if err != nil {
				t.Fatalf("offline Fetch after upgrade failed: %v", err)
			}
			if offlineFull.MigrationsDir() == "" || offlineFull.RuntimeDir("kubernetes") == "" {
				t.Fatal("offline Fetch missing migrations or runtime dir after upgrade")
			}
			if _, err := puller.FetchAssets(ctx, digestRef, nil); err != nil {
				t.Fatalf("offline FetchAssets after upgrade failed: %v", err)
			}
		})
	}
}

func TestPullerFetchOfflineDoesNotHitAssetsOnlyCache(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	srv := httptest.NewServer(newTestRegistry())
	defer srv.Close()

	regHost := serverHost(t, srv.URL)
	tagRef := regHost + "/moonrake/plugin-offline:1.0.0"

	uiTar, err := BuildTarGz(map[string][]byte{"entry.js": []byte("export default 1;")})
	if err != nil {
		t.Fatalf("BuildTarGz ui: %v", err)
	}
	migrationsTar, err := BuildTarGz(map[string][]byte{"b/0002.jq": []byte(".\n")})
	if err != nil {
		t.Fatalf("BuildTarGz migrations: %v", err)
	}

	pushedDigest, err := Push(ctx, tagRef, ArtifactInput{
		Manifest:   sampleManifest("1.0"),
		UI:         uiTar,
		Migrations: migrationsTar,
	}, PushOptions{Insecure: true})
	if err != nil {
		t.Fatalf("Push failed: %v", err)
	}

	digestRef := regHost + "/moonrake/plugin-offline@" + pushedDigest
	puller := &Puller{CacheDir: t.TempDir(), Insecure: true}

	if _, err := puller.FetchAssets(ctx, digestRef, nil); err != nil {
		t.Fatalf("FetchAssets failed: %v", err)
	}

	// Shut down registry: FetchAssets must still work offline, while Fetch must fail
	// instead of returning the partial assets-only cache entry.
	srv.Close()

	if _, err := puller.FetchAssets(ctx, digestRef, nil); err != nil {
		t.Fatalf("offline FetchAssets failed: %v", err)
	}
	if _, err := puller.Fetch(ctx, digestRef, nil); err == nil {
		t.Fatal("offline Fetch unexpectedly succeeded on assets-only cache")
	}
}

func TestPullerFetchFollowedByFetchAssets(t *testing.T) {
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
	t.Cleanup(srv.Close)

	regHost := serverHost(t, srv.URL)
	tagRef := regHost + "/moonrake/plugin-full-first:1.0.0"

	uiTar, err := BuildTarGz(map[string][]byte{"entry.js": []byte("export default 1;")})
	if err != nil {
		t.Fatalf("BuildTarGz ui: %v", err)
	}
	migrationsTar, err := BuildTarGz(map[string][]byte{"b/0002.jq": []byte(".\n")})
	if err != nil {
		t.Fatalf("BuildTarGz migrations: %v", err)
	}
	k8sTar, err := BuildTarGz(map[string][]byte{"templates/deploy.yaml": []byte("kind: Deployment\n")})
	if err != nil {
		t.Fatalf("BuildTarGz runtime: %v", err)
	}

	pushedDigest, err := Push(ctx, tagRef, ArtifactInput{
		Manifest:       sampleManifest("1.0"),
		UI:             uiTar,
		Migrations:     migrationsTar,
		RuntimeBundles: map[string][]byte{"kubernetes": k8sTar},
	}, PushOptions{Insecure: true})
	if err != nil {
		t.Fatalf("Push failed: %v", err)
	}

	puller := &Puller{CacheDir: t.TempDir(), Insecure: true}

	fullArt, err := puller.Fetch(ctx, tagRef, nil)
	if err != nil {
		t.Fatalf("Fetch failed: %v", err)
	}
	if fullArt.MigrationsDir() == "" || fullArt.RuntimeDir("kubernetes") == "" {
		t.Fatal("Fetch missing migrations or runtime dir")
	}

	blobGets.Store(0)
	assetsArt, err := puller.FetchAssets(ctx, tagRef, nil)
	if err != nil {
		t.Fatalf("FetchAssets after Fetch failed: %v", err)
	}
	if got := blobGets.Load(); got != 0 {
		t.Fatalf("FetchAssets after Fetch performed %d blob GETs, want 0", got)
	}
	if assetsArt.Digest != pushedDigest {
		t.Fatalf("FetchAssets digest = %q, want %q", assetsArt.Digest, pushedDigest)
	}
	if _, err := os.Stat(filepath.Join(assetsArt.Dir, fullCacheMarkerFile)); err != nil {
		t.Fatalf("expected %s marker to remain after FetchAssets: %v", fullCacheMarkerFile, err)
	}
	if assetsArt.MigrationsDir() == "" || assetsArt.RuntimeDir("kubernetes") == "" {
		t.Fatal("full cache contents lost after FetchAssets")
	}
}

func TestPullerConcurrentFetchAndFetchAssets(t *testing.T) {
	t.Parallel()

	for _, tc := range []struct {
		name           string
		sharedInstance bool
	}{
		{name: "shared puller instance", sharedInstance: true},
		{name: "distinct puller instances sharing cacheDir", sharedInstance: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()

			ctx := context.Background()
			srv := httptest.NewServer(newTestRegistry())
			t.Cleanup(srv.Close)

			regHost := serverHost(t, srv.URL)
			ref := regHost + "/moonrake/concurrent-mixed:1.0.0"

			uiTar, err := BuildTarGz(map[string][]byte{"entry.js": []byte("export default 1;")})
			if err != nil {
				t.Fatalf("BuildTarGz ui: %v", err)
			}
			migrationsTar, err := BuildTarGz(map[string][]byte{"b/0002.jq": []byte(".\n")})
			if err != nil {
				t.Fatalf("BuildTarGz migrations: %v", err)
			}
			k8sTar, err := BuildTarGz(map[string][]byte{"templates/deploy.yaml": []byte("kind: Deployment\n")})
			if err != nil {
				t.Fatalf("BuildTarGz runtime: %v", err)
			}

			digest, err := Push(ctx, ref, ArtifactInput{
				Manifest:       sampleManifest("1.0"),
				UI:             uiTar,
				Migrations:     migrationsTar,
				RuntimeBundles: map[string][]byte{"kubernetes": k8sTar},
			}, PushOptions{Insecure: true})
			if err != nil {
				t.Fatalf("Push: %v", err)
			}

			cacheDir := t.TempDir()
			sharedPuller := &Puller{CacheDir: cacheDir, Insecure: true}
			getPuller := func() *Puller {
				if tc.sharedInstance {
					return sharedPuller
				}
				return &Puller{CacheDir: cacheDir, Insecure: true}
			}

			const workers = 8
			start := make(chan struct{})
			var wg sync.WaitGroup
			errs := make(chan error, workers)

			for i := range workers {
				wg.Add(1)
				go func(idx int) {
					defer wg.Done()
					p := getPuller()
					<-start
					if idx%2 == 0 {
						art, fetchErr := p.Fetch(ctx, ref, nil)
						if fetchErr != nil {
							errs <- fetchErr
							return
						}
						if art.Digest != digest || art.UIDir() == "" || art.MigrationsDir() == "" || art.RuntimeDir("kubernetes") == "" {
							errs <- errors.New("concurrent Fetch returned incomplete artifact")
						}
					} else {
						art, fetchErr := p.FetchAssets(ctx, ref, nil)
						if fetchErr != nil {
							errs <- fetchErr
							return
						}
						if art.Digest != digest || art.UIDir() == "" {
							errs <- errors.New("concurrent FetchAssets returned incomplete artifact")
						}
					}
				}(i)
			}

			close(start)
			wg.Wait()
			close(errs)

			for err := range errs {
				t.Fatalf("concurrent Fetch/FetchAssets failed: %v", err)
			}

			// Final cache state must be complete with no leaked temp/backup dirs.
			hexPart := strings.TrimPrefix(digest, "sha256:")
			finalDir := filepath.Join(cacheDir, hexPart)
			if _, err := os.Stat(filepath.Join(finalDir, fullCacheMarkerFile)); err != nil {
				t.Fatalf("final cache dir missing %s marker: %v", fullCacheMarkerFile, err)
			}
			entries, err := os.ReadDir(cacheDir)
			if err != nil {
				t.Fatalf("ReadDir(cacheDir): %v", err)
			}
			if len(entries) != 1 || entries[0].Name() != hexPart {
				t.Fatalf("unexpected cacheDir entries after concurrent mixed fetches: %v", entries)
			}
		})
	}
}

func TestPullerUpgradeCacheDirRestoresBackupOnFailure(t *testing.T) {
	t.Parallel()

	cacheDir := t.TempDir()
	hexDigest := "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	finalDir := filepath.Join(cacheDir, hexDigest)
	if err := os.MkdirAll(filepath.Join(finalDir, uiDirName), 0o750); err != nil {
		t.Fatalf("MkdirAll: %v", err)
	}
	if err := os.WriteFile(filepath.Join(finalDir, manifestFileName), []byte(`{"name":"suite"}`), 0o640); err != nil {
		t.Fatalf("WriteFile manifest: %v", err)
	}
	if err := os.WriteFile(filepath.Join(finalDir, uiDirName, "entry.js"), []byte("keep-me"), 0o640); err != nil {
		t.Fatalf("WriteFile ui: %v", err)
	}

	puller := &Puller{CacheDir: cacheDir}
	missingTmpDir := filepath.Join(cacheDir, ".tmp-does-not-exist")

	if err := puller.upgradeCacheDir(missingTmpDir, finalDir, hexDigest); err == nil {
		t.Fatal("upgradeCacheDir succeeded with missing tmpDir, want error")
	}

	// Original assets-only cache entry must be restored intact.
	if got, err := os.ReadFile(filepath.Join(finalDir, uiDirName, "entry.js")); err != nil || string(got) != "keep-me" {
		t.Fatalf("restored UI file = %q, err=%v, want keep-me", string(got), err)
	}
	entries, err := os.ReadDir(cacheDir)
	if err != nil {
		t.Fatalf("ReadDir(cacheDir): %v", err)
	}
	if len(entries) != 1 || entries[0].Name() != hexDigest {
		t.Fatalf("unexpected cacheDir entries after failed upgrade: %v", entries)
	}
}

func TestManifestValidateUIEntry(t *testing.T) {
	t.Parallel()

	base := func(uiEntry string, withPanel bool) *Manifest {
		m := &Manifest{
			Name:             "demo",
			Version:          "1.0.0",
			PluginAPIVersion: "1.0",
			UIEntry:          uiEntry,
		}
		if withPanel {
			m.Panels = []PanelManifest{{ID: "overview", Title: "Overview"}}
		}
		return m
	}

	tests := []struct {
		name          string
		manifest      *Manifest
		wantErr       bool
		wantTraversal bool
	}{
		{name: "no ui and no panels", manifest: base("", false)},
		{name: "simple entry file", manifest: base("entry.js", true)},
		{name: "dot-slash entry file", manifest: base("./entry.js", true)},
		{name: "nested entry file", manifest: base("dist/entry.js", true)},
		{name: "panels without uiEntry rejected", manifest: base("", true), wantErr: true},
		{name: "parent traversal rejected", manifest: base("../entry.js", true), wantErr: true, wantTraversal: true},
		{name: "nested traversal rejected", manifest: base("a/../../entry.js", true), wantErr: true, wantTraversal: true},
		{name: "absolute path rejected", manifest: base("/entry.js", true), wantErr: true, wantTraversal: true},
		{name: "backslash path rejected", manifest: base(`dist\entry.js`, true), wantErr: true, wantTraversal: true},
		{name: "dot directory rejected", manifest: base(".", true), wantErr: true, wantTraversal: true},
		{name: "whitespace only rejected", manifest: base("   ", false), wantErr: true, wantTraversal: true},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			err := tc.manifest.Validate()
			if tc.wantErr {
				if err == nil {
					t.Fatalf("Validate() succeeded, expected error")
				}
				if tc.wantTraversal && !errors.Is(err, ErrPathTraversal) {
					t.Fatalf("Validate() error = %v, want ErrPathTraversal", err)
				}
				return
			}
			if err != nil {
				t.Fatalf("Validate() unexpected error: %v", err)
			}
		})
	}
}

func TestParseManifestBackendDefaultsAndValidation(t *testing.T) {
	t.Parallel()

	const validDigest = "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

	tests := []struct {
		name           string
		raw            string
		wantErr        bool
		wantInvalidRef bool
		wantPort       int32
		wantHealthPath string
	}{
		{
			name:           "defaults port and healthPath when omitted",
			raw:            `{"name":"demo","version":"1.0.0","pluginApiVersion":"1.0","backend":{"image":"ghcr.io/moonrakeproject/plugin-demo:1.0.0"}}`,
			wantPort:       DefaultBackendPort,
			wantHealthPath: DefaultBackendHealthPath,
		},
		{
			name:           "explicit port healthPath and digest image",
			raw:            `{"name":"demo","version":"1.0.0","pluginApiVersion":"1.0","backend":{"image":"127.0.0.1:5000/moonrake/demo@` + validDigest + `","port":9090,"healthPath":"/readyz"}}`,
			wantPort:       9090,
			wantHealthPath: "/readyz",
		},
		{
			name:    "nil backend is valid",
			raw:     `{"name":"demo","version":"1.0.0","pluginApiVersion":"1.0"}`,
			wantErr: false,
		},
		{
			name:    "empty backend image rejected",
			raw:     `{"name":"demo","version":"1.0.0","pluginApiVersion":"1.0","backend":{"port":8080}}`,
			wantErr: true,
		},
		{
			name:           "latest backend image rejected",
			raw:            `{"name":"demo","version":"1.0.0","pluginApiVersion":"1.0","backend":{"image":"ghcr.io/moonrakeproject/plugin-demo:latest"}}`,
			wantErr:        true,
			wantInvalidRef: true,
		},
		{
			name:           "untagged backend image rejected",
			raw:            `{"name":"demo","version":"1.0.0","pluginApiVersion":"1.0","backend":{"image":"ghcr.io/moonrakeproject/plugin-demo"}}`,
			wantErr:        true,
			wantInvalidRef: true,
		},
		{
			name:    "out-of-range port rejected",
			raw:     `{"name":"demo","version":"1.0.0","pluginApiVersion":"1.0","backend":{"image":"ghcr.io/moonrakeproject/plugin-demo:1.0.0","port":70000}}`,
			wantErr: true,
		},
		{
			name:    "negative port rejected",
			raw:     `{"name":"demo","version":"1.0.0","pluginApiVersion":"1.0","backend":{"image":"ghcr.io/moonrakeproject/plugin-demo:1.0.0","port":-1}}`,
			wantErr: true,
		},
		{
			name:    "relative healthPath rejected",
			raw:     `{"name":"demo","version":"1.0.0","pluginApiVersion":"1.0","backend":{"image":"ghcr.io/moonrakeproject/plugin-demo:1.0.0","healthPath":"healthz"}}`,
			wantErr: true,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			m, err := ParseManifest([]byte(tc.raw))
			if tc.wantErr {
				if err == nil {
					t.Fatalf("ParseManifest succeeded, expected error")
				}
				if tc.wantInvalidRef && !errors.Is(err, ErrInvalidReference) {
					t.Fatalf("ParseManifest error = %v, want ErrInvalidReference", err)
				}
				return
			}
			if err != nil {
				t.Fatalf("ParseManifest unexpected error: %v", err)
			}
			if m.Backend != nil {
				if m.Backend.Port != tc.wantPort {
					t.Fatalf("backend.port = %d, want %d", m.Backend.Port, tc.wantPort)
				}
				if m.Backend.HealthPath != tc.wantHealthPath {
					t.Fatalf("backend.healthPath = %q, want %q", m.Backend.HealthPath, tc.wantHealthPath)
				}
			}
		})
	}
}

func sampleManifest(apiVersion string) *Manifest {
	return &Manifest{
		Name:             "suite",
		DisplayName:      "Suite Plugin",
		Description:      "Multi-component-type test plugin",
		Icon:             "box",
		Version:          "1.2.0",
		Homepage:         "https://moonrake.io",
		Repository:       "https://github.com/moonrakeproject/plugin-suite",
		PluginAPIVersion: apiVersion,
		UIEntry:          "entry.js",
		ComponentTypes: []ComponentTypeManifest{
			{
				ID:             "a",
				DisplayName:    "Component A",
				Icon:           "database",
				Description:    "Primary component",
				SchemaVersion:  1,
				SettingsSchema: json.RawMessage(`{"type":"object","properties":{"replicas":{"type":"integer"}}}`),
				Outputs: []OutputManifest{
					{Name: "url", Value: "{{.route.url}}", Description: "Component URL"},
					{Name: "password", Value: "{{.secrets.password}}", Description: "Admin password", Sensitive: true},
				},
				Workload: WorkloadSpec{
					Kind:  WorkloadKindStateful,
					Image: "postgres:16",
					Ports: []WorkloadPort{{Name: "pg", Port: "5432"}},
					Secrets: map[string]WorkloadSecretSpec{
						"password": {Generate: SecretGenerateAlphanumeric, Length: 24},
					},
				},
			},
			{
				ID:            "b",
				DisplayName:   "Component B",
				SchemaVersion: 2,
				Workload: WorkloadSpec{
					Kind:  WorkloadKindStateless,
					Image: "nginx:1.27",
				},
			},
		},
		Panels: []PanelManifest{
			{
				ID:             "overview",
				Title:          "Overview",
				Icon:           "activity",
				ComponentTypes: []string{"a", "b"},
			},
		},
		Actions: []ActionManifest{
			{
				ID:             "restart",
				DisplayName:    "Restart",
				Description:    "Restart workload",
				ComponentTypes: []string{"a"},
				Role:           spec.PluginActionRoleEditor,
				Mutating:       true,
			},
		},
		Capabilities: []spec.PluginCapability{
			spec.PluginCapabilityComponentRead,
		},
		Backend: &BackendManifest{
			Image:      "ghcr.io/moonrakeproject/plugin-suite-backend:1.2.0",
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

func TestRefWithDigest(t *testing.T) {
	t.Parallel()

	const digest = "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	const oldDigest = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

	tests := []struct {
		name    string
		ref     string
		digest  string
		want    string
		wantErr bool
	}{
		{
			name:   "tagged ref",
			ref:    "ghcr.io/moonrakeproject/plugin-app:0.1.0",
			digest: digest,
			want:   "ghcr.io/moonrakeproject/plugin-app@" + digest,
		},
		{
			name:   "host port tagged ref",
			ref:    "127.0.0.1:5000/plugins/pg:1.0.0",
			digest: digest,
			want:   "127.0.0.1:5000/plugins/pg@" + digest,
		},
		{
			name:   "replaces existing digest",
			ref:    "ghcr.io/moonrakeproject/plugin-app@" + oldDigest,
			digest: digest,
			want:   "ghcr.io/moonrakeproject/plugin-app@" + digest,
		},
		{
			name:   "strips tag and old digest",
			ref:    "127.0.0.1:5000/plugins/pg:1.0.0@" + oldDigest,
			digest: digest,
			want:   "127.0.0.1:5000/plugins/pg@" + digest,
		},
		{
			name:   "empty digest keeps ref unchanged",
			ref:    "ghcr.io/moonrakeproject/plugin-app:0.1.0",
			digest: "",
			want:   "ghcr.io/moonrakeproject/plugin-app:0.1.0",
		},
		{
			name:    "invalid digest rejected",
			ref:     "ghcr.io/moonrakeproject/plugin-app:0.1.0",
			digest:  "sha256:not-valid",
			wantErr: true,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got, err := RefWithDigest(tc.ref, tc.digest)
			if tc.wantErr {
				if !errors.Is(err, ErrInvalidReference) {
					t.Fatalf("RefWithDigest(%q, %q) err = %v, want ErrInvalidReference", tc.ref, tc.digest, err)
				}
				return
			}
			if err != nil {
				t.Fatalf("RefWithDigest(%q, %q) unexpected error: %v", tc.ref, tc.digest, err)
			}
			if got != tc.want {
				t.Fatalf("RefWithDigest(%q, %q) = %q, want %q", tc.ref, tc.digest, got, tc.want)
			}
		})
	}
}

func TestPullerTimeouts(t *testing.T) {
	t.Parallel()

	newHangingRegistry := func(t *testing.T) string {
		t.Helper()
		release := make(chan struct{})
		srv := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
			select {
			case <-r.Context().Done():
			case <-release:
			}
		}))
		t.Cleanup(func() {
			close(release)
			srv.Close()
		})
		return strings.TrimPrefix(srv.URL, "http://")
	}

	t.Run("inspect times out against hanging registry", func(t *testing.T) {
		t.Parallel()
		host := newHangingRegistry(t)
		p := NewPuller(t.TempDir())
		p.Insecure = true
		p.InspectTimeout = 50 * time.Millisecond

		start := time.Now()
		_, err := p.Inspect(context.Background(), host+"/plugins/demo:1.0.0", nil)
		elapsed := time.Since(start)

		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("Inspect() error = %v, want context.DeadlineExceeded", err)
		}
		if elapsed > 5*time.Second {
			t.Fatalf("Inspect() took %v, expected prompt timeout", elapsed)
		}
	})

	t.Run("fetch times out against hanging registry", func(t *testing.T) {
		t.Parallel()
		host := newHangingRegistry(t)
		p := NewPuller(t.TempDir())
		p.Insecure = true
		p.FetchTimeout = 50 * time.Millisecond

		start := time.Now()
		_, err := p.Fetch(context.Background(), host+"/plugins/demo:1.0.0", nil)
		elapsed := time.Since(start)

		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("Fetch() error = %v, want context.DeadlineExceeded", err)
		}
		if elapsed > 5*time.Second {
			t.Fatalf("Fetch() took %v, expected prompt timeout", elapsed)
		}
	})

	t.Run("fetch assets times out against hanging registry", func(t *testing.T) {
		t.Parallel()
		host := newHangingRegistry(t)
		p := NewPuller(t.TempDir())
		p.Insecure = true
		p.FetchTimeout = 50 * time.Millisecond

		start := time.Now()
		_, err := p.FetchAssets(context.Background(), host+"/plugins/demo:1.0.0", nil)
		elapsed := time.Since(start)

		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("FetchAssets() error = %v, want context.DeadlineExceeded", err)
		}
		if elapsed > 5*time.Second {
			t.Fatalf("FetchAssets() took %v, expected prompt timeout", elapsed)
		}
	})

	t.Run("respects shorter caller deadline", func(t *testing.T) {
		t.Parallel()
		host := newHangingRegistry(t)
		p := NewPuller(t.TempDir())
		p.Insecure = true
		p.InspectTimeout = 30 * time.Second
		p.FetchTimeout = 2 * time.Minute

		inspectCtx, cancelInspect := context.WithTimeout(context.Background(), 50*time.Millisecond)
		defer cancelInspect()
		start := time.Now()
		_, err := p.Inspect(inspectCtx, host+"/plugins/demo:1.0.0", nil)
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("Inspect() error = %v, want context.DeadlineExceeded", err)
		}
		if time.Since(start) > 5*time.Second {
			t.Fatalf("Inspect() did not respect shorter caller deadline")
		}

		fetchCtx, cancelFetch := context.WithTimeout(context.Background(), 50*time.Millisecond)
		defer cancelFetch()
		start = time.Now()
		_, err = p.Fetch(fetchCtx, host+"/plugins/demo:1.0.0", nil)
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("Fetch() error = %v, want context.DeadlineExceeded", err)
		}
		if time.Since(start) > 5*time.Second {
			t.Fatalf("Fetch() did not respect shorter caller deadline")
		}
	})
}

func TestCachedArtifactReadFilesInRoot(t *testing.T) {
	t.Parallel()

	artifactDir := t.TempDir()
	outsideDir := t.TempDir()

	outsideSecret := filepath.Join(outsideDir, "secret.txt")
	if err := os.WriteFile(outsideSecret, []byte("top-secret"), 0o600); err != nil {
		t.Fatalf("WriteFile outside secret: %v", err)
	}

	uiDir := filepath.Join(artifactDir, uiDirName)
	rtDir := filepath.Join(artifactDir, runtimesDirName, "kubernetes")

	for _, dir := range []string{
		filepath.Join(uiDir, "assets"),
		filepath.Join(rtDir, "templates"),
	} {
		if err := os.MkdirAll(dir, 0o750); err != nil {
			t.Fatalf("MkdirAll(%s): %v", dir, err)
		}
	}

	if err := os.WriteFile(filepath.Join(uiDir, "entry.js"), []byte("ui-entry"), 0o640); err != nil {
		t.Fatalf("WriteFile ui entry: %v", err)
	}
	if err := os.WriteFile(filepath.Join(uiDir, "assets", "style.css"), []byte("ui-style"), 0o640); err != nil {
		t.Fatalf("WriteFile ui style: %v", err)
	}
	if err := os.WriteFile(filepath.Join(rtDir, "templates", "deploy.yaml"), []byte("kind: Deployment"), 0o640); err != nil {
		t.Fatalf("WriteFile runtime template: %v", err)
	}

	art := &CachedArtifact{Dir: artifactDir}

	readers := []struct {
		name      string
		bundleDir string
		validRel  string
		validWant string
		subdir    string
		read      func(relPath string) ([]byte, error)
	}{
		{
			name:      "ReadUIFile",
			bundleDir: uiDir,
			validRel:  "assets/style.css",
			validWant: "ui-style",
			subdir:    "assets",
			read:      art.ReadUIFile,
		},
		{
			name:      "ReadRuntimeFile",
			bundleDir: rtDir,
			validRel:  "templates/deploy.yaml",
			validWant: "kind: Deployment",
			subdir:    "templates",
			read: func(relPath string) ([]byte, error) {
				return art.ReadRuntimeFile("kubernetes", relPath)
			},
		},
	}

	mustSymlink := func(t *testing.T, target, linkPath string) {
		t.Helper()
		if err := os.Symlink(target, linkPath); err != nil {
			if runtime.GOOS == "windows" {
				t.Skipf("symlinks unavailable on Windows without privilege/developer mode: %v", err)
			}
			t.Fatalf("Symlink(%q -> %q): %v", linkPath, target, err)
		}
	}

	for _, r := range readers {
		t.Run(r.name, func(t *testing.T) {
			t.Run("reads valid regular file and dot-slash path", func(t *testing.T) {
				for _, p := range []string{r.validRel, "./" + r.validRel} {
					got, err := r.read(p)
					if err != nil {
						t.Fatalf("read(%q) unexpected error: %v", p, err)
					}
					if string(got) != r.validWant {
						t.Fatalf("read(%q) = %q, want %q", p, string(got), r.validWant)
					}
				}
			})

			t.Run("rejects directory with ErrNotExist", func(t *testing.T) {
				if _, err := r.read(r.subdir); !errors.Is(err, os.ErrNotExist) {
					t.Fatalf("read(%q) err = %v, want os.ErrNotExist", r.subdir, err)
				}
			})

			t.Run("rejects missing file with ErrNotExist", func(t *testing.T) {
				for _, p := range []string{"missing.txt", r.subdir + "/missing.txt", "missing-dir/file.txt"} {
					if _, err := r.read(p); !errors.Is(err, os.ErrNotExist) {
						t.Fatalf("read(%q) err = %v, want os.ErrNotExist", p, err)
					}
				}
			})

			t.Run("rejects traversal and invalid paths with ErrPathTraversal", func(t *testing.T) {
				for _, bad := range []string{
					"",
					".",
					"..",
					"../manifest.json",
					r.subdir + "/../../manifest.json",
					"/etc/passwd",
					r.subdir + `\file.txt`,
					"bad\x00name",
				} {
					if _, err := r.read(bad); !errors.Is(err, ErrPathTraversal) {
						t.Errorf("read(%q) err = %v, want ErrPathTraversal", bad, err)
					}
				}
			})

			t.Run("rejects leaf symlink escaping root", func(t *testing.T) {
				linkPath := filepath.Join(r.bundleDir, "leaf-escape.txt")
				mustSymlink(t, outsideSecret, linkPath)
				if _, err := r.read("leaf-escape.txt"); !errors.Is(err, ErrPathTraversal) {
					t.Fatalf("read(leaf-escape.txt) err = %v, want ErrPathTraversal", err)
				}
			})

			t.Run("rejects leaf symlink inside root", func(t *testing.T) {
				linkPath := filepath.Join(r.bundleDir, "leaf-internal.txt")
				mustSymlink(t, filepath.FromSlash(r.validRel), linkPath)
				if _, err := r.read("leaf-internal.txt"); !errors.Is(err, ErrPathTraversal) {
					t.Fatalf("read(leaf-internal.txt) err = %v, want ErrPathTraversal", err)
				}
			})

			t.Run("rejects intermediate directory symlink escaping root", func(t *testing.T) {
				linkDir := filepath.Join(r.bundleDir, "dir-escape")
				mustSymlink(t, outsideDir, linkDir)
				if _, err := r.read("dir-escape/secret.txt"); !errors.Is(err, ErrPathTraversal) {
					t.Fatalf("read(dir-escape/secret.txt) err = %v, want ErrPathTraversal", err)
				}
			})

			t.Run("rejects intermediate directory symlink inside root", func(t *testing.T) {
				linkDir := filepath.Join(r.bundleDir, "dir-internal")
				mustSymlink(t, r.subdir, linkDir)
				targetFile := filepath.Base(r.validRel)
				if _, err := r.read("dir-internal/" + targetFile); !errors.Is(err, ErrPathTraversal) {
					t.Fatalf("read(dir-internal/%s) err = %v, want ErrPathTraversal", targetFile, err)
				}
			})
		})
	}
}
