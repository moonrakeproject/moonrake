package workload

import (
	"bytes"
	"context"
	"fmt"
	"maps"
	"slices"
	"strconv"
	"strings"
	"text/template"

	"github.com/moonrakeproject/moonrake/packages/core/oci"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
)

// RenderCoreResourceArgs holds all inputs needed to render a portable
// CoreResourceSpec into concrete, runtime-agnostic values.
type RenderCoreResourceArgs struct {
	Spec        oci.CoreResourceSpec
	Settings    map[string]any
	Instance    string
	Component   string
	Environment string
	Project     string
	Namespace   string
}

// RenderedDatabase holds resolved configuration for a core database resource.
type RenderedDatabase struct {
	Engine         string
	Version        string
	Database       string
	Username       string
	StorageSize    string
	CPU            string
	Memory         string
	MaxConnections int32
	SharedBuffers  string
}

// RenderedKV holds resolved configuration for a core RESP-compatible KV resource.
type RenderedKV struct {
	Version         string
	MemoryMb        int32
	MaxmemoryPolicy string
	Persistence     string
	StorageSize     string
}

// RenderedObjectStorage holds resolved configuration for a core S3-compatible
// object storage resource.
type RenderedObjectStorage struct {
	Version           string
	StorageSize       string
	Region            string
	PublicDomain      string
	Port              int32
	VolumeSizeLimitMb int32
}

// RenderedCoreResource is the concrete, deterministic result of rendering a
// CoreResourceSpec before passing it to a runtime provider.
type RenderedCoreResource struct {
	Kind          string
	Database      *RenderedDatabase
	KV            *RenderedKV
	ObjectStorage *RenderedObjectStorage
}

// RenderCoreResource evaluates a CoreResourceSpec's Go templates against
// component settings and instance metadata.
func RenderCoreResource(_ context.Context, args RenderCoreResourceArgs) (*RenderedCoreResource, error) {
	if err := args.Spec.Validate(); err != nil {
		return nil, err
	}
	settings := args.Settings
	if settings == nil {
		settings = map[string]any{}
	}
	component := args.Component
	if component == "" {
		component = args.Instance
	}
	data := map[string]any{
		"settings":    settings,
		"instance":    args.Instance,
		"component":   component,
		"environment": args.Environment,
		"project":     args.Project,
		"namespace":   args.Namespace,
	}

	renderStr := func(raw, def string) (string, error) {
		if strings.TrimSpace(raw) == "" {
			return def, nil
		}
		v, err := RenderTemplate(raw, data)
		if err != nil {
			return "", err
		}
		v = strings.TrimSpace(v)
		if v == "" || v == "<no value>" {
			return def, nil
		}
		return v, nil
	}

	renderInt32 := func(raw oci.StringOrInt, def int32, field string) (int32, error) {
		s, err := renderStr(string(raw), "")
		if err != nil {
			return 0, fmt.Errorf("render %s: %w", field, err)
		}
		if s == "" {
			return def, nil
		}
		n, err := strconv.ParseInt(s, 10, 32)
		if err != nil || n < 0 {
			return 0, fmt.Errorf("invalid %s %q (rendered %q)", field, raw, s)
		}
		return int32(n), nil
	}

	switch args.Spec.Kind {
	case oci.CoreResourceDatabase:
		d := args.Spec.Database
		version, err := renderStr(d.Version, "17")
		if err != nil {
			return nil, fmt.Errorf("render database version: %w", err)
		}
		database, err := renderStr(d.Database, "app")
		if err != nil {
			return nil, fmt.Errorf("render database name: %w", err)
		}
		username, err := renderStr(d.Username, "postgres")
		if err != nil {
			return nil, fmt.Errorf("render database username: %w", err)
		}
		storageSize, err := renderStr(d.StorageSize, "10Gi")
		if err != nil {
			return nil, fmt.Errorf("render database storageSize: %w", err)
		}
		cpu, err := renderStr(d.CPU, "500m")
		if err != nil {
			return nil, fmt.Errorf("render database cpu: %w", err)
		}
		memory, err := renderStr(d.Memory, "512Mi")
		if err != nil {
			return nil, fmt.Errorf("render database memory: %w", err)
		}
		maxConns, err := renderInt32(d.MaxConnections, 100, "database.maxConnections")
		if err != nil {
			return nil, err
		}
		sharedBuffers, err := renderStr(d.SharedBuffers, "256MB")
		if err != nil {
			return nil, fmt.Errorf("render database sharedBuffers: %w", err)
		}
		return &RenderedCoreResource{
			Kind: oci.CoreResourceDatabase,
			Database: &RenderedDatabase{
				Engine:         d.Engine,
				Version:        version,
				Database:       database,
				Username:       username,
				StorageSize:    storageSize,
				CPU:            cpu,
				Memory:         memory,
				MaxConnections: maxConns,
				SharedBuffers:  sharedBuffers,
			},
		}, nil

	case oci.CoreResourceKV:
		k := args.Spec.KV
		version, err := renderStr(k.Version, "8.1")
		if err != nil {
			return nil, fmt.Errorf("render kv version: %w", err)
		}
		memoryMb, err := renderInt32(k.MemoryMb, 256, "kv.memoryMb")
		if err != nil {
			return nil, err
		}
		policy, err := renderStr(k.MaxmemoryPolicy, "allkeys-lru")
		if err != nil {
			return nil, fmt.Errorf("render kv maxmemoryPolicy: %w", err)
		}
		persistence, err := renderStr(k.Persistence, "rdb")
		if err != nil {
			return nil, fmt.Errorf("render kv persistence: %w", err)
		}
		storageSize, err := renderStr(k.StorageSize, "1Gi")
		if err != nil {
			return nil, fmt.Errorf("render kv storageSize: %w", err)
		}
		return &RenderedCoreResource{
			Kind: oci.CoreResourceKV,
			KV: &RenderedKV{
				Version:         version,
				MemoryMb:        memoryMb,
				MaxmemoryPolicy: policy,
				Persistence:     persistence,
				StorageSize:     storageSize,
			},
		}, nil

	case oci.CoreResourceObjectStorage:
		o := args.Spec.ObjectStorage
		version, err := renderStr(o.Version, "3.85")
		if err != nil {
			return nil, fmt.Errorf("render objectStorage version: %w", err)
		}
		storageSize, err := renderStr(o.StorageSize, "20Gi")
		if err != nil {
			return nil, fmt.Errorf("render objectStorage storageSize: %w", err)
		}
		region, err := renderStr(o.Region, "us-east-1")
		if err != nil {
			return nil, fmt.Errorf("render objectStorage region: %w", err)
		}
		publicDomain, err := renderStr(o.PublicDomain, "")
		if err != nil {
			return nil, fmt.Errorf("render objectStorage publicDomain: %w", err)
		}
		port, err := renderInt32(o.Port, 8333, "objectStorage.port")
		if err != nil {
			return nil, err
		}
		volLimit, err := renderInt32(o.VolumeSizeLimitMb, 1024, "objectStorage.volumeSizeLimitMb")
		if err != nil {
			return nil, err
		}
		return &RenderedCoreResource{
			Kind: oci.CoreResourceObjectStorage,
			ObjectStorage: &RenderedObjectStorage{
				Version:           version,
				StorageSize:       storageSize,
				Region:            region,
				PublicDomain:      publicDomain,
				Port:              port,
				VolumeSizeLimitMb: volLimit,
			},
		}, nil

	default:
		return nil, fmt.Errorf("unsupported core resource kind %q", args.Spec.Kind)
	}
}

