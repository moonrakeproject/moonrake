package oci

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/google/go-containerregistry/pkg/name"
	v1 "github.com/google/go-containerregistry/pkg/v1"
	"github.com/google/go-containerregistry/pkg/v1/remote"
)

// Default size limits protecting Moonrake from oversized or malicious OCI
// plugin blobs and archives.
const (
	DefaultMaxManifestBytes = 2 << 20   // 2 MiB
	DefaultMaxLayerBytes    = 128 << 20 // 128 MiB per compressed layer
	DefaultMaxExtractBytes  = 256 << 20 // 256 MiB total extracted per archive
	DefaultMaxExtractFiles  = 4096      // maximum entries per tar.gz archive

	// DefaultInspectTimeout bounds remote OCI manifest inspection calls when
	// Puller.InspectTimeout is not set.
	DefaultInspectTimeout = 30 * time.Second
	// DefaultFetchTimeout bounds remote OCI artifact fetch calls when
	// Puller.FetchTimeout is not set.
	DefaultFetchTimeout = 2 * time.Minute
)

const (
	manifestFileName    = "manifest.json"
	fullCacheMarkerFile = ".complete"
	uiDirName           = "ui"
	migrationsDirName   = "migrations"
	runtimesDirName     = "runtimes"
)

// PluginRegistry inspects Moonrake OCI 1.1 plugin manifests and fetches their
// manifest and unpacked UI assets into a digest-keyed cache.
type PluginRegistry interface {
	Inspect(ctx context.Context, ref string, pullSecretBytes []byte) (*InspectResult, error)
	FetchAssets(ctx context.Context, ref string, pullSecretBytes []byte) (*CachedArtifact, error)
}

// Puller resolves, inspects, pulls, and caches Moonrake OCI 1.1 plugin
// artifacts on local disk keyed by immutable content digest.
type Puller struct {
	// CacheDir is the root directory where unpacked artifacts are cached under
	// <CacheDir>/<sha256-hex>/.
	CacheDir string

	// SupportedAPIVersion is the plugin API version supported by Moonrake.
	// Defaults to DefaultSupportedAPIVersion when empty.
	SupportedAPIVersion string

	// Insecure allows plain HTTP registries. Used by tests and local registries.
	Insecure bool

	// Transport optionally overrides the HTTP transport used for registry calls.
	Transport http.RoundTripper

	// MaxManifestBytes caps the size of manifest.json.
	MaxManifestBytes int64

	// MaxLayerBytes caps the compressed size of any single layer blob.
	MaxLayerBytes int64

	// MaxExtractBytes caps the total decompressed size of any tar.gz archive.
	MaxExtractBytes int64

	// MaxExtractFiles caps the number of tar entries in any tar.gz archive.
	MaxExtractFiles int

	// InspectTimeout bounds remote OCI calls in Inspect. Defaults to
	// DefaultInspectTimeout when <= 0.
	InspectTimeout time.Duration

	// FetchTimeout bounds remote OCI calls in Fetch and FetchAssets. Defaults
	// to DefaultFetchTimeout when <= 0.
	FetchTimeout time.Duration

	cacheMu sync.RWMutex
}

// NewPuller constructs a Puller rooted at cacheDir with default settings.
func NewPuller(cacheDir string) *Puller {
	return &Puller{
		CacheDir:            cacheDir,
		SupportedAPIVersion: DefaultSupportedAPIVersion,
	}
}

// InspectResult holds the lightweight metadata resolved by Puller.Inspect
// without pulling UI or migrations blobs.
type InspectResult struct {
	Digest             string
	Manifest           *Manifest
	Summaries          StatusSummaries
	Compatible         bool
	IncompatibleReason string
}

// CachedArtifact represents a verified plugin artifact cached on disk under
// <CacheDir>/<sha256-hex>/.
type CachedArtifact struct {
	Digest    string
	Dir       string
	Manifest  *Manifest
	Summaries StatusSummaries
	// UIFiles is an optional in-memory map used by unit-test fakes when Dir is
	// empty.
	UIFiles map[string][]byte
	// RuntimeFiles is an optional in-memory map (runtime -> relPath -> bytes)
	// used by unit-test fakes when Dir is empty.
	RuntimeFiles map[string]map[string][]byte
}

