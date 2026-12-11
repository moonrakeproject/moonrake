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

	"github.com/google/go-containerregistry/pkg/authn"
	k8schain "github.com/google/go-containerregistry/pkg/authn/kubernetes"
	"github.com/google/go-containerregistry/pkg/name"
	v1 "github.com/google/go-containerregistry/pkg/v1"
	"github.com/google/go-containerregistry/pkg/v1/remote"
	corev1 "k8s.io/api/core/v1"
)

// Default size limits protecting the operator from oversized or malicious OCI
// plugin blobs and archives.
const (
	DefaultMaxManifestBytes = 2 << 20   // 2 MiB
	DefaultMaxLayerBytes    = 128 << 20 // 128 MiB per compressed layer
	DefaultMaxExtractBytes  = 256 << 20 // 256 MiB total extracted per archive
	DefaultMaxExtractFiles  = 4096      // maximum entries per tar.gz archive
)

const (
	manifestFileName     = "manifest.json"
	backendChartFileName = "backend-chart.tgz"
	chartsDirName        = "charts"
	uiDirName            = "ui"
	migrationsDirName    = "migrations"
)

// Puller resolves, inspects, pulls, and caches Moonrake OCI 1.1 plugin
// artifacts on local disk keyed by immutable content digest.
type Puller struct {
	// CacheDir is the root directory where unpacked artifacts are cached under
	// <CacheDir>/<sha256-hex>/.
	CacheDir string

	// SupportedAPIVersion is the plugin API version supported by the operator.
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
}

// NewPuller constructs a Puller rooted at cacheDir with default settings.
func NewPuller(cacheDir string) *Puller {
	return &Puller{
		CacheDir:            cacheDir,
		SupportedAPIVersion: DefaultSupportedAPIVersion,
	}
}

// InspectResult holds the lightweight metadata resolved by Puller.Inspect
// without pulling UI, Helm chart, or migration blobs.
type InspectResult struct {
	Digest    string
	Manifest  *Manifest
	Summaries StatusSummaries
}

// CachedArtifact represents a verified plugin artifact cached on disk under
// <CacheDir>/<sha256-hex>/.
type CachedArtifact struct {
	Digest    string
	Dir       string
	Manifest  *Manifest
	Summaries StatusSummaries
}

// BackendChartPath returns the path to backend-chart.tgz if present, or "".
func (a *CachedArtifact) BackendChartPath() string {
	if a == nil || a.Dir == "" {
		return ""
	}
	p := filepath.Join(a.Dir, backendChartFileName)
	if info, err := os.Stat(p); err == nil && !info.IsDir() {
		return p
	}
	return ""
}