// RenderOutputsWithFactsArgs configures two-phase output rendering with
// runtime-provided resource facts and/or pre-extracted backend outputs.
type RenderOutputsWithFactsArgs struct {
	Declared              []oci.OutputManifest
	BaseData              map[string]any
	Secrets               map[string]string
	ResourceFacts         map[string]string
	SensitiveResourceKeys map[string]bool
	ExtractedOutputs      map[string]string
	SensitiveExtracted    map[string]bool
}

// RenderOutputsWithFacts renders declared component outputs against BaseData,
// Secrets, ResourceFacts (.resource.*), and pre-extracted runtime outputs
// (ExtractedOutputs), propagating secret sensitivity across all references.
func RenderOutputsWithFacts(args RenderOutputsWithFactsArgs) (*OutputsResult, error) {
	res := &OutputsResult{
		StatusOutputs: map[string]spec.OutputValue{},
		SecretData:    map[string][]byte{},
	}
	if len(args.Declared) == 0 {
		return res, nil
	}

	baseData := maps.Clone(args.BaseData)
	if baseData == nil {
		baseData = map[string]any{}
	}
	if len(args.Secrets) > 0 {
		baseData["secrets"] = maps.Clone(args.Secrets)
	}
	if len(args.ResourceFacts) > 0 {
		baseData["resource"] = maps.Clone(args.ResourceFacts)
	}

	declaredSet := make(map[string]bool, len(args.Declared))
	for _, o := range args.Declared {
		declaredSet[o.Name] = true
	}

	resolved := make(map[string]string, len(args.Declared))
	sensitiveSet := make(map[string]bool)
	pending := make([]oci.OutputManifest, 0, len(args.Declared))

	// First pass: resolve outputs that were pre-extracted directly by the runtime
	// backend (e.g. from a Kubernetes Secret or CRD status field).
	for _, o := range args.Declared {
		if val, ok := args.ExtractedOutputs[o.Name]; ok {
			sensitive := o.Sensitive || args.SensitiveExtracted[o.Name]
			resolved[o.Name] = val
			if sensitive {
				sensitiveSet[o.Name] = true
				res.StatusOutputs[o.Name] = spec.OutputValue{Sensitive: true}
				res.SecretData[o.Name] = []byte(val)
			} else {
				res.StatusOutputs[o.Name] = spec.OutputValue{Value: val, Sensitive: false}
			}
			continue
		}
		pending = append(pending, o)
	}

	for pass := 0; len(pending) > 0 && pass < len(args.Declared)+1; pass++ {
		var next []oci.OutputManifest
		progressed := false

		for _, o := range pending {
			deps := extractOutputRefs(o.Value)
			ready := true
			for _, dep := range deps {
				if declaredSet[dep] {
					if _, ok := resolved[dep]; !ok {
						ready = false
						break
					}
				}
			}
			if !ready {
				next = append(next, o)
				continue
			}

			val, tainted, err := renderSingleOutputWithFacts(
				o.Value,
				baseData,
				args.Secrets,
				args.ResourceFacts,
				args.SensitiveResourceKeys,
				resolved,
				sensitiveSet,
			)
			if err != nil {
				return nil, fmt.Errorf("output %q: %w", o.Name, err)
			}
			sensitive := o.Sensitive || tainted
			resolved[o.Name] = val
			if sensitive {
				sensitiveSet[o.Name] = true
				res.StatusOutputs[o.Name] = spec.OutputValue{Sensitive: true}
				res.SecretData[o.Name] = []byte(val)
			} else {
				res.StatusOutputs[o.Name] = spec.OutputValue{Value: val, Sensitive: false}
			}
			progressed = true
		}

		pending = next
		if !progressed {
			break
		}
	}

	if len(pending) > 0 {
		if cyc := detectOutputCycle(pending); cyc != "" {
			return nil, fmt.Errorf("output %q: cyclic output template dependency detected", cyc)
		}
		return nil, fmt.Errorf("output %q: unresolved output dependency", pending[0].Name)
	}

	return res, nil
}

