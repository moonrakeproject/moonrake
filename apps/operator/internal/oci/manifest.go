// Package oci resolves, inspects, pulls, and caches Moonrake OCI 1.1 plugin
// artifacts.
package oci

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"

	v1alpha1 "github.com/moonrakeproject/moonrake/apps/operator/api/v1alpha1"
)

// OCI 1.1 media types and annotations for Moonrake plugin artifacts.
const (
	// MediaTypeManifest identifies the plugin manifest JSON config or layer.
	MediaTypeManifest = "application/vnd.moonrake.plugin.manifest.v1+json"
	// MediaTypeUI identifies the gzipped tar archive of the plugin ESM UI bundle.
	MediaTypeUI = "application/vnd.moonrake.plugin.ui.v1+tar+gzip"
	// MediaTypeComponentChart identifies a gzipped tar Helm chart for a single component type.
	MediaTypeComponentChart = "application/vnd.moonrake.plugin.component-chart.v1+tar+gzip"
	// MediaTypeMigrations identifies the gzipped tar archive of gojq settings migrations.
	MediaTypeMigrations = "application/vnd.moonrake.plugin.migrations.v1+tar+gzip"

	// AnnotationComponentType names the component type ID for a MediaTypeComponentChart layer.
	AnnotationComponentType = "dev.moonrake.component-type"

	// DefaultBackendPort is the default ConnectRPC backend port when omitted.
	DefaultBackendPort int32 = 8080
	// DefaultBackendHealthPath is the default HTTP health check path when omitted.
	DefaultBackendHealthPath = "/healthz"
)

// Manifest is the full parsed manifest.json embedded in a Moonrake plugin OCI
// 1.1 artifact.
type Manifest struct {
	Name             string                      `json:"name"`
	DisplayName      string                      `json:"displayName,omitempty"`
	Description      string                      `json:"description,omitempty"`
	Icon             string                      `json:"icon,omitempty"`
	Version          string                      `json:"version"`
	Homepage         string                      `json:"homepage,omitempty"`
	Repository       string                      `json:"repository,omitempty"`
	PluginAPIVersion string                      `json:"pluginApiVersion"`
	UIEntry          string                      `json:"uiEntry,omitempty"`
	ComponentTypes   []ComponentTypeManifest     `json:"componentTypes,omitempty"`
	Panels           []PanelManifest             `json:"panels,omitempty"`
	Actions          []ActionManifest            `json:"actions,omitempty"`
	Permissions      []v1alpha1.PluginPolicyRule `json:"permissions,omitempty"`
	Backend          *BackendManifest            `json:"backend,omitempty"`
}

// ComponentTypeManifest describes a component type contributed by a plugin.
type ComponentTypeManifest struct {
	ID             string           `json:"id"`
	DisplayName    string           `json:"displayName,omitempty"`
	Icon           string           `json:"icon,omitempty"`
	Description    string           `json:"description,omitempty"`
	SchemaVersion  int32            `json:"schemaVersion,omitempty"`
	SettingsSchema json.RawMessage  `json:"settingsSchema,omitempty"`
	Outputs        []OutputManifest `json:"outputs,omitempty"`
	Chart          string           `json:"chart,omitempty"`
}

// OutputManifest describes a single output published by a component type.
type OutputManifest struct {
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
	Sensitive   bool   `json:"sensitive,omitempty"`
	Source      string `json:"source,omitempty"`
}

