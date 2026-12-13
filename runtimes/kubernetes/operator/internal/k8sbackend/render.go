package k8sbackend

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
	"text/template"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/util/yaml"

	"github.com/moonrakeproject/moonrake/packages/core/oci"
	coreworkload "github.com/moonrakeproject/moonrake/packages/core/workload"
)

// RenderManifestFiles renders each Go-templated YAML file in manifestPaths from
// artifact's Kubernetes runtime bundle into unstructured Kubernetes objects.
func RenderManifestFiles(
	artifact *oci.CachedArtifact,
	manifestPaths []string,
	data map[string]any,
) ([]*unstructured.Unstructured, error) {
	if artifact == nil {
		return nil, fmt.Errorf("plugin artifact is nil")
	}
	var (
		objects    []*unstructured.Unstructured
		totalBytes int
	)
	for _, relPath := range manifestPaths {
		raw, err := artifact.ReadRuntimeFile(RuntimeName, relPath)
		if err != nil {
			return nil, fmt.Errorf("read kubernetes manifest %q: %w", relPath, err)
		}
		rendered, err := renderYAMLTemplate(relPath, string(raw), data)
		if err != nil {
			return nil, err
		}
		totalBytes += len(rendered)
		if totalBytes > MaxRenderedBytes {
			return nil, fmt.Errorf("rendered manifests exceed limit of %d bytes", MaxRenderedBytes)
		}
		objs, err := decodeYAMLDocuments(relPath, rendered)
		if err != nil {
			return nil, err
		}
		objects = append(objects, objs...)
		if len(objects) > MaxRenderedObjects {
			return nil, fmt.Errorf("rendered manifests exceed limit of %d objects", MaxRenderedObjects)
		}
	}
	return objects, nil
}

// RenderInlineManifests renders inline Go-templated YAML documents (used by
// Moonrake's built-in core-resource Kubernetes templates).
func RenderInlineManifests(name, rawYAML string, data map[string]any) ([]*unstructured.Unstructured, error) {
	rendered, err := renderYAMLTemplate(name, rawYAML, data)
	if err != nil {
		return nil, err
	}
	if len(rendered) > MaxRenderedBytes {
		return nil, fmt.Errorf("rendered manifests exceed limit of %d bytes", MaxRenderedBytes)
	}
	objs, err := decodeYAMLDocuments(name, rendered)
	if err != nil {
		return nil, err
	}
	if len(objs) > MaxRenderedObjects {
		return nil, fmt.Errorf("rendered manifests exceed limit of %d objects", MaxRenderedObjects)
	}
	return objs, nil
}

func renderYAMLTemplate(name, raw string, data map[string]any) ([]byte, error) {
	tmpl, err := template.New(name).Option("missingkey=zero").Funcs(coreworkload.TemplateFuncs()).Parse(raw)
	if err != nil {
		return nil, fmt.Errorf("parse manifest template %q: %w", name, err)
	}
	var buf bytes.Buffer
	if err := tmpl.Execute(&buf, data); err != nil {
		return nil, fmt.Errorf("execute manifest template %q: %w", name, err)
	}
	return buf.Bytes(), nil
}

func decodeYAMLDocuments(source string, raw []byte) ([]*unstructured.Unstructured, error) {
	dec := yaml.NewYAMLOrJSONDecoder(bytes.NewReader(raw), 4096)
	var out []*unstructured.Unstructured
	for {
		var rawDoc json.RawMessage
		err := dec.Decode(&rawDoc)
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, fmt.Errorf("decode yaml %q: %w", source, err)
		}
		trimmed := bytes.TrimSpace(rawDoc)
		if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
			continue
		}
		u := &unstructured.Unstructured{}
		if err := u.UnmarshalJSON(trimmed); err != nil {
			return nil, fmt.Errorf("decode yaml object %q: %w", source, err)
		}
		if strings.TrimSpace(u.GetKind()) == "" && strings.TrimSpace(u.GetAPIVersion()) == "" {
			continue
		}
		// Flatten v1 List objects if emitted by a template/chart.
		if u.GetKind() == "List" && (u.GetAPIVersion() == "v1" || u.GetAPIVersion() == "") {
			items, _, _ := unstructured.NestedSlice(u.Object, "items")
			for _, item := range items {
				im, ok := item.(map[string]any)
				if !ok || len(im) == 0 {
					continue
				}
				out = append(out, &unstructured.Unstructured{Object: im})
			}
			continue
		}
		out = append(out, u)
	}
	return out, nil
}