func renderSingleOutputWithFacts(
	expr string,
	baseData map[string]any,
	secrets map[string]string,
	resourceFacts map[string]string,
	sensitiveResourceKeys map[string]bool,
	resolved map[string]string,
	sensitiveOutputs map[string]bool,
) (val string, tainted bool, err error) {
	if !strings.Contains(expr, "{{") {
		return expr, false, nil
	}
	tmpl, err := template.New("output").Option("missingkey=zero").Funcs(TemplateFuncs()).Parse(expr)
	if err != nil {
		return "", false, fmt.Errorf("parse template %q: %w", expr, err)
	}
	data := maps.Clone(baseData)
	data["outputs"] = resolved
	var buf bytes.Buffer
	if err := tmpl.Execute(&buf, data); err != nil {
		return "", false, fmt.Errorf("execute template %q: %w", expr, err)
	}
	rendered := buf.String()

	if secretRefPattern.MatchString(expr) {
		return rendered, true, nil
	}
	for _, ref := range extractOutputRefs(expr) {
		if sensitiveOutputs[ref] {
			return rendered, true, nil
		}
	}

	if len(secrets) > 0 || len(sensitiveOutputs) > 0 || len(sensitiveResourceKeys) > 0 {
		mutSecrets := make(map[string]string, len(secrets))
		for k, v := range secrets {
			marker := "__moonrake_secret_probe_" + k + "__"
			if v == marker {
				marker += "_alt"
			}
			mutSecrets[k] = marker
		}
		mutOutputs := maps.Clone(resolved)
		for k, v := range resolved {
			if !sensitiveOutputs[k] {
				continue
			}
			marker := "__moonrake_output_probe_" + k + "__"
			if v == marker {
				marker += "_alt"
			}
			mutOutputs[k] = marker
		}
		mutResources := maps.Clone(resourceFacts)
		for k, v := range resourceFacts {
			if !sensitiveResourceKeys[k] {
				continue
			}
			marker := "__moonrake_resource_probe_" + k + "__"
			if v == marker {
				marker += "_alt"
			}
			mutResources[k] = marker
		}

		probeData := maps.Clone(baseData)
		probeData["secrets"] = mutSecrets
		probeData["outputs"] = mutOutputs
		if len(mutResources) > 0 {
			probeData["resource"] = mutResources
		}
		var probeBuf bytes.Buffer
		if err := tmpl.Execute(&probeBuf, probeData); err != nil || probeBuf.String() != rendered {
			return rendered, true, nil
		}
	}

	return rendered, false, nil
}

// SortedOutputNames returns the output names of declared in deterministic order.
func SortedOutputNames(declared []oci.OutputManifest) []string {
	names := make([]string, 0, len(declared))
	for _, o := range declared {
		names = append(names, o.Name)
	}
	slices.Sort(names)
	return names
}