// UIDir returns the path to the unpacked UI bundle directory if present, or "".
func (a *CachedArtifact) UIDir() string {
	if a == nil || a.Dir == "" {
		return ""
	}
	p := filepath.Join(a.Dir, uiDirName)
	if info, err := os.Stat(p); err == nil && info.IsDir() {
		return p
	}
	return ""
}

// MigrationsDir returns the path to the unpacked migrations directory if present, or "".
func (a *CachedArtifact) MigrationsDir() string {
	if a == nil || a.Dir == "" {
		return ""
	}
	p := filepath.Join(a.Dir, migrationsDirName)
	if info, err := os.Stat(p); err == nil && info.IsDir() {
		return p
	}
	return ""
}

// RuntimeDir returns the path to the unpacked runtime bundle directory for
// runtimeName if present, or "".
func (a *CachedArtifact) RuntimeDir(runtimeName string) string {
	if a == nil || a.Dir == "" || !isSafeRuntimeName(runtimeName) {
		return ""
	}
	p := filepath.Join(a.Dir, runtimesDirName, runtimeName)
	if info, err := os.Stat(p); err == nil && info.IsDir() {
		return p
	}
	return ""
}

// ReadRuntimeFile safely reads a relative file path from the unpacked runtime
// bundle for runtimeName, rejecting path traversal, backslashes, absolute
// paths, symlinks, and directories.
func (a *CachedArtifact) ReadRuntimeFile(runtimeName, relPath string) ([]byte, error) {
	if a == nil || !isSafeRuntimeName(runtimeName) {
		return nil, os.ErrNotExist
	}
	cleaned, err := cleanRelativeAssetPath(relPath)
	if err != nil {
		return nil, err
	}

	if a.Dir == "" {
		files := a.RuntimeFiles[runtimeName]
		if files == nil {
			return nil, os.ErrNotExist
		}
		data, ok := files[cleaned]
		if !ok {
			return nil, os.ErrNotExist
		}
		return data, nil
	}

	rtDir := a.RuntimeDir(runtimeName)
	if rtDir == "" {
		return nil, os.ErrNotExist
	}

	absDir, err := filepath.Abs(rtDir)
	if err != nil {
		return nil, fmt.Errorf("resolve runtime dir: %w", err)
	}
	target := filepath.Join(absDir, filepath.FromSlash(cleaned))
	rel, err := filepath.Rel(absDir, target)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
		return nil, fmt.Errorf("%w: %q escapes runtime bundle directory", ErrPathTraversal, relPath)
	}

	info, err := os.Lstat(target)
	if err != nil {
		return nil, err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return nil, fmt.Errorf("%w: symlinks are not allowed in runtime bundle", ErrPathTraversal)
	}
	if info.IsDir() {
		return nil, os.ErrNotExist
	}

	return os.ReadFile(target)
}

// ReadUIFile safely reads a relative file path from the unpacked UI bundle,
// rejecting path traversal, backslashes, absolute paths, symlinks, and
// directories.
func (a *CachedArtifact) ReadUIFile(relPath string) ([]byte, error) {
	if a == nil {
		return nil, os.ErrNotExist
	}
	cleaned, err := cleanRelativeAssetPath(relPath)
	if err != nil {
		return nil, err
	}

	if a.Dir == "" {
		if a.UIFiles == nil {
			return nil, os.ErrNotExist
		}
		data, ok := a.UIFiles[cleaned]
		if !ok {
			return nil, os.ErrNotExist
		}
		return data, nil
	}

	uiDir := a.UIDir()
	if uiDir == "" {
		return nil, os.ErrNotExist
	}

	absUIDir, err := filepath.Abs(uiDir)
	if err != nil {
		return nil, fmt.Errorf("resolve ui dir: %w", err)
	}
	target := filepath.Join(absUIDir, filepath.FromSlash(cleaned))
	rel, err := filepath.Rel(absUIDir, target)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
		return nil, fmt.Errorf("%w: %q escapes ui bundle directory", ErrPathTraversal, relPath)
	}

	info, err := os.Lstat(target)
	if err != nil {
		return nil, err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return nil, fmt.Errorf("%w: symlinks are not allowed in ui bundle", ErrPathTraversal)
	}
	if info.IsDir() {
		return nil, os.ErrNotExist
	}

	return os.ReadFile(target)
}

