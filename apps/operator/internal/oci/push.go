package oci

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"slices"

	"github.com/google/go-containerregistry/pkg/name"
	v1 "github.com/google/go-containerregistry/pkg/v1"
	"github.com/google/go-containerregistry/pkg/v1/remote"
	"github.com/google/go-containerregistry/pkg/v1/static"
	"github.com/google/go-containerregistry/pkg/v1/types"
)

// ArtifactInput describes the contents of a Moonrake OCI 1.1 plugin artifact
// to assemble and push to a registry.
type ArtifactInput struct {
	// Manifest is marshaled to JSON as the OCI 1.1 artifact config blob
	// (application/vnd.moonrake.plugin.manifest.v1+json).
	Manifest *Manifest

	// RawManifest, if non-empty, is pushed verbatim instead of marshaling
	// Manifest.
	RawManifest []byte

	// UI is an optional tar.gz archive of the ESM UI bundle.
	UI []byte

	// BackendChart is an optional tar.gz Helm chart for the plugin backend.
	BackendChart []byte

	// ServiceCharts maps service type ID to its tar.gz Helm chart bytes.
	ServiceCharts map[string][]byte

	// Migrations is an optional tar.gz archive of settings migrations.
	Migrations []byte
}

// PushOptions configures Push.
type PushOptions struct {
	// Insecure allows pushing over plain HTTP (for tests and local registries).
	Insecure bool

	// PullSecret is optional kubernetes.io/dockerconfigjson credential bytes.
	PullSecret []byte

	// Transport optionally overrides the HTTP transport used for registry calls.
	Transport http.RoundTripper
}

// Push assembles an OCI 1.1 plugin artifact from artifact, pushes it to ref,
// and returns the immutable manifest digest (sha256:...).
func Push(ctx context.Context, ref string, artifact ArtifactInput, opts PushOptions) (string, error) {
	var nameOpts []name.Option
	if opts.Insecure {
		nameOpts = append(nameOpts, name.Insecure)
	}

	parsedRef, err := name.ParseReference(ref, nameOpts...)
	if err != nil {
		return "", fmt.Errorf("parse push ref %q: %w", ref, err)
	}

	img, err := buildArtifactImage(artifact)
	if err != nil {
		return "", err
	}

	kc, err := keychainFromDockerConfig(ctx, opts.PullSecret)
	if err != nil {
		return "", err
	}

	remoteOpts := []remote.Option{
		remote.WithContext(ctx),
		remote.WithAuthFromKeychain(kc),
	}
	if opts.Transport != nil {
		remoteOpts = append(remoteOpts, remote.WithTransport(opts.Transport))
	}

	if err := remote.Write(parsedRef, img, remoteOpts...); err != nil {
		return "", fmt.Errorf("push artifact %s: %w", parsedRef, err)
	}

	digest, err := img.Digest()
	if err != nil {
		return "", fmt.Errorf("compute digest for %s: %w", parsedRef, err)
	}
	return digest.String(), nil
}

// BuildTarGz creates a deterministic gzipped tar archive containing the
// provided path -> content entries.
func BuildTarGz(files map[string][]byte) ([]byte, error) {
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)

	names := make([]string, 0, len(files))
	for k := range files {
		names = append(names, k)
	}
	slices.Sort(names)

	for _, fileName := range names {
		content := files[fileName]
		hdr := &tar.Header{
			Name:     fileName,
			Mode:     0o644,
			Size:     int64(len(content)),
			Typeflag: tar.TypeReg,
		}
		if err := tw.WriteHeader(hdr); err != nil {
			return nil, fmt.Errorf("write tar header %q: %w", fileName, err)
		}
		if _, err := tw.Write(content); err != nil {
			return nil, fmt.Errorf("write tar entry %q: %w", fileName, err)
		}
	}

	if err := tw.Close(); err != nil {
		return nil, fmt.Errorf("close tar writer: %w", err)
	}
	if err := gz.Close(); err != nil {
		return nil, fmt.Errorf("close gzip writer: %w", err)
	}

	return buf.Bytes(), nil
}

type ociArtifactImage struct {
	configBytes []byte
	configHash  v1.Hash
	layers      []v1.Layer
	manifest    *v1.Manifest
	rawManifest []byte
	digest      v1.Hash
}

