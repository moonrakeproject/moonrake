// Package oci resolves, inspects, pulls, and caches Moonrake OCI 1.1 plugin
// artifacts.
package oci

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"

	"github.com/moonrakeproject/moonrake/packages/core/spec"
)

// OCI 1.1 media types for Moonrake plugin artifacts.
const (
	// MediaTypeManifest identifies the plugin manifest JSON config or layer.
	MediaTypeManifest = "application/vnd.moonrake.plugin.manifest.v1+json"
	// MediaTypeUI identifies the gzipped tar archive of the plugin ESM UI bundle.
	MediaTypeUI = "application/vnd.moonrake.plugin.ui.v1+tar+gzip"
	// MediaTypeMigrations identifies the gzipped tar archive of gojq settings migrations.
	MediaTypeMigrations = "application/vnd.moonrake.plugin.migrations.v1+tar+gzip"
	// MediaTypeRuntimeBundle identifies an opaque gzipped tar archive of
	// runtime-specific assets (for example Kubernetes manifests or vendored Helm
	// charts). The target runtime name is carried in AnnotationRuntimeName.
	MediaTypeRuntimeBundle = "application/vnd.moonrake.plugin.runtime.v1+tar+gzip"

	// AnnotationRuntimeName identifies the target runtime for a MediaTypeRuntimeBundle layer.
	AnnotationRuntimeName = "org.moonrake.runtime"

	// DefaultBackendPort is the default ConnectRPC backend port when omitted.
	DefaultBackendPort int32 = 8080
	// DefaultBackendHealthPath is the default HTTP health check path when omitted.
	DefaultBackendHealthPath = "/healthz"
)

// Manifest is the full parsed manifest.json embedded in a Moonrake plugin OCI
// 1.1 artifact.
type Manifest struct {
	Name             string                  `json:"name"`
	DisplayName      string                  `json:"displayName,omitempty"`
	Description      string                  `json:"description,omitempty"`
	Icon             string                  `json:"icon,omitempty"`
	Version          string                  `json:"version"`
	Homepage         string                  `json:"homepage,omitempty"`
	Repository       string                  `json:"repository,omitempty"`
	PluginAPIVersion string                  `json:"pluginApiVersion"`
	UIEntry          string                  `json:"uiEntry,omitempty"`
	ComponentTypes   []ComponentTypeManifest `json:"componentTypes,omitempty"`
	Panels           []PanelManifest         `json:"panels,omitempty"`
	Actions          []ActionManifest        `json:"actions,omitempty"`
	Capabilities     []spec.PluginCapability `json:"capabilities,omitempty"`
	Backend          *BackendManifest        `json:"backend,omitempty"`
}

// ComponentTypeManifest describes a component type contributed by a plugin.
type ComponentTypeManifest struct {
	ID             string           `json:"id"`
	DisplayName    string           `json:"displayName,omitempty"`
	Icon           string           `json:"icon,omitempty"`
	Description    string           `json:"description,omitempty"`
	SchemaVersion  int32            `json:"schemaVersion,omitempty"`
	SettingsSchema json.RawMessage  `json:"settingsSchema,omitempty"`
	Workload       WorkloadSpec     `json:"workload,omitempty,omitzero"`
	Provisions     []ProvisionSpec  `json:"provisions,omitempty"`
	Outputs        []OutputManifest `json:"outputs,omitempty"`
}

// OutputManifest describes a single output published by a component type.
type OutputManifest struct {
	Name        string                     `json:"name"`
	Value       string                     `json:"value,omitempty"`
	Backends    map[string]json.RawMessage `json:"backends,omitempty"`
	Description string                     `json:"description,omitempty"`
	Sensitive   bool                       `json:"sensitive,omitempty"`
}

// PanelManifest describes a UI panel contributed by a plugin.
type PanelManifest struct {
	ID             string   `json:"id"`
	Title          string   `json:"title,omitempty"`
	Icon           string   `json:"icon,omitempty"`
	ComponentTypes []string `json:"componentTypes,omitempty"`
}