// Inspect resolves ref to an immutable digest, fetches only the plugin manifest
// JSON blob, validates required fields, and evaluates API version compatibility.
// Incompatible API versions are reported via Compatible=false and
// IncompatibleReason rather than failing Inspect.
func (p *Puller) Inspect(ctx context.Context, ref string, pullSecretBytes []byte) (*InspectResult, error) {
	parsedRef, err := ValidateRef(ref, p.nameOptions()...)
	if err != nil {
		return nil, err
	}

	ctx, cancel := context.WithTimeout(ctx, p.inspectTimeout())
	defer cancel()

	remoteOpts, err := p.remoteOptions(ctx, pullSecretBytes)
	if err != nil {
		return nil, err
	}

	desc, err := remote.Get(parsedRef, remoteOpts...)
	if err != nil {
		return nil, fmt.Errorf("resolve %s: %w", parsedRef, err)
	}

	ociManifest, err := v1.ParseManifest(bytes.NewReader(desc.Manifest))
	if err != nil {
		return nil, fmt.Errorf("parse OCI manifest for %s: %w", parsedRef, err)
	}

	manifestDesc, err := findPluginManifestDescriptor(ociManifest)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", parsedRef, err)
	}

	rawManifest, err := readBlobVerified(parsedRef.Context(), manifestDesc, p.maxManifestBytes(), remoteOpts)
	if err != nil {
		return nil, fmt.Errorf("read plugin manifest for %s: %w", parsedRef, err)
	}

	manifest, err := ParseManifest(rawManifest)
	if err != nil {
		return nil, err
	}

	compatible := true
	incompatibleReason := ""
	if err := CheckAPICompatible(manifest.PluginAPIVersion, p.supportedAPIVersion()); err != nil {
		if !errors.Is(err, ErrIncompatibleAPI) {
			return nil, err
		}
		compatible = false
		incompatibleReason = err.Error()
	}

	return &InspectResult{
		Digest:             desc.Digest.String(),
		Manifest:           manifest,
		Summaries:          manifest.ToStatusSummaries(),
		Compatible:         compatible,
		IncompatibleReason: incompatibleReason,
	}, nil
}

// GetCached returns the locally cached artifact for an immutable sha256 digest
// without contacting any registry. The boolean reports whether the digest was
// present in CacheDir.
func (p *Puller) GetCached(digest string) (*CachedArtifact, bool, error) {
	return p.getCached(digest, false)
}

func (p *Puller) getCached(digest string, requireFull bool) (*CachedArtifact, bool, error) {
	p.cacheMu.RLock()
	defer p.cacheMu.RUnlock()
	return p.getCachedUnlocked(digest, requireFull)
}

func (p *Puller) getCachedUnlocked(digest string, requireFull bool) (*CachedArtifact, bool, error) {
	if p.CacheDir == "" {
		return nil, false, fmt.Errorf("oci puller cache directory is required")
	}

	hexDigest, err := parseSHA256Hex(digest)
	if err != nil {
		return nil, false, err
	}

	dir := filepath.Join(p.CacheDir, hexDigest)
	if requireFull {
		if _, err := os.Stat(filepath.Join(dir, fullCacheMarkerFile)); err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return nil, false, nil
			}
			return nil, false, fmt.Errorf("stat cache marker %s: %w", digest, err)
		}
	}

	rawManifest, err := os.ReadFile(filepath.Join(dir, manifestFileName))
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, false, nil
		}
		return nil, false, fmt.Errorf("read cached manifest %s: %w", digest, err)
	}

	manifest, err := ParseManifest(rawManifest)
	if err != nil {
		return nil, false, fmt.Errorf("parse cached manifest %s: %w", digest, err)
	}

	if err := CheckAPICompatible(manifest.PluginAPIVersion, p.supportedAPIVersion()); err != nil {
		return nil, true, err
	}

	return &CachedArtifact{
		Digest:    digest,
		Dir:       dir,
		Manifest:  manifest,
		Summaries: manifest.ToStatusSummaries(),
	}, true, nil
}