func buildArtifactImage(artifact ArtifactInput) (v1.Image, error) {
	configBytes := artifact.RawManifest
	if len(configBytes) == 0 {
		if artifact.Manifest == nil {
			return nil, fmt.Errorf("artifact requires Manifest or RawManifest")
		}
		var err error
		configBytes, err = json.Marshal(artifact.Manifest)
		if err != nil {
			return nil, fmt.Errorf("marshal plugin manifest: %w", err)
		}
	}

	configHash := sha256Hash(configBytes)
	var (
		layers      []v1.Layer
		descriptors []v1.Descriptor
	)

	appendLayer := func(data []byte, mt types.MediaType, annotations map[string]string) error {
		layer := static.NewLayer(data, mt)
		h, err := layer.Digest()
		if err != nil {
			return err
		}
		sz, err := layer.Size()
		if err != nil {
			return err
		}
		layers = append(layers, layer)
		descriptors = append(descriptors, v1.Descriptor{
			MediaType:   mt,
			Size:        sz,
			Digest:      h,
			Annotations: annotations,
		})
		return nil
	}

	if len(artifact.UI) > 0 {
		if err := appendLayer(artifact.UI, MediaTypeUI, nil); err != nil {
			return nil, fmt.Errorf("add UI layer: %w", err)
		}
	}

	if len(artifact.BackendChart) > 0 {
		if err := appendLayer(artifact.BackendChart, MediaTypeBackendChart, nil); err != nil {
			return nil, fmt.Errorf("add backend chart layer: %w", err)
		}
	}

	if len(artifact.ServiceCharts) > 0 {
		serviceTypes := make([]string, 0, len(artifact.ServiceCharts))
		for st := range artifact.ServiceCharts {
			serviceTypes = append(serviceTypes, st)
		}
		slices.Sort(serviceTypes)

		for _, st := range serviceTypes {
			err := appendLayer(
				artifact.ServiceCharts[st],
				MediaTypeServiceChart,
				map[string]string{AnnotationServiceType: st},
			)
			if err != nil {
				return nil, fmt.Errorf("add service chart layer %q: %w", st, err)
			}
		}
	}

	if len(artifact.Migrations) > 0 {
		if err := appendLayer(artifact.Migrations, MediaTypeMigrations, nil); err != nil {
			return nil, fmt.Errorf("add migrations layer: %w", err)
		}
	}

	manifest := &v1.Manifest{
		SchemaVersion: 2,
		MediaType:     types.OCIManifestSchema1,
		Config: v1.Descriptor{
			MediaType: MediaTypeManifest,
			Size:      int64(len(configBytes)),
			Digest:    configHash,
		},
		Layers: descriptors,
	}

	rawManifest, err := json.Marshal(manifest)
	if err != nil {
		return nil, fmt.Errorf("marshal OCI manifest: %w", err)
	}

	return &ociArtifactImage{
		configBytes: configBytes,
		configHash:  configHash,
		layers:      layers,
		manifest:    manifest,
		rawManifest: rawManifest,
		digest:      sha256Hash(rawManifest),
	}, nil
}

func sha256Hash(b []byte) v1.Hash {
	sum := sha256.Sum256(b)
	return v1.Hash{
		Algorithm: "sha256",
		Hex:       hex.EncodeToString(sum[:]),
	}
}

func (i *ociArtifactImage) Layers() ([]v1.Layer, error) {
	return i.layers, nil
}

func (i *ociArtifactImage) MediaType() (types.MediaType, error) {
	return types.OCIManifestSchema1, nil
}

func (i *ociArtifactImage) Size() (int64, error) {
	return int64(len(i.rawManifest)), nil
}

func (i *ociArtifactImage) ConfigName() (v1.Hash, error) {
	return i.configHash, nil
}

func (i *ociArtifactImage) ConfigFile() (*v1.ConfigFile, error) {
	return &v1.ConfigFile{}, nil
}

func (i *ociArtifactImage) RawConfigFile() ([]byte, error) {
	return i.configBytes, nil
}

func (i *ociArtifactImage) Digest() (v1.Hash, error) {
	return i.digest, nil
}

func (i *ociArtifactImage) Manifest() (*v1.Manifest, error) {
	return i.manifest.DeepCopy(), nil
}

func (i *ociArtifactImage) RawManifest() ([]byte, error) {
	return i.rawManifest, nil
}

func (i *ociArtifactImage) LayerByDigest(h v1.Hash) (v1.Layer, error) {
	for _, l := range i.layers {
		d, err := l.Digest()
		if err == nil && d == h {
			return l, nil
		}
	}
	return nil, fmt.Errorf("layer %s not found", h)
}

func (i *ociArtifactImage) LayerByDiffID(h v1.Hash) (v1.Layer, error) {
	for _, l := range i.layers {
		d, err := l.DiffID()
		if err == nil && d == h {
			return l, nil
		}
	}
	return nil, fmt.Errorf("layer diffID %s not found", h)
}
