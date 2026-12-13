package oci

import (
	"bytes"
	"encoding/json"
	"fmt"
	"strings"
)

// Core semantic resource kinds supported by Moonrake runtimes.
const (
	CoreResourceDatabase      = "database"
	CoreResourceKV            = "kv"
	CoreResourceObjectStorage = "object-storage"
)

// Supported database engines for CoreResourceDatabase.
const (
	DatabaseEnginePostgres = "postgres"
)

// CoreResourceSpec declaratively describes a semantic core resource that each
// Moonrake runtime implements natively (or via runtime-configured templates).
type CoreResourceSpec struct {
	Kind          string                     `json:"kind"`
	Database      *DatabaseResourceSpec      `json:"database,omitempty"`
	KV            *KVResourceSpec            `json:"kv,omitempty"`
	ObjectStorage *ObjectStorageResourceSpec `json:"objectStorage,omitempty"`
}

// DatabaseResourceSpec configures a core managed database resource.
type DatabaseResourceSpec struct {
	Engine         string      `json:"engine"`
	Version        string      `json:"version,omitempty"`
	Database       string      `json:"database,omitempty"`
	Username       string      `json:"username,omitempty"`
	StorageSize    string      `json:"storageSize,omitempty"`
	CPU            string      `json:"cpu,omitempty"`
	Memory         string      `json:"memory,omitempty"`
	MaxConnections StringOrInt `json:"maxConnections,omitempty"`
	SharedBuffers  string      `json:"sharedBuffers,omitempty"`
}

// KVResourceSpec configures a core RESP-compatible key-value / cache resource.
type KVResourceSpec struct {
	Version         string      `json:"version,omitempty"`
	MemoryMb        StringOrInt `json:"memoryMb,omitempty"`
	MaxmemoryPolicy string      `json:"maxmemoryPolicy,omitempty"`
	Persistence     string      `json:"persistence,omitempty"`
	StorageSize     string      `json:"storageSize,omitempty"`
}

// ObjectStorageResourceSpec configures a core S3-compatible object storage resource.
type ObjectStorageResourceSpec struct {
	Version           string      `json:"version,omitempty"`
	StorageSize       string      `json:"storageSize,omitempty"`
	Region            string      `json:"region,omitempty"`
	PublicDomain      string      `json:"publicDomain,omitempty"`
	Port              StringOrInt `json:"port,omitempty"`
	VolumeSizeLimitMb StringOrInt `json:"volumeSizeLimitMb,omitempty"`
}

// Validate checks that r specifies a supported core resource kind and its
// matching typed configuration block.
func (r *CoreResourceSpec) Validate() error {
	if r == nil {
		return fmt.Errorf("resource is required")
	}
	switch r.Kind {
	case CoreResourceDatabase:
		if r.Database == nil {
			return fmt.Errorf("resource.database is required when resource.kind is %q", CoreResourceDatabase)
		}
		if r.KV != nil || r.ObjectStorage != nil {
			return fmt.Errorf("resource with kind %q must only set resource.database", CoreResourceDatabase)
		}
		if r.Database.Engine != DatabaseEnginePostgres {
			return fmt.Errorf("resource.database.engine %q is unsupported (supported: %q)", r.Database.Engine, DatabaseEnginePostgres)
		}
		return nil
	case CoreResourceKV:
		if r.KV == nil {
			return fmt.Errorf("resource.kv is required when resource.kind is %q", CoreResourceKV)
		}
		if r.Database != nil || r.ObjectStorage != nil {
			return fmt.Errorf("resource with kind %q must only set resource.kv", CoreResourceKV)
		}
		return nil
	case CoreResourceObjectStorage:
		if r.ObjectStorage == nil {
			return fmt.Errorf("resource.objectStorage is required when resource.kind is %q", CoreResourceObjectStorage)
		}
		if r.Database != nil || r.KV != nil {
			return fmt.Errorf("resource with kind %q must only set resource.objectStorage", CoreResourceObjectStorage)
		}
		return nil
	default:
		return fmt.Errorf("unsupported core resource kind %q", r.Kind)
	}
}