// Fetch resolves ref to an immutable digest, checks the local digest-keyed
// cache, and if missing (or only assets-cached) pulls and unpacks all artifact
// layers (UI, migrations, and runtime bundles) atomically into
// <CacheDir>/<sha256-hex>/.
func (p *Puller) Fetch(ctx context.Context, ref string, pullSecretBytes []byte) (*CachedArtifact, error) {
	return p.fetch(ctx, ref, pullSecretBytes, true)
}

// FetchAssets resolves ref to an immutable digest, serves directly from
// CacheDir when already present, and otherwise downloads the plugin manifest
// and optional UI layer atomically into <CacheDir>/<sha256-hex>/.
func (p *Puller) FetchAssets(ctx context.Context, ref string, pullSecretBytes []byte) (*CachedArtifact, error) {
	return p.fetch(ctx, ref, pullSecretBytes, false)
}

func (p *Puller) fetch(ctx context.Context, ref string, pullSecretBytes []byte, includeMigrations bool) (*CachedArtifact, error) {
	if p.CacheDir == "" {
		return nil, fmt.Errorf("oci puller cache directory is required")
	}

	parsedRef, err := ValidateRef(ref, p.nameOptions()...)
	if err != nil {
		return nil, err
	}

	// Fast offline path: digest references already carry the cache key.
	if digestRef, ok := parsedRef.(name.Digest); ok {
		cached, hit, cacheErr := p.getCached(digestRef.DigestStr(), includeMigrations)
		if cacheErr != nil {
			return nil, cacheErr
		}
		if hit {
			return cached, nil
		}
	}

	ctx, cancel := context.WithTimeout(ctx, p.fetchTimeout())
	defer cancel()

	remoteOpts, err := p.remoteOptions(ctx, pullSecretBytes)
	if err != nil {
		return nil, err
	}

	desc, err := remote.Get(parsedRef, remoteOpts...)
	if err != nil {
		return nil, fmt.Errorf("resolve %s: %w", parsedRef, err)
	}

	digest := desc.Digest.String()
	hexDigest, err := parseSHA256Hex(digest)
	if err != nil {
		return nil, fmt.Errorf("unsupported digest %q for %s: %w", digest, parsedRef, err)
	}

	// Cache hit after tag -> digest resolution: skip downloading any blobs.
	if cached, hit, cacheErr := p.getCached(digest, includeMigrations); cacheErr != nil {
		return nil, cacheErr
	} else if hit {
		return cached, nil
	}

	ociManifest, err := v1.ParseManifest(bytes.NewReader(desc.Manifest))
	if err != nil {
		return nil, fmt.Errorf("parse OCI manifest for %s: %w", parsedRef, err)
	}

	manifestDesc, err := findPluginManifestDescriptor(ociManifest)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", parsedRef, err)
	}

	rawManifest, err := readBlobVerified(parsedRef.Context(), manifestDesc, p.maxManifestBytes(), remoteOpts)
	if err != nil {
		return nil, fmt.Errorf("read plugin manifest for %s: %w", parsedRef, err)
	}

	manifest, err := ParseManifest(rawManifest)
	if err != nil {
		return nil, err
	}

	if err := CheckAPICompatible(manifest.PluginAPIVersion, p.supportedAPIVersion()); err != nil {
		return nil, err
	}

	if err := os.MkdirAll(p.CacheDir, 0o750); err != nil {
		return nil, fmt.Errorf("create cache dir %s: %w", p.CacheDir, err)
	}

	tmpDir, err := os.MkdirTemp(p.CacheDir, ".tmp-"+hexDigest+"-*")
	if err != nil {
		return nil, fmt.Errorf("create staging dir in %s: %w", p.CacheDir, err)
	}
	defer func() {
		_ = os.RemoveAll(tmpDir)
	}()

	if err := os.WriteFile(filepath.Join(tmpDir, manifestFileName), rawManifest, 0o640); err != nil {
		return nil, fmt.Errorf("write %s: %w", manifestFileName, err)
	}

	if err := p.pullLayersIntoDir(parsedRef.Context(), ociManifest, tmpDir, remoteOpts, includeMigrations); err != nil {
		return nil, err
	}

	if includeMigrations {
		if err := os.WriteFile(filepath.Join(tmpDir, fullCacheMarkerFile), nil, 0o640); err != nil {
			return nil, fmt.Errorf("write %s: %w", fullCacheMarkerFile, err)
		}
	}

	finalDir := filepath.Join(p.CacheDir, hexDigest)
	return p.commitDir(tmpDir, finalDir, digest, hexDigest, manifest, includeMigrations)
}