// UnmarshalJSON accepts OutputManifest.source either as a shorthand string
// (e.g. "secret:my-pg:password", "service:my-pg:host", "template:...",
// "literal:...") or as a structured SDK object ({kind, name, key, path}).
func (o *OutputManifest) UnmarshalJSON(data []byte) error {
	var raw struct {
		Name        string          `json:"name"`
		Description string          `json:"description,omitempty"`
		Sensitive   bool            `json:"sensitive,omitempty"`
		Source      json.RawMessage `json:"source,omitempty"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	o.Name = raw.Name
	o.Description = raw.Description
	o.Sensitive = raw.Sensitive
	if len(raw.Source) == 0 || string(raw.Source) == "null" {
		o.Source = ""
		return nil
	}
	var str string
	if err := json.Unmarshal(raw.Source, &str); err == nil {
		o.Source = str
		return nil
	}
	var obj struct {
		Kind string `json:"kind"`
		Name string `json:"name"`
		Key  string `json:"key"`
		Path string `json:"path"`
	}
	if err := json.Unmarshal(raw.Source, &obj); err != nil {
		return fmt.Errorf("parse output %q source: %w", raw.Name, err)
	}
	switch obj.Kind {
	case "secret":
		o.Source = fmt.Sprintf("secret:%s:%s", obj.Name, obj.Key)
	case "service":
		key := obj.Key
		if key == "" {
			key = obj.Path
		}
		o.Source = fmt.Sprintf("service:%s:%s", obj.Name, key)
	case "value":
		val := obj.Path
		if val == "" {
			val = obj.Key
		}
		o.Source = "literal:" + val
	default:
		return fmt.Errorf("output %q has unsupported structured source kind %q", raw.Name, obj.Kind)
	}
	return nil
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
	ID             string                    `json:"id"`
	DisplayName    string                    `json:"displayName,omitempty"`
	Description    string                    `json:"description,omitempty"`
	ComponentTypes []string                  `json:"componentTypes,omitempty"`
	Role           v1alpha1.PluginActionRole `json:"role,omitempty"`
	Mutating       bool                      `json:"mutating,omitempty"`
	Streaming      bool                      `json:"streaming,omitempty"`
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

// StatusSummaries holds compact CRD status metadata derived from a Manifest so
// Plugin objects in etcd remain small.
type StatusSummaries struct {
	ComponentTypes      []v1alpha1.PluginComponentTypeSummary
	Panels              []v1alpha1.PluginPanelSummary
	Actions             []v1alpha1.PluginActionSummary
	DeclaredPermissions []v1alpha1.PluginPolicyRule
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

// Validate checks that required manifest fields are present and identifiers are
// well-formed and unique.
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

	seenComponentTypes := make(map[string]struct{}, len(m.ComponentTypes))
	for i, ct := range m.ComponentTypes {
		if !isSafeIdentifier(ct.ID) {
			return fmt.Errorf("plugin manifest componentTypes[%d] has invalid id %q", i, ct.ID)
		}
		if _, dup := seenComponentTypes[ct.ID]; dup {
			return fmt.Errorf("plugin manifest has duplicate componentType id %q", ct.ID)
		}
		seenComponentTypes[ct.ID] = struct{}{}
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

// ToStatusSummaries converts a full plugin Manifest into compact v1alpha1
// status summaries suitable for storing on Plugin.status.
func (m *Manifest) ToStatusSummaries() StatusSummaries {
	if m == nil {
		return StatusSummaries{}
	}

	var out StatusSummaries

	if len(m.ComponentTypes) > 0 {
		out.ComponentTypes = make([]v1alpha1.PluginComponentTypeSummary, 0, len(m.ComponentTypes))
		for _, ct := range m.ComponentTypes {
			summary := v1alpha1.PluginComponentTypeSummary{
				ID:            ct.ID,
				DisplayName:   ct.DisplayName,
				Icon:          ct.Icon,
				Description:   ct.Description,
				SchemaVersion: ct.SchemaVersion,
			}
			if len(ct.Outputs) > 0 {
				summary.Outputs = make([]v1alpha1.PluginOutputSummary, 0, len(ct.Outputs))
				for _, o := range ct.Outputs {
					summary.Outputs = append(summary.Outputs, v1alpha1.PluginOutputSummary{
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
		out.Panels = make([]v1alpha1.PluginPanelSummary, 0, len(m.Panels))
		for _, p := range m.Panels {
			out.Panels = append(out.Panels, v1alpha1.PluginPanelSummary{
				ID:             p.ID,
				Title:          p.Title,
				Icon:           p.Icon,
				ComponentTypes: slices.Clone(p.ComponentTypes),
			})
		}
	}

	if len(m.Actions) > 0 {
		out.Actions = make([]v1alpha1.PluginActionSummary, 0, len(m.Actions))
		for _, a := range m.Actions {
			out.Actions = append(out.Actions, v1alpha1.PluginActionSummary{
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

	if len(m.Permissions) > 0 {
		out.DeclaredPermissions = make([]v1alpha1.PluginPolicyRule, 0, len(m.Permissions))
		for _, rule := range m.Permissions {
			out.DeclaredPermissions = append(out.DeclaredPermissions, v1alpha1.PluginPolicyRule{
				APIGroups:     slices.Clone(rule.APIGroups),
				Resources:     slices.Clone(rule.Resources),
				Verbs:         slices.Clone(rule.Verbs),
				ResourceNames: slices.Clone(rule.ResourceNames),
			})
		}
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

// isSafeIdentifier validates identifiers used as filenames (such as component
// type chart names) to ensure they cannot escape the target directory.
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