// ActionManifest describes a ConnectRPC action exposed by a plugin backend.
type ActionManifest struct {
	ID             string                `json:"id"`
	DisplayName    string                `json:"displayName,omitempty"`
	Description    string                `json:"description,omitempty"`
	ComponentTypes []string              `json:"componentTypes,omitempty"`
	Role           spec.PluginActionRole `json:"role,omitempty"`
	Mutating       bool                  `json:"mutating,omitempty"`
	Streaming      bool                  `json:"streaming,omitempty"`
}

// BackendManifest describes the optional ConnectRPC backend deployed by a plugin.
type BackendManifest struct {
	Image      string `json:"image"`
	Port       int32  `json:"port,omitempty"`
	HealthPath string `json:"healthPath,omitempty"`
}

// EffectivePort returns b.Port or DefaultBackendPort (8080) when omitted.
func (b *BackendManifest) EffectivePort() int32 {
	if b != nil && b.Port > 0 {
		return b.Port
	}
	return DefaultBackendPort
}

// EffectiveHealthPath returns b.HealthPath or DefaultBackendHealthPath ("/healthz") when omitted.
func (b *BackendManifest) EffectiveHealthPath() string {
	if b != nil && b.HealthPath != "" {
		return b.HealthPath
	}
	return DefaultBackendHealthPath
}

// StatusSummaries holds compact metadata summaries derived from a Manifest so
// persisted Plugin status objects remain small.
type StatusSummaries struct {
	ComponentTypes       []spec.PluginComponentTypeSummary
	Panels               []spec.PluginPanelSummary
	Actions              []spec.PluginActionSummary
	DeclaredCapabilities []spec.PluginCapability
}

// ParseManifest unmarshals and validates a plugin manifest JSON payload.
func ParseManifest(data []byte) (*Manifest, error) {
	var m Manifest
	if err := json.Unmarshal(data, &m); err != nil {
		return nil, fmt.Errorf("parse plugin manifest: %w", err)
	}
	if m.Backend != nil {
		if m.Backend.Port == 0 {
			m.Backend.Port = DefaultBackendPort
		}
		if m.Backend.HealthPath == "" {
			m.Backend.HealthPath = DefaultBackendHealthPath
		}
	}
	if err := m.Validate(); err != nil {
		return nil, err
	}
	return &m, nil
}

// IsValidCapability reports whether c is a supported Moonrake plugin capability.
func IsValidCapability(c spec.PluginCapability) bool {
	switch c {
	case spec.PluginCapabilityComponentRead,
		spec.PluginCapabilityComponentWrite,
		spec.PluginCapabilityJobsRun:
		return true
	default:
		return false
	}
}