func (p *Puller) commitDir(
	tmpDir string,
	finalDir string,
	digest string,
	hexDigest string,
	manifest *Manifest,
	includeMigrations bool,
) (*CachedArtifact, error) {
	p.cacheMu.Lock()
	defer p.cacheMu.Unlock()

	artifact := &CachedArtifact{
		Digest:    digest,
		Dir:       finalDir,
		Manifest:  manifest,
		Summaries: manifest.ToStatusSummaries(),
	}

	err := os.Rename(tmpDir, finalDir)
	if err == nil {
		return artifact, nil
	}

	if !includeMigrations {
		// Another concurrent Fetch or FetchAssets may have committed the same
		// immutable digest. Never overwrite an existing directory for an
		// assets-only fetch.
		if cached, hit, cacheErr := p.getCachedUnlocked(digest, false); cacheErr == nil && hit {
			return cached, nil
		}
		// Retry once in case another process was mid-upgrade when we checked.
		if retryErr := os.Rename(tmpDir, finalDir); retryErr == nil {
			return artifact, nil
		}
		if cached, hit, cacheErr := p.getCachedUnlocked(digest, false); cacheErr == nil && hit {
			return cached, nil
		}
		return nil, fmt.Errorf("commit cached artifact %s: %w", digest, err)
	}

	// Another concurrent full Fetch may already have committed the full artifact.
	if cached, hit, cacheErr := p.getCachedUnlocked(digest, true); cacheErr == nil && hit {
		return cached, nil
	}

	// Safely upgrade an existing assets-only cache directory into a full entry.
	if err := p.upgradeCacheDir(tmpDir, finalDir, hexDigest); err != nil {
		if cached, hit, cacheErr := p.getCachedUnlocked(digest, true); cacheErr == nil && hit {
			return cached, nil
		}
		return nil, fmt.Errorf("commit cached artifact %s: %w", digest, err)
	}

	return artifact, nil
}

func (p *Puller) upgradeCacheDir(tmpDir, finalDir, hexDigest string) error {
	backupParent, err := os.MkdirTemp(p.CacheDir, ".backup-"+hexDigest+"-*")
	if err != nil {
		return fmt.Errorf("create backup dir in %s: %w", p.CacheDir, err)
	}
	defer func() {
		_ = os.RemoveAll(backupParent)
	}()

	backupDir := filepath.Join(backupParent, hexDigest)
	if err := os.Rename(finalDir, backupDir); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return os.Rename(tmpDir, finalDir)
		}
		return fmt.Errorf("move existing cache dir aside: %w", err)
	}

	if err := os.Rename(tmpDir, finalDir); err != nil {
		// Restore the previous assets-only cache directory if finalDir is still absent.
		if _, statErr := os.Stat(finalDir); errors.Is(statErr, os.ErrNotExist) {
			_ = os.Rename(backupDir, finalDir)
		}
		return fmt.Errorf("promote full cache dir: %w", err)
	}

	return nil
}