// ProvisionSpec describes one ordered provisioning option for a component type:
// either a portable WorkloadSpec, a portable CoreResourceSpec, or an opaque
// runtime-specific Config block interpreted exclusively by the named Runtime.
type ProvisionSpec struct {
	ID             string            `json:"id,omitempty"`
	DisplayName    string            `json:"displayName,omitempty"`
	Description    string            `json:"description,omitempty"`
	Runtime        string            `json:"runtime,omitempty"`
	Workload       *WorkloadSpec     `json:"workload,omitempty"`
	Resource       *CoreResourceSpec `json:"resource,omitempty"`
	Config         json.RawMessage   `json:"config,omitempty"`
	SettingsSchema json.RawMessage   `json:"settingsSchema,omitempty"`
	Outputs        []OutputManifest  `json:"outputs,omitempty"`
}

// EffectiveID returns a stable identifier for p within its component type.
func (p *ProvisionSpec) EffectiveID(index int) string {
	if p != nil && strings.TrimSpace(p.ID) != "" {
		return p.ID
	}
	if p == nil {
		return fmt.Sprintf("provider-%d", index)
	}
	if p.Runtime != "" {
		if index == 0 {
			return p.Runtime
		}
		return fmt.Sprintf("%s-%d", p.Runtime, index)
	}
	if p.Resource != nil && p.Resource.Kind != "" {
		return p.Resource.Kind
	}
	if p.Workload != nil {
		return "workload"
	}
	return fmt.Sprintf("provider-%d", index)
}

// Validate checks that p sets exactly one provisioning mode and that its fields
// are well-formed.
func (p *ProvisionSpec) Validate() error {
	if p == nil {
		return fmt.Errorf("provision entry is nil")
	}
	if p.ID != "" && !isSafeIdentifier(p.ID) {
		return fmt.Errorf("provision has invalid id %q", p.ID)
	}
	if p.Runtime != "" && !isSafeRuntimeName(p.Runtime) {
		return fmt.Errorf("provision has invalid runtime %q", p.Runtime)
	}

	hasWorkload := p.Workload != nil && !p.Workload.IsZero()
	hasResource := p.Resource != nil
	trimmedConfig := bytes.TrimSpace(p.Config)
	hasConfig := len(trimmedConfig) > 0 && !bytes.Equal(trimmedConfig, []byte("null"))

	modes := 0
	if hasWorkload {
		modes++
	}
	if hasResource {
		modes++
	}
	if hasConfig {
		modes++
	}
	if modes != 1 {
		return fmt.Errorf("provision must specify exactly one of workload, resource, or runtime config")
	}

	if hasWorkload {
		if p.Runtime != "" {
			return fmt.Errorf("portable workload provision must not set runtime %q", p.Runtime)
		}
		if err := p.Workload.Validate(); err != nil {
			return err
		}
	}
	if hasResource {
		if p.Runtime != "" {
			return fmt.Errorf("portable core resource provision must not set runtime %q", p.Runtime)
		}
		if err := p.Resource.Validate(); err != nil {
			return err
		}
	}
	if hasConfig {
		if p.Runtime == "" {
			return fmt.Errorf("runtime config provision requires non-empty \"runtime\"")
		}
		if err := validateJSONObject(trimmedConfig, "provision.config"); err != nil {
			return err
		}
	}

	if trimmedSchema := bytes.TrimSpace(p.SettingsSchema); len(trimmedSchema) > 0 && !bytes.Equal(trimmedSchema, []byte("null")) {
		if err := validateJSONObject(trimmedSchema, "provision.settingsSchema"); err != nil {
			return err
		}
	}

	if err := validateOutputs(p.Outputs); err != nil {
		return err
	}
	return nil
}

// EffectiveProvisions returns ct.Provisions when populated, or a single
// synthetic ProvisionSpec wrapping legacy ct.Workload when non-zero.
func (ct *ComponentTypeManifest) EffectiveProvisions() []ProvisionSpec {
	if ct == nil {
		return nil
	}
	if len(ct.Provisions) > 0 {
		return ct.Provisions
	}
	if !ct.Workload.IsZero() {
		w := ct.Workload
		return []ProvisionSpec{{
			ID:       "workload",
			Workload: &w,
		}}
	}
	return nil
}