// Validate checks that required manifest fields are present and identifiers,
// capabilities, and workload specs are well-formed and unique.
func (m *Manifest) Validate() error {
	if m == nil {
		return fmt.Errorf("plugin manifest is nil")
	}
	if strings.TrimSpace(m.Name) == "" {
		return fmt.Errorf("plugin manifest missing required field \"name\"")
	}
	if strings.TrimSpace(m.Version) == "" {
		return fmt.Errorf("plugin manifest missing required field \"version\"")
	}
	if strings.TrimSpace(m.PluginAPIVersion) == "" {
		return fmt.Errorf("plugin manifest missing required field \"pluginApiVersion\"")
	}

	seenCaps := make(map[spec.PluginCapability]struct{}, len(m.Capabilities))
	for i, c := range m.Capabilities {
		if !IsValidCapability(c) {
			return fmt.Errorf("plugin manifest capabilities[%d] has unsupported capability %q", i, c)
		}
		if _, dup := seenCaps[c]; dup {
			return fmt.Errorf("plugin manifest has duplicate capability %q", c)
		}
		seenCaps[c] = struct{}{}
	}

	seenComponentTypes := make(map[string]struct{}, len(m.ComponentTypes))
	for i, ct := range m.ComponentTypes {
		if !isSafeIdentifier(ct.ID) {
			return fmt.Errorf("plugin manifest componentTypes[%d] has invalid id %q", i, ct.ID)
		}
		if _, dup := seenComponentTypes[ct.ID]; dup {
			return fmt.Errorf("plugin manifest has duplicate componentType id %q", ct.ID)
		}
		seenComponentTypes[ct.ID] = struct{}{}

		if !ct.Workload.IsZero() && len(ct.Provisions) > 0 {
			return fmt.Errorf("plugin manifest componentTypes[%d] (%q) cannot set both \"workload\" and \"provisions\"", i, ct.ID)
		}
		if !ct.Workload.IsZero() {
			if err := ct.Workload.Validate(); err != nil {
				return fmt.Errorf("plugin manifest componentTypes[%d] (%q): %w", i, ct.ID, err)
			}
		}
		if len(ct.Provisions) > 0 {
			seenProvIDs := make(map[string]struct{}, len(ct.Provisions))
			for j := range ct.Provisions {
				if err := ct.Provisions[j].Validate(); err != nil {
					return fmt.Errorf("plugin manifest componentTypes[%d] (%q) provisions[%d]: %w", i, ct.ID, j, err)
				}
				effID := ct.Provisions[j].EffectiveID(j)
				if _, dup := seenProvIDs[effID]; dup {
					return fmt.Errorf("plugin manifest componentTypes[%d] (%q) has duplicate provision id %q", i, ct.ID, effID)
				}
				seenProvIDs[effID] = struct{}{}
			}
		}

		if err := validateOutputs(ct.Outputs); err != nil {
			return fmt.Errorf("plugin manifest componentTypes[%d] (%q): %w", i, ct.ID, err)
		}
	}

	seenPanels := make(map[string]struct{}, len(m.Panels))
	for i, p := range m.Panels {
		if strings.TrimSpace(p.ID) == "" {
			return fmt.Errorf("plugin manifest panels[%d] missing required field \"id\"", i)
		}
		if _, dup := seenPanels[p.ID]; dup {
			return fmt.Errorf("plugin manifest has duplicate panel id %q", p.ID)
		}
		seenPanels[p.ID] = struct{}{}
	}

	if len(m.Panels) > 0 && strings.TrimSpace(m.UIEntry) == "" {
		return fmt.Errorf("plugin manifest missing required field \"uiEntry\" when \"panels\" is non-empty")
	}
	if m.UIEntry != "" {
		if err := validateUIEntry(m.UIEntry); err != nil {
			return err
		}
	}

	seenActions := make(map[string]struct{}, len(m.Actions))
	for i, a := range m.Actions {
		if strings.TrimSpace(a.ID) == "" {
			return fmt.Errorf("plugin manifest actions[%d] missing required field \"id\"", i)
		}
		if _, dup := seenActions[a.ID]; dup {
			return fmt.Errorf("plugin manifest has duplicate action id %q", a.ID)
		}
		seenActions[a.ID] = struct{}{}
	}

	if m.Backend != nil {
		if strings.TrimSpace(m.Backend.Image) == "" {
			return fmt.Errorf("plugin manifest backend missing required field \"image\"")
		}
		if _, err := ValidateRef(m.Backend.Image); err != nil {
			return fmt.Errorf("plugin manifest backend.image: %w", err)
		}
		if m.Backend.Port < 0 || m.Backend.Port > 65535 {
			return fmt.Errorf("plugin manifest backend.port %d must be between 1 and 65535", m.Backend.Port)
		}
		if m.Backend.HealthPath != "" && (!strings.HasPrefix(m.Backend.HealthPath, "/") || strings.ContainsAny(m.Backend.HealthPath, " \t\r\n")) {
			return fmt.Errorf("plugin manifest backend.healthPath %q must start with '/' and contain no whitespace", m.Backend.HealthPath)
		}
	}

	return nil
}

