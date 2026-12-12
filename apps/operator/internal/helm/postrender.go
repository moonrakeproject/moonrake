package helm

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"maps"

	"helm.sh/helm/v3/pkg/postrender"
	utilyaml "k8s.io/apimachinery/pkg/util/yaml"
	sigsyaml "sigs.k8s.io/yaml"
)

// LabelPostRenderer injects Moonrake labels onto every Kubernetes manifest
// rendered by Helm, including Pod templates when present.
type LabelPostRenderer struct {
	labels map[string]string
}

var _ postrender.PostRenderer = (*LabelPostRenderer)(nil)

// NewLabelPostRenderer creates a post-renderer that stamps labels onto rendered
// Kubernetes manifests.
func NewLabelPostRenderer(labels map[string]string) *LabelPostRenderer {
	return &LabelPostRenderer{labels: maps.Clone(labels)}
}

// Run decodes each YAML document in renderedManifests, adds configured labels
// to metadata.labels (and spec.template.metadata.labels for workload templates),
// and re-encodes them as a multi-document YAML stream.
func (p *LabelPostRenderer) Run(renderedManifests *bytes.Buffer) (*bytes.Buffer, error) {
	if renderedManifests == nil || renderedManifests.Len() == 0 || len(p.labels) == 0 {
		out := bytes.NewBuffer(nil)
		if renderedManifests != nil {
			out.Write(renderedManifests.Bytes())
		}
		return out, nil
	}

	dec := utilyaml.NewYAMLOrJSONDecoder(bytes.NewReader(renderedManifests.Bytes()), 4096)
	var out bytes.Buffer
	docCount := 0

	for {
		var obj map[string]any
		err := dec.Decode(&obj)
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, fmt.Errorf("decode rendered manifest: %w", err)
		}
		if len(obj) == 0 {
			continue
		}

		injectLabels(obj, p.labels)

		raw, err := sigsyaml.Marshal(obj)
		if err != nil {
			return nil, fmt.Errorf("marshal post-rendered manifest: %w", err)
		}
		if docCount > 0 {
			out.WriteString("---\n")
		}
		out.Write(raw)
		docCount++
	}

	return &out, nil
}

func injectLabels(obj map[string]any, labels map[string]string) {
	metaMap := ensureMap(obj, "metadata")
	labelMap := ensureMap(metaMap, "labels")
	for k, v := range labels {
		labelMap[k] = v
	}

	// Also stamp Pod template labels on standard workload specs without touching
	// immutable spec.selector.matchLabels or overwriting chart-defined template labels.
	spec, ok := obj["spec"].(map[string]any)
	if !ok {
		return
	}
	tmpl, ok := spec["template"].(map[string]any)
	if !ok {
		return
	}
	tmplMeta := ensureMap(tmpl, "metadata")
	tmplLabels := ensureMap(tmplMeta, "labels")
	for k, v := range labels {
		if _, exists := tmplLabels[k]; !exists {
			tmplLabels[k] = v
		}
	}
}

func ensureMap(parent map[string]any, key string) map[string]any {
	if existing, ok := parent[key].(map[string]any); ok && existing != nil {
		return existing
	}
	m := map[string]any{}
	parent[key] = m
	return m
}