// EffectiveSettingsSchema returns the JSON Schema for the named providerID
// when that provision declares its own SettingsSchema, falling back to ct.SettingsSchema.
func (ct *ComponentTypeManifest) EffectiveSettingsSchema(providerID string) json.RawMessage {
	if ct == nil {
		return nil
	}
	providerID = strings.TrimSpace(providerID)
	if providerID != "" {
		for i := range ct.Provisions {
			if ct.Provisions[i].EffectiveID(i) == providerID {
				return ct.SettingsSchemaForProvision(&ct.Provisions[i])
			}
		}
	}
	return ct.SettingsSchema
}

// SettingsSchemaForProvision returns prov.SettingsSchema when set, else ct.SettingsSchema.
func (ct *ComponentTypeManifest) SettingsSchemaForProvision(prov *ProvisionSpec) json.RawMessage {
	if ct == nil {
		return nil
	}
	if prov != nil {
		trimmed := bytes.TrimSpace(prov.SettingsSchema)
		if len(trimmed) > 0 && !bytes.Equal(trimmed, []byte("null")) {
			return prov.SettingsSchema
		}
	}
	return ct.SettingsSchema
}

// EffectiveOutputs merges optional per-provider output overrides over the
// component type's base Outputs while preserving deterministic declaration order.
func (ct *ComponentTypeManifest) EffectiveOutputs(prov *ProvisionSpec) []OutputManifest {
	if ct == nil {
		return nil
	}
	if prov == nil || len(prov.Outputs) == 0 {
		out := make([]OutputManifest, len(ct.Outputs))
		copy(out, ct.Outputs)
		return out
	}

	overrides := make(map[string]OutputManifest, len(prov.Outputs))
	for _, o := range prov.Outputs {
		overrides[o.Name] = o
	}

	out := make([]OutputManifest, 0, len(ct.Outputs)+len(prov.Outputs))
	seen := make(map[string]struct{}, len(ct.Outputs)+len(prov.Outputs))
	for _, base := range ct.Outputs {
		if ov, ok := overrides[base.Name]; ok {
			merged := ov
			if merged.Description == "" {
				merged.Description = base.Description
			}
			merged.Sensitive = merged.Sensitive || base.Sensitive
			out = append(out, merged)
		} else {
			out = append(out, base)
		}
		seen[base.Name] = struct{}{}
	}
	for _, extra := range prov.Outputs {
		if _, exists := seen[extra.Name]; !exists {
			out = append(out, extra)
		}
	}
	return out
}

func validateOutputs(outputs []OutputManifest) error {
	seen := make(map[string]struct{}, len(outputs))
	for j, o := range outputs {
		if strings.TrimSpace(o.Name) == "" {
			return fmt.Errorf("outputs[%d] missing required field \"name\"", j)
		}
		if _, dup := seen[o.Name]; dup {
			return fmt.Errorf("duplicate output name %q", o.Name)
		}
		seen[o.Name] = struct{}{}

		for runtimeName, raw := range o.Backends {
			if !isSafeRuntimeName(runtimeName) {
				return fmt.Errorf("output %q has invalid backend runtime %q", o.Name, runtimeName)
			}
			if err := validateJSONObject(raw, fmt.Sprintf("output %q backend %q", o.Name, runtimeName)); err != nil {
				return err
			}
		}
	}
	return nil
}

func validateJSONObject(raw []byte, label string) error {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return fmt.Errorf("%s must be a JSON object", label)
	}
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &obj); err != nil {
		return fmt.Errorf("%s is not valid JSON object: %w", label, err)
	}
	return nil
}

// isSafeRuntimeName validates a lowercase DNS-1035 runtime identifier
// (e.g. "kubernetes", "docker").
func isSafeRuntimeName(name string) bool {
	if name == "" || len(name) > 63 {
		return false
	}
	for i := 0; i < len(name); i++ {
		c := name[i]
		isLower := c >= 'a' && c <= 'z'
		isDigit := c >= '0' && c <= '9'
		isDash := c == '-'
		if i == 0 && !isLower {
			return false
		}
		if i == len(name)-1 && !isLower && !isDigit {
			return false
		}
		if !isLower && !isDigit && !isDash {
			return false
		}
	}
	return true
}