// ToStatusSummaries converts a full plugin Manifest into compact canonical
// status summaries suitable for storing on Plugin.Status.
func (m *Manifest) ToStatusSummaries() StatusSummaries {
	if m == nil {
		return StatusSummaries{}
	}

	var out StatusSummaries

	if len(m.ComponentTypes) > 0 {
		out.ComponentTypes = make([]spec.PluginComponentTypeSummary, 0, len(m.ComponentTypes))
		for _, ct := range m.ComponentTypes {
			summary := spec.PluginComponentTypeSummary{
				ID:            ct.ID,
				DisplayName:   ct.DisplayName,
				Icon:          ct.Icon,
				Description:   ct.Description,
				SchemaVersion: ct.SchemaVersion,
			}
			provs := ct.EffectiveProvisions()
			if len(provs) > 0 {
				var portable bool
				runtimeSet := make(map[string]struct{})
				providers := make([]spec.PluginProviderSummary, 0, len(provs))
				for idx := range provs {
					p := &provs[idx]
					if p.Runtime == "" {
						portable = true
					} else {
						runtimeSet[p.Runtime] = struct{}{}
					}
					if p.Resource != nil && summary.CoreResource == "" {
						summary.CoreResource = p.Resource.Kind
					}
					providers = append(providers, spec.PluginProviderSummary{
						ID:          p.EffectiveID(idx),
						DisplayName: p.DisplayName,
						Description: p.Description,
						Runtime:     p.Runtime,
						Available:   p.Runtime == "",
					})
				}
				summary.Providers = providers
				if !portable && len(runtimeSet) > 0 {
					runtimes := make([]string, 0, len(runtimeSet))
					for rt := range runtimeSet {
						runtimes = append(runtimes, rt)
					}
					slices.Sort(runtimes)
					summary.SupportedRuntimes = runtimes
				}
			}
			if len(ct.Outputs) > 0 {
				summary.Outputs = make([]spec.PluginOutputSummary, 0, len(ct.Outputs))
				for _, o := range ct.Outputs {
					summary.Outputs = append(summary.Outputs, spec.PluginOutputSummary{
						Name:        o.Name,
						Description: o.Description,
						Sensitive:   o.Sensitive,
					})
				}
			}
			out.ComponentTypes = append(out.ComponentTypes, summary)
		}
	}

	if len(m.Panels) > 0 {
		out.Panels = make([]spec.PluginPanelSummary, 0, len(m.Panels))
		for _, p := range m.Panels {
			out.Panels = append(out.Panels, spec.PluginPanelSummary{
				ID:             p.ID,
				Title:          p.Title,
				Icon:           p.Icon,
				ComponentTypes: slices.Clone(p.ComponentTypes),
			})
		}
	}

	if len(m.Actions) > 0 {
		out.Actions = make([]spec.PluginActionSummary, 0, len(m.Actions))
		for _, a := range m.Actions {
			out.Actions = append(out.Actions, spec.PluginActionSummary{
				ID:             a.ID,
				DisplayName:    a.DisplayName,
				Description:    a.Description,
				ComponentTypes: slices.Clone(a.ComponentTypes),
				Role:           a.Role,
				Mutating:       a.Mutating,
				Streaming:      a.Streaming,
			})
		}
	}

	if len(m.Capabilities) > 0 {
		out.DeclaredCapabilities = slices.Clone(m.Capabilities)
	}

	return out
}

// validateUIEntry ensures uiEntry is a safe relative path inside the UI bundle.
func validateUIEntry(entry string) error {
	if strings.TrimSpace(entry) == "" || strings.TrimSpace(entry) != entry {
		return fmt.Errorf("%w: invalid uiEntry %q", ErrPathTraversal, entry)
	}
	cleaned, err := cleanArchivePath(entry)
	if err != nil {
		return fmt.Errorf("invalid uiEntry %q: %w", entry, err)
	}
	if cleaned == "." {
		return fmt.Errorf("%w: uiEntry %q must name a file", ErrPathTraversal, entry)
	}
	return nil
}

// isSafeIdentifier validates component type identifiers.
func isSafeIdentifier(id string) bool {
	if id == "" || len(id) > 128 {
		return false
	}
	for i := 0; i < len(id); i++ {
		c := id[i]
		isAlpha := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
		isDigit := c >= '0' && c <= '9'
		isPunct := c == '-' || c == '_'
		if !isAlpha && !isDigit && !isPunct {
			return false
		}
	}
	return true
}