// ServiceChartPath returns the path to charts/<serviceType>.tgz if present, or "".
func (a *CachedArtifact) ServiceChartPath(serviceType string) string {
	if a == nil || a.Dir == "" || !isSafeIdentifier(serviceType) {
		return ""
	}
	p := filepath.Join(a.Dir, chartsDirName, serviceType+".tgz")
	if info, err := os.Stat(p); err == nil && !info.IsDir() {
		return p
	}
	return ""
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

// MigrationsDir returns the path to the unpacked migrations directory if
// present, or "".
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

// Inspect resolves ref to an immutable digest, fetches only the plugin manifest
// JSON blob, validates required fields, and checks API version compatibility.
// It does not pull UI, chart, or migration layers and does not write to CacheDir.
func (p *Puller) Inspect(ctx context.Context, ref string, pullSecretBytes []byte) (*InspectResult, error) {
	parsedRef, err := ValidateRef(ref, p.nameOptions()...)
	if err != nil {
		return nil, err
	}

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

	if err := CheckAPICompatible(manifest.PluginAPIVersion, p.supportedAPIVersion()); err != nil {
		return nil, err
	}

	return &InspectResult{
		Digest:    desc.Digest.String(),
		Manifest:  manifest,
		Summaries: manifest.ToStatusSummaries(),
	}, nil
}

// GetCached returns the locally cached artifact for an immutable sha256 digest
// without contacting any registry. The boolean reports whether the digest was
// present in CacheDir.
func (p *Puller) GetCached(digest string) (*CachedArtifact, bool, error) {
	if p.CacheDir == "" {
		return nil, false, fmt.Errorf("oci puller cache directory is required")
	}

	hexDigest, err := parseSHA256Hex(digest)
	if err != nil {
		return nil, false, err
	}

	dir := filepath.Join(p.CacheDir, hexDigest)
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
// cache, and if missing pulls and unpacks all artifact layers atomically into
// <CacheDir>/<sha256-hex>/.
//
// When ref already pins a digest (@sha256:...) and that digest is present in
// CacheDir, Fetch serves directly from disk without contacting the registry.
func (p *Puller) Fetch(ctx context.Context, ref string, pullSecretBytes []byte) (*CachedArtifact, error) {
	if p.CacheDir == "" {
		return nil, fmt.Errorf("oci puller cache directory is required")
	}

	parsedRef, err := ValidateRef(ref, p.nameOptions()...)
	if err != nil {
		return nil, err
	}

	// Fast offline path: digest references already carry the cache key.
	if digestRef, ok := parsedRef.(name.Digest); ok {
		cached, hit, cacheErr := p.GetCached(digestRef.DigestStr())
		if cacheErr != nil {
			return nil, cacheErr
		}
		if hit {
			return cached, nil
		}
	}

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
	if cached, hit, cacheErr := p.GetCached(digest); cacheErr != nil {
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

	if err := p.pullLayersIntoDir(parsedRef.Context(), ociManifest, tmpDir, remoteOpts); err != nil {
		return nil, err
	}

	finalDir := filepath.Join(p.CacheDir, hexDigest)
	if err := os.Rename(tmpDir, finalDir); err != nil {
		// Another concurrent Fetch may have committed the same immutable digest.
		if cached, hit, cacheErr := p.GetCached(digest); cacheErr == nil && hit {
			return cached, nil
		}
		return nil, fmt.Errorf("commit cached artifact %s: %w", digest, err)
	}

	return &CachedArtifact{
		Digest:    digest,
		Dir:       finalDir,
		Manifest:  manifest,
		Summaries: manifest.ToStatusSummaries(),
	}, nil
}

func (p *Puller) pullLayersIntoDir(
	repo name.Repository,
	ociManifest *v1.Manifest,
	destDir string,
	remoteOpts []remote.Option,
) error {
	var (
		hasBackendChart bool
		hasUI           bool
		hasMigrations   bool
		seenCharts      = make(map[string]struct{})
	)

	maxLayer := p.maxLayerBytes()
	maxExtract := p.maxExtractBytes()
	maxFiles := p.maxExtractFiles()

	for _, layerDesc := range ociManifest.Layers {
		switch string(layerDesc.MediaType) {
		case MediaTypeManifest:
			// Already fetched and validated.
			continue

		case MediaTypeBackendChart:
			if hasBackendChart {
				return fmt.Errorf("duplicate backend chart layer in OCI manifest")
			}
			hasBackendChart = true
			data, err := readBlobVerified(repo, layerDesc, maxLayer, remoteOpts)
			if err != nil {
				return fmt.Errorf("read backend chart layer: %w", err)
			}
			if err := validateTarGz(data, maxExtract, maxFiles); err != nil {
				return fmt.Errorf("validate backend chart archive: %w", err)
			}
			if err := os.WriteFile(filepath.Join(destDir, backendChartFileName), data, 0o640); err != nil {
				return fmt.Errorf("write %s: %w", backendChartFileName, err)
			}

		case MediaTypeServiceChart:
			serviceType := ""
			if layerDesc.Annotations != nil {
				serviceType = layerDesc.Annotations[AnnotationServiceType]
			}
			if !isSafeIdentifier(serviceType) {
				return fmt.Errorf(
					"%w: service chart layer has invalid %s annotation %q",
					ErrPathTraversal,
					AnnotationServiceType,
					serviceType,
				)
			}
			if _, dup := seenCharts[serviceType]; dup {
				return fmt.Errorf("duplicate service chart layer for service type %q", serviceType)
			}
			seenCharts[serviceType] = struct{}{}

			data, err := readBlobVerified(repo, layerDesc, maxLayer, remoteOpts)
			if err != nil {
				return fmt.Errorf("read service chart layer %q: %w", serviceType, err)
			}
			if err := validateTarGz(data, maxExtract, maxFiles); err != nil {
				return fmt.Errorf("validate service chart archive %q: %w", serviceType, err)
			}
			chartsDir := filepath.Join(destDir, chartsDirName)
			if err := os.MkdirAll(chartsDir, 0o750); err != nil {
				return fmt.Errorf("create charts dir: %w", err)
			}
			chartPath := filepath.Join(chartsDir, serviceType+".tgz")
			if err := os.WriteFile(chartPath, data, 0o640); err != nil {
				return fmt.Errorf("write chart for %q: %w", serviceType, err)
			}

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
	kc, err := keychainFromDockerConfig(ctx, pullSecretBytes)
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

func keychainFromDockerConfig(ctx context.Context, dockerConfigJSON []byte) (authn.Keychain, error) {
	if len(dockerConfigJSON) == 0 {
		return authn.DefaultKeychain, nil
	}
	secret := corev1.Secret{
		Type: corev1.SecretTypeDockerConfigJson,
		Data: map[string][]byte{
			corev1.DockerConfigJsonKey: dockerConfigJSON,
		},
	}
	kc, err := k8schain.NewFromPullSecrets(ctx, []corev1.Secret{secret})
	if err != nil {
		return nil, fmt.Errorf("parse dockerconfigjson pull secret: %w", err)
	}
	return kc, nil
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

// cleanArchivePath validates a tar entry name against path traversal and
// returns a safe, slash-separated relative path (or "." for the archive root).
func cleanArchivePath(name string) (string, error) {
	if name == "" || strings.ContainsRune(name, '\x00') {
		return "", fmt.Errorf("%w: empty or NUL path in archive", ErrPathTraversal)
	}
	if strings.ContainsRune(name, '\\') {
		return "", fmt.Errorf("%w: backslash not allowed in archive path %q", ErrPathTraversal, name)
	}
	if strings.HasPrefix(name, "/") || filepath.IsAbs(name) || filepath.VolumeName(name) != "" {
		return "", fmt.Errorf("%w: absolute path %q in archive", ErrPathTraversal, name)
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

func validateTarGz(data []byte, maxExtractBytes int64, maxFiles int) error {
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

		if _, err := cleanArchivePath(hdr.Name); err != nil {
			return err
		}

		switch hdr.Typeflag {
		case tar.TypeDir:
			continue
		case tar.TypeReg, 0:
			if hdr.Size < 0 {
				return fmt.Errorf("invalid negative file size for %q", hdr.Name)
			}
			remaining := maxExtractBytes - totalBytes
			n, copyErr := io.Copy(io.Discard, io.LimitReader(tr, remaining+1))
			if copyErr != nil {
				return fmt.Errorf("read tar entry %q: %w", hdr.Name, copyErr)
			}
			totalBytes += n
			if totalBytes > maxExtractBytes {
				return fmt.Errorf("%w: extracted archive exceeds limit of %d bytes", ErrLayerTooLarge, maxExtractBytes)
			}
		default:
			return fmt.Errorf("%w: unsupported archive entry type %d for %q", ErrPathTraversal, hdr.Typeflag, hdr.Name)
		}
	}

	return nil
}

func extractTarGz(data []byte, destDir string, maxExtractBytes int64, maxFiles int) error {
	if err := os.MkdirAll(destDir, 0o750); err != nil {
		return fmt.Errorf("create extract dir %s: %w", destDir, err)
	}

	absDest, err := filepath.Abs(destDir)
	if err != nil {
		return fmt.Errorf("resolve extract dir %s: %w", destDir, err)
	}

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

		targetPath := filepath.Join(absDest, filepath.FromSlash(cleaned))
		rel, err := filepath.Rel(absDest, targetPath)
		if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
			return fmt.Errorf("%w: %q escapes %s", ErrPathTraversal, hdr.Name, absDest)
		}

		switch hdr.Typeflag {
		case tar.TypeDir:
			if err := os.MkdirAll(targetPath, 0o750); err != nil {
				return fmt.Errorf("create directory %s: %w", cleaned, err)
			}
		case tar.TypeReg, 0:
			if hdr.Size < 0 {
				return fmt.Errorf("invalid negative file size for %q", hdr.Name)
			}
			if err := os.MkdirAll(filepath.Dir(targetPath), 0o750); err != nil {
				return fmt.Errorf("create parent directory for %s: %w", cleaned, err)
			}
			written, err := writeLimitedFile(targetPath, tr, maxExtractBytes-totalBytes)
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

func writeLimitedFile(path string, r io.Reader, remaining int64) (int64, error) {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o640)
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
