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
	// MediaTypeBackendChart identifies the gzipped tar Helm chart for the plugin backend.
	MediaTypeBackendChart = "application/vnd.moonrake.plugin.backend-chart.v1+tar+gzip"
	// MediaTypeServiceChart identifies a gzipped tar Helm chart for a single service type.
	MediaTypeServiceChart = "application/vnd.moonrake.plugin.chart.v1+tar+gzip"
	// MediaTypeMigrations identifies the gzipped tar archive of settings migrations.
	MediaTypeMigrations = "application/vnd.moonrake.plugin.migrations.v1+tar+gzip"

	// AnnotationServiceType names the service type ID for a MediaTypeServiceChart layer.
	AnnotationServiceType = "dev.moonrake.service-type"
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
	ServiceTypes     []ServiceTypeManifest       `json:"serviceTypes,omitempty"`
	Panels           []PanelManifest             `json:"panels,omitempty"`
	Actions          []ActionManifest            `json:"actions,omitempty"`
	Permissions      []v1alpha1.PluginPolicyRule `json:"permissions,omitempty"`
	Backend          *BackendManifest            `json:"backend,omitempty"`
}

// ServiceTypeManifest describes a service type contributed by a plugin.
type ServiceTypeManifest struct {
	ID             string           `json:"id"`
	DisplayName    string           `json:"displayName,omitempty"`
	Icon           string           `json:"icon,omitempty"`
	Description    string           `json:"description,omitempty"`
	SchemaVersion  int32            `json:"schemaVersion,omitempty"`
	SettingsSchema json.RawMessage  `json:"settingsSchema,omitempty"`
	Outputs        []OutputManifest `json:"outputs,omitempty"`
	Chart          string           `json:"chart,omitempty"`
}

// OutputManifest describes a single output published by a service type.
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
	ServiceTypes   []string `json:"serviceTypes,omitempty"`
	Entrypoint     string   `json:"entrypoint,omitempty"`
	RequiredAction string   `json:"requiredAction,omitempty"`
}

// ActionManifest describes a ConnectRPC action exposed by a plugin backend.
type ActionManifest struct {
	ID           string                    `json:"id"`
	DisplayName  string                    `json:"displayName,omitempty"`
	Description  string                    `json:"description,omitempty"`
	ServiceTypes []string                  `json:"serviceTypes,omitempty"`
	Role         v1alpha1.PluginActionRole `json:"role,omitempty"`
	Mutating     bool                      `json:"mutating,omitempty"`
	Streaming    bool                      `json:"streaming,omitempty"`
}

// BackendManifest describes the optional ConnectRPC backend deployed by a plugin.
type BackendManifest struct {
	Port       int32  `json:"port,omitempty"`
	HealthPath string `json:"healthPath,omitempty"`
}

// StatusSummaries holds compact CRD status metadata derived from a Manifest so
// Plugin objects in etcd remain small.
type StatusSummaries struct {
	ServiceTypes        []v1alpha1.PluginServiceTypeSummary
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

	seenServiceTypes := make(map[string]struct{}, len(m.ServiceTypes))
	for i, st := range m.ServiceTypes {
		if !isSafeIdentifier(st.ID) {
			return fmt.Errorf("plugin manifest serviceTypes[%d] has invalid id %q", i, st.ID)
		}
		if _, dup := seenServiceTypes[st.ID]; dup {
			return fmt.Errorf("plugin manifest has duplicate serviceType id %q", st.ID)
		}
		seenServiceTypes[st.ID] = struct{}{}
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

	return nil
}

// ToStatusSummaries converts a full plugin Manifest into compact v1alpha1
// status summaries suitable for storing on Plugin.status.
func (m *Manifest) ToStatusSummaries() StatusSummaries {
	if m == nil {
		return StatusSummaries{}
	}

	var out StatusSummaries

	if len(m.ServiceTypes) > 0 {
		out.ServiceTypes = make([]v1alpha1.PluginServiceTypeSummary, 0, len(m.ServiceTypes))
		for _, st := range m.ServiceTypes {
			summary := v1alpha1.PluginServiceTypeSummary{
				ID:            st.ID,
				DisplayName:   st.DisplayName,
				Icon:          st.Icon,
				Description:   st.Description,
				SchemaVersion: st.SchemaVersion,
			}
			if len(st.Outputs) > 0 {
				summary.Outputs = make([]v1alpha1.PluginOutputSummary, 0, len(st.Outputs))
				for _, o := range st.Outputs {
					summary.Outputs = append(summary.Outputs, v1alpha1.PluginOutputSummary{
						Name:        o.Name,
						Description: o.Description,
						Sensitive:   o.Sensitive,
					})
				}
			}
			out.ServiceTypes = append(out.ServiceTypes, summary)
		}
	}

	if len(m.Panels) > 0 {
		out.Panels = make([]v1alpha1.PluginPanelSummary, 0, len(m.Panels))
		for _, p := range m.Panels {
			out.Panels = append(out.Panels, v1alpha1.PluginPanelSummary{
				ID:             p.ID,
				Title:          p.Title,
				Icon:           p.Icon,
				ServiceTypes:   slices.Clone(p.ServiceTypes),
				Entrypoint:     p.Entrypoint,
				RequiredAction: p.RequiredAction,
			})
		}
	}

	if len(m.Actions) > 0 {
		out.Actions = make([]v1alpha1.PluginActionSummary, 0, len(m.Actions))
		for _, a := range m.Actions {
			out.Actions = append(out.Actions, v1alpha1.PluginActionSummary{
				ID:           a.ID,
				DisplayName:  a.DisplayName,
				Description:  a.Description,
				ServiceTypes: slices.Clone(a.ServiceTypes),
				Role:         a.Role,
				Mutating:     a.Mutating,
				Streaming:    a.Streaming,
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

// isSafeIdentifier validates identifiers used as filenames (such as service type
// chart names) to ensure they cannot escape the target directory.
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