func (p *Puller) pullLayersIntoDir(
	repo name.Repository,
	ociManifest *v1.Manifest,
	destDir string,
	remoteOpts []remote.Option,
	includeMigrations bool,
) error {
	var (
		hasUI         bool
		hasMigrations bool
		seenRuntimes  = make(map[string]struct{})
	)

	maxLayer := p.maxLayerBytes()
	maxExtract := p.maxExtractBytes()
	maxFiles := p.maxExtractFiles()

	for _, layerDesc := range ociManifest.Layers {
		switch string(layerDesc.MediaType) {
		case MediaTypeManifest:
			// Already fetched and validated.
			continue

		case MediaTypeUI:
			if hasUI {
				return fmt.Errorf("duplicate UI layer in OCI manifest")
			}
			hasUI = true
			data, err := readBlobVerified(repo, layerDesc, maxLayer, remoteOpts)
			if err != nil {
				return fmt.Errorf("read UI layer: %w", err)
			}
			if err := extractTarGz(data, filepath.Join(destDir, uiDirName), maxExtract, maxFiles); err != nil {
				return fmt.Errorf("extract UI layer: %w", err)
			}

		case MediaTypeMigrations:
			if !includeMigrations {
				continue
			}
			if hasMigrations {
				return fmt.Errorf("duplicate migrations layer in OCI manifest")
			}
			hasMigrations = true
			data, err := readBlobVerified(repo, layerDesc, maxLayer, remoteOpts)
			if err != nil {
				return fmt.Errorf("read migrations layer: %w", err)
			}
			if err := extractTarGz(data, filepath.Join(destDir, migrationsDirName), maxExtract, maxFiles); err != nil {
				return fmt.Errorf("extract migrations layer: %w", err)
			}

		case MediaTypeRuntimeBundle:
			if !includeMigrations {
				continue
			}
			runtimeName := ""
			if layerDesc.Annotations != nil {
				runtimeName = layerDesc.Annotations[AnnotationRuntimeName]
			}
			if !isSafeRuntimeName(runtimeName) {
				return fmt.Errorf("runtime bundle layer missing or invalid %q annotation %q", AnnotationRuntimeName, runtimeName)
			}
			if _, dup := seenRuntimes[runtimeName]; dup {
				return fmt.Errorf("duplicate runtime bundle layer for runtime %q in OCI manifest", runtimeName)
			}
			seenRuntimes[runtimeName] = struct{}{}
			data, err := readBlobVerified(repo, layerDesc, maxLayer, remoteOpts)
			if err != nil {
				return fmt.Errorf("read runtime %q layer: %w", runtimeName, err)
			}
			if err := extractTarGz(data, filepath.Join(destDir, runtimesDirName, runtimeName), maxExtract, maxFiles); err != nil {
				return fmt.Errorf("extract runtime %q layer: %w", runtimeName, err)
			}
		}
	}

	return nil
}

func (p *Puller) nameOptions() []name.Option {
	if p.Insecure {
		return []name.Option{name.Insecure}
	}
	return nil
}

func (p *Puller) remoteOptions(ctx context.Context, pullSecretBytes []byte) ([]remote.Option, error) {
	kc, err := keychainFromDockerConfig(pullSecretBytes)
	if err != nil {
		return nil, err
	}
	opts := []remote.Option{
		remote.WithContext(ctx),
		remote.WithAuthFromKeychain(kc),
	}
	if p.Transport != nil {
		opts = append(opts, remote.WithTransport(p.Transport))
	}
	return opts, nil
}

func (p *Puller) supportedAPIVersion() string {
	if p.SupportedAPIVersion != "" {
		return p.SupportedAPIVersion
	}
	return DefaultSupportedAPIVersion
}

func (p *Puller) maxManifestBytes() int64 {
	if p.MaxManifestBytes > 0 {
		return p.MaxManifestBytes
	}
	return DefaultMaxManifestBytes
}

func (p *Puller) maxLayerBytes() int64 {
	if p.MaxLayerBytes > 0 {
		return p.MaxLayerBytes
	}
	return DefaultMaxLayerBytes
}

func (p *Puller) maxExtractBytes() int64 {
	if p.MaxExtractBytes > 0 {
		return p.MaxExtractBytes
	}
	return DefaultMaxExtractBytes
}

