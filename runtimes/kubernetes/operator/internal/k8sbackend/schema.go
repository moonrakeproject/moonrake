// Package k8sbackend renders, validates, applies, prunes, and observes
// Kubernetes manifests, CRDs, and offline Helm charts for plugin-backed
// Moonrake components and Kubernetes core-resource providers.
package k8sbackend

import (
	"bytes"
	"encoding/json"
	"fmt"
	"slices"
	"strings"

	"k8s.io/apimachinery/pkg/runtime/schema"

	"github.com/moonrakeproject/moonrake/packages/core/oci"
)

const (
	// RuntimeName is the runtime identifier for Kubernetes backend configs.
	RuntimeName = "kubernetes"

	// TypeManifests renders Go-templated Kubernetes YAML files.
	TypeManifests = "manifests"
	// TypeHelm renders a vendored or local Helm chart offline.
	TypeHelm = "helm"
)

// ResourceRef identifies a Kubernetes API resource type (GVK) required by a
// manifest or Helm chart.
type ResourceRef struct {
	APIVersion string `json:"apiVersion"`
	Kind       string `json:"kind"`
}

// GVK converts r to a schema.GroupVersionKind.
func (r ResourceRef) GVK() (schema.GroupVersionKind, error) {
	gv, err := schema.ParseGroupVersion(strings.TrimSpace(r.APIVersion))
	if err != nil {
		return schema.GroupVersionKind{}, fmt.Errorf("parse apiVersion %q: %w", r.APIVersion, err)
	}
	kind := strings.TrimSpace(r.Kind)
	if kind == "" {
		return schema.GroupVersionKind{}, fmt.Errorf("kind is required for apiVersion %q", r.APIVersion)
	}
	return gv.WithKind(kind), nil
}

// String returns the canonical "group/version/Kind" (or "v1/Kind" for core) form.
func (r ResourceRef) String() string {
	return FormatGVK(r.APIVersion, r.Kind)
}

// FormatGVK returns a canonical string identifying a Kubernetes GVK.
func FormatGVK(apiVersion, kind string) string {
	return strings.TrimSpace(apiVersion) + "/" + strings.TrimSpace(kind)
}

// HelmConfig configures offline Helm chart rendering inside a Kubernetes
// provision block.
type HelmConfig struct {
	Chart       string         `json:"chart"`
	ReleaseName string         `json:"releaseName,omitempty"`
	Values      map[string]any `json:"values,omitempty"`
}

// Config is the typed schema stored in ProvisionSpec.Config when
// ProvisionSpec.Runtime == "kubernetes".
type Config struct {
	Type              string                            `json:"type"`
	Manifests         []string                          `json:"manifests,omitempty"`
	Helm              *HelmConfig                       `json:"helm,omitempty"`
	Secrets           map[string]oci.WorkloadSecretSpec `json:"secrets,omitempty"`
	RequiredResources []ResourceRef                     `json:"requiredResources,omitempty"`
	PodSelector       map[string]string                 `json:"podSelector,omitempty"`
}

// SecretOutputRef extracts an output value from a Secret in the Instance's namespace.
type SecretOutputRef struct {
	Name string `json:"name"`
	Key  string `json:"key"`
}

// ObjectFieldRef extracts an output value from an object in the Instance's namespace.
type ObjectFieldRef struct {
	APIVersion string `json:"apiVersion"`
	Kind       string `json:"kind"`
	Name       string `json:"name"`
	JSONPath   string `json:"jsonPath"`
}

// OutputRef is the typed schema stored in OutputManifest.Backends["kubernetes"].
type OutputRef struct {
	FromSecret *SecretOutputRef `json:"fromSecret,omitempty"`
	FromObject *ObjectFieldRef  `json:"fromObject,omitempty"`
}

// ParseConfig decodes and validates a Kubernetes backend provision config.
func ParseConfig(raw json.RawMessage) (*Config, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return nil, fmt.Errorf("kubernetes backend config is empty")
	}
	var cfg Config
	if err := json.Unmarshal(trimmed, &cfg); err != nil {
		return nil, fmt.Errorf("parse kubernetes backend config: %w", err)
	}
	if err := cfg.Validate(); err != nil {
		return nil, err
	}
	return &cfg, nil
}