func (p *Puller) maxExtractFiles() int {
	if p.MaxExtractFiles > 0 {
		return p.MaxExtractFiles
	}
	return DefaultMaxExtractFiles
}

func (p *Puller) inspectTimeout() time.Duration {
	if p.InspectTimeout > 0 {
		return p.InspectTimeout
	}
	return DefaultInspectTimeout
}

func (p *Puller) fetchTimeout() time.Duration {
	if p.FetchTimeout > 0 {
		return p.FetchTimeout
	}
	return DefaultFetchTimeout
}

// findPluginManifestDescriptor locates the manifest.json descriptor in either
// the OCI 1.1 config field or a dedicated layer.
func findPluginManifestDescriptor(m *v1.Manifest) (v1.Descriptor, error) {
	if string(m.Config.MediaType) == MediaTypeManifest {
		return m.Config, nil
	}
	for _, layer := range m.Layers {
		if string(layer.MediaType) == MediaTypeManifest {
			return layer, nil
		}
	}
	return v1.Descriptor{}, fmt.Errorf("artifact missing plugin manifest (%s)", MediaTypeManifest)
}

func readBlobVerified(
	repo name.Repository,
	desc v1.Descriptor,
	maxBytes int64,
	remoteOpts []remote.Option,
) ([]byte, error) {
	if desc.Size > maxBytes {
		return nil, fmt.Errorf("%w: blob %s declares %d bytes (limit %d)", ErrLayerTooLarge, desc.Digest, desc.Size, maxBytes)
	}

	layer, err := remote.Layer(repo.Digest(desc.Digest.String()), remoteOpts...)
	if err != nil {
		return nil, fmt.Errorf("fetch blob %s: %w", desc.Digest, err)
	}

	rc, err := layer.Compressed()
	if err != nil {
		return nil, fmt.Errorf("open blob %s: %w", desc.Digest, err)
	}
	defer func() {
		_ = rc.Close()
	}()

	data, err := io.ReadAll(io.LimitReader(rc, maxBytes+1))
	if err != nil {
		return nil, fmt.Errorf("read blob %s: %w", desc.Digest, err)
	}
	if int64(len(data)) > maxBytes {
		return nil, fmt.Errorf("%w: blob %s exceeds limit of %d bytes", ErrLayerTooLarge, desc.Digest, maxBytes)
	}

	if desc.Digest.Algorithm == "sha256" {
		sum := sha256.Sum256(data)
		actual := hex.EncodeToString(sum[:])
		if actual != desc.Digest.Hex {
			return nil, fmt.Errorf("digest mismatch for blob %s: got sha256:%s", desc.Digest, actual)
		}
	}

	return data, nil
}

func parseSHA256Hex(digest string) (string, error) {
	hexPart, ok := strings.CutPrefix(digest, "sha256:")
	if !ok || len(hexPart) != 64 {
		return "", fmt.Errorf("invalid sha256 digest %q", digest)
	}
	for i := 0; i < len(hexPart); i++ {
		c := hexPart[i]
		isDigit := c >= '0' && c <= '9'
		isHex := c >= 'a' && c <= 'f'
		if !isDigit && !isHex {
			return "", fmt.Errorf("invalid sha256 digest %q", digest)
		}
	}
	return hexPart, nil
}

// cleanRelativeAssetPath validates a requested UI asset path against path
// traversal and returns a clean, non-root slash-separated relative path.
func cleanRelativeAssetPath(raw string) (string, error) {
	cleaned, err := cleanArchivePath(raw)
	if err != nil {
		return "", err
	}
	if cleaned == "." {
		return "", fmt.Errorf("%w: empty asset path %q", ErrPathTraversal, raw)
	}
	return cleaned, nil
}

// cleanArchivePath validates a tar entry or relative asset path against path
// traversal and returns a safe, slash-separated relative path (or ".").
func cleanArchivePath(name string) (string, error) {
	if name == "" || strings.ContainsRune(name, '\x00') {
		return "", fmt.Errorf("%w: empty or NUL path", ErrPathTraversal)
	}
	if strings.ContainsRune(name, '\\') {
		return "", fmt.Errorf("%w: backslash not allowed in path %q", ErrPathTraversal, name)
	}
	if strings.HasPrefix(name, "/") || filepath.IsAbs(name) || filepath.VolumeName(name) != "" {
		return "", fmt.Errorf("%w: absolute path %q", ErrPathTraversal, name)
	}

	for _, seg := range strings.Split(name, "/") {
		if seg == ".." {
			return "", fmt.Errorf("%w: relative traversal in %q", ErrPathTraversal, name)
		}
	}

	cleaned := path.Clean(name)
	if cleaned == ".." || strings.HasPrefix(cleaned, "../") || strings.HasPrefix(cleaned, "/") {
		return "", fmt.Errorf("%w: %q escapes target directory", ErrPathTraversal, name)
	}

	return cleaned, nil
}

func extractTarGz(data []byte, destDir string, maxExtractBytes int64, maxFiles int) error {
	if err := os.MkdirAll(destDir, 0o750); err != nil {
		return fmt.Errorf("create extract dir %s: %w", destDir, err)
	}

	root, err := os.OpenRoot(destDir)
	if err != nil {
		return fmt.Errorf("open extract root %s: %w", destDir, err)
	}
	defer func() {
		_ = root.Close()
	}()

	gz, err := gzip.NewReader(bytes.NewReader(data))
	if err != nil {
		return fmt.Errorf("open gzip stream: %w", err)
	}
	defer func() {
		_ = gz.Close()
	}()

	tr := tar.NewReader(gz)
	var (
		totalBytes int64
		fileCount  int
	)

	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return fmt.Errorf("read tar header: %w", err)
		}

		if hdr.Typeflag == tar.TypeXGlobalHeader || hdr.Typeflag == tar.TypeXHeader {
			continue
		}

		fileCount++
		if fileCount > maxFiles {
			return fmt.Errorf("%w: archive exceeds limit of %d entries", ErrLayerTooLarge, maxFiles)
		}

		cleaned, err := cleanArchivePath(hdr.Name)
		if err != nil {
			return err
		}
		if cleaned == "." {
			continue
		}

		relPath := filepath.FromSlash(cleaned)

		switch hdr.Typeflag {
		case tar.TypeDir:
			if err := root.MkdirAll(relPath, 0o750); err != nil {
				return fmt.Errorf("create directory %s: %w", cleaned, err)
			}
		case tar.TypeReg, 0:
			if hdr.Size < 0 {
				return fmt.Errorf("invalid negative file size for %q", hdr.Name)
			}
			if parent := path.Dir(cleaned); parent != "." {
				if err := root.MkdirAll(filepath.FromSlash(parent), 0o750); err != nil {
					return fmt.Errorf("create parent directory for %s: %w", cleaned, err)
				}
			}
			written, err := writeLimitedFile(root, relPath, tr, maxExtractBytes-totalBytes)
			if err != nil {
				return fmt.Errorf("extract %q: %w", cleaned, err)
			}
			totalBytes += written
			if totalBytes > maxExtractBytes {
				return fmt.Errorf("%w: extracted archive exceeds limit of %d bytes", ErrLayerTooLarge, maxExtractBytes)
			}
		default:
			return fmt.Errorf("%w: unsupported archive entry type %d for %q", ErrPathTraversal, hdr.Typeflag, hdr.Name)
		}
	}

	return nil
}

func writeLimitedFile(root *os.Root, relPath string, r io.Reader, remaining int64) (int64, error) {
	f, err := root.OpenFile(relPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o640)
	if err != nil {
		return 0, err
	}

	n, copyErr := io.Copy(f, io.LimitReader(r, remaining+1))
	closeErr := f.Close()
	if copyErr != nil {
		return n, copyErr
	}
	if closeErr != nil {
		return n, closeErr
	}
	if n > remaining {
		return n, fmt.Errorf("%w: exceeds remaining extraction budget of %d bytes", ErrLayerTooLarge, remaining)
	}
	return n, nil
}