// Validate checks that cfg is well-formed.
func (c *Config) Validate() error {
	if c == nil {
		return fmt.Errorf("kubernetes backend config is nil")
	}
	switch c.Type {
	case TypeManifests:
		if len(c.Manifests) == 0 {
			return fmt.Errorf("kubernetes backend config type %q requires non-empty manifests", TypeManifests)
		}
		for i, path := range c.Manifests {
			if strings.TrimSpace(path) == "" {
				return fmt.Errorf("kubernetes backend manifests[%d] must be non-empty", i)
			}
		}
	case TypeHelm:
		if c.Helm == nil || strings.TrimSpace(c.Helm.Chart) == "" {
			return fmt.Errorf("kubernetes backend config type %q requires helm.chart", TypeHelm)
		}
	default:
		return fmt.Errorf("unsupported kubernetes backend type %q (expected %q or %q)", c.Type, TypeManifests, TypeHelm)
	}

	for key, spec := range c.Secrets {
		if strings.TrimSpace(key) == "" {
			return fmt.Errorf("kubernetes backend secrets contains empty key")
		}
		switch spec.Generate {
		case oci.SecretGenerateAlphanumeric, oci.SecretGenerateHex, oci.SecretGenerateBase64:
		default:
			return fmt.Errorf("kubernetes backend secrets[%q] has unsupported generator %q", key, spec.Generate)
		}
	}

	for i, rr := range c.RequiredResources {
		if _, err := rr.GVK(); err != nil {
			return fmt.Errorf("kubernetes backend requiredResources[%d]: %w", i, err)
		}
	}
	return nil
}

// ParseOutputRef decodes and validates OutputManifest.Backends["kubernetes"].
func ParseOutputRef(raw json.RawMessage) (*OutputRef, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return nil, nil
	}
	var ref OutputRef
	if err := json.Unmarshal(trimmed, &ref); err != nil {
		return nil, fmt.Errorf("parse kubernetes output ref: %w", err)
	}
	count := 0
	if ref.FromSecret != nil {
		count++
		if strings.TrimSpace(ref.FromSecret.Name) == "" || strings.TrimSpace(ref.FromSecret.Key) == "" {
			return nil, fmt.Errorf("kubernetes output fromSecret requires non-empty name and key")
		}
	}
	if ref.FromObject != nil {
		count++
		if strings.TrimSpace(ref.FromObject.APIVersion) == "" ||
			strings.TrimSpace(ref.FromObject.Kind) == "" ||
			strings.TrimSpace(ref.FromObject.Name) == "" ||
			strings.TrimSpace(ref.FromObject.JSONPath) == "" {
			return nil, fmt.Errorf("kubernetes output fromObject requires apiVersion, kind, name, and jsonPath")
		}
	}
	if count != 1 {
		return nil, fmt.Errorf("kubernetes output ref must specify exactly one of fromSecret or fromObject")
	}
	return &ref, nil
}

// CollectRequiredCRDs returns the sorted unique list of non-default Kubernetes
// GVK strings declared across all Kubernetes provisions in manifest.
func CollectRequiredCRDs(manifest *oci.Manifest) ([]string, error) {
	if manifest == nil {
		return nil, nil
	}
	set := make(map[string]struct{})
	for i := range manifest.ComponentTypes {
		provs := manifest.ComponentTypes[i].EffectiveProvisions()
		for j := range provs {
			p := &provs[j]
			if p.Runtime != RuntimeName || len(p.Config) == 0 {
				continue
			}
			cfg, err := ParseConfig(p.Config)
			if err != nil {
				return nil, fmt.Errorf("componentType %q provision %q: %w", manifest.ComponentTypes[i].ID, p.EffectiveID(j), err)
			}
			for _, rr := range cfg.RequiredResources {
				gvk, err := rr.GVK()
				if err != nil {
					return nil, err
				}
				if IsDefaultAllowed(gvk) {
					continue
				}
				set[rr.String()] = struct{}{}
			}
		}
	}
	if len(set) == 0 {
		return nil, nil
	}
	out := make([]string, 0, len(set))
	for k := range set {
		out = append(out, k)
	}
	slices.Sort(out)
	return out, nil
}
