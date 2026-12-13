// Package schema compiles, caches, and evaluates JSON Schema 2020-12
// documents declared by Moonrake plugin component types.
package schema

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"slices"
	"sort"
	"strings"
	"sync"

	"github.com/santhosh-tekuri/jsonschema/v6"
	"golang.org/x/text/language"
	"golang.org/x/text/message"
)

const inlineSchemaURL = "moonrake://inline/schema.json"

// FieldError describes one schema validation failure at a JSON Pointer path.
type FieldError struct {
	Path    string `json:"path"`
	Message string `json:"message"`
}

// ValidationError aggregates structured field errors returned when JSON
// settings fail schema validation.
type ValidationError struct {
	Errors []FieldError `json:"errors"`
}

func (e *ValidationError) Error() string {
	if e == nil || len(e.Errors) == 0 {
		return "settings failed schema validation"
	}
	parts := make([]string, 0, len(e.Errors))
	for _, fe := range e.Errors {
		if fe.Path == "" || fe.Path == "/" {
			parts = append(parts, fe.Message)
		} else {
			parts = append(parts, fmt.Sprintf("%s: %s", fe.Path, fe.Message))
		}
	}
	return strings.Join(parts, "; ")
}

// closedLoader blocks external network and filesystem $ref resolution during
// schema compilation.
type closedLoader struct{}

func (closedLoader) Load(url string) (any, error) {
	return nil, fmt.Errorf("external schema reference %q is not allowed", url)
}

const maxValidatorCacheEntries = 512

type cacheKey struct {
	digest        string
	componentType string
	schemaHash    [32]byte
}

// Validator compiles and caches JSON Schema 2020-12 schemas keyed by
// (digest, componentType, schemaHash), bounded to maxValidatorCacheEntries.
type Validator struct {
	mu    sync.RWMutex
	cache map[cacheKey]*jsonschema.Schema
}

// NewValidator constructs an empty Validator.
func NewValidator() *Validator {
	return &Validator{
		cache: make(map[cacheKey]*jsonschema.Schema),
	}
}

// ValidateArgs configures a single cached schema validation check.
type ValidateArgs struct {
	// Digest is the immutable plugin OCI digest used as part of the cache key.
	// When empty, the compiled schema is not cached.
	Digest string
	// ComponentType identifies the component type within the plugin.
	ComponentType string
	// Schema is the raw JSON Schema 2020-12 document. Empty skips validation.
	Schema []byte
	// Settings is the settings document to validate (map[string]any, raw JSON
	// bytes, json.RawMessage, or nil, which is treated as an empty object {}).
	Settings any
}

// Validate checks args.Settings against args.Schema and returns a field-level
// error describing every constraint violation.
func (v *Validator) Validate(args ValidateArgs) error {
	trimmed := bytes.TrimSpace(args.Schema)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return nil
	}

	sch, err := v.compiled(args.Digest, args.ComponentType, trimmed)
	if err != nil {
		return fmt.Errorf("compile settings schema for %q: %w", args.ComponentType, err)
	}

	inst, err := normalizeInstance(args.Settings)
	if err != nil {
		return fmt.Errorf("decode settings: %w", err)
	}

	if err := sch.Validate(inst); err != nil {
		return formatValidationError(err)
	}
	return nil
}

// Validate validates rawSettings JSON against rawSchema using JSON Schema
// 2020-12. Empty rawSettings defaults to "{}" and empty rawSchema defaults to
// "{}". Validation failures are returned as *ValidationError.
func Validate(rawSchema, rawSettings []byte) error {
	schemaBytes := bytes.TrimSpace(rawSchema)
	if len(schemaBytes) == 0 {
		schemaBytes = []byte("{}")
	}

	schemaDoc, err := jsonschema.UnmarshalJSON(bytes.NewReader(schemaBytes))
	if err != nil {
		return fmt.Errorf("parse settings schema: %w", err)
	}

	compiler := jsonschema.NewCompiler()
	compiler.DefaultDraft(jsonschema.Draft2020)
	compiler.UseLoader(closedLoader{})
	if err := compiler.AddResource(inlineSchemaURL, schemaDoc); err != nil {
		return fmt.Errorf("load settings schema: %w", err)
	}
	compiled, err := compiler.Compile(inlineSchemaURL)
	if err != nil {
		return fmt.Errorf("compile settings schema: %w", err)
	}

	settingsBytes := bytes.TrimSpace(rawSettings)
	if len(settingsBytes) == 0 || bytes.Equal(settingsBytes, []byte("null")) {
		settingsBytes = []byte("{}")
	}
	doc, err := jsonschema.UnmarshalJSON(bytes.NewReader(settingsBytes))
	if err != nil {
		return &ValidationError{
			Errors: []FieldError{{Path: "/", Message: "invalid JSON: " + err.Error()}},
		}
	}

	err = compiled.Validate(doc)
	if err == nil {
		return nil
	}

	var ve *jsonschema.ValidationError
	if errors.As(err, &ve) {
		return &ValidationError{Errors: extractFieldErrors(ve)}
	}
	return &ValidationError{
		Errors: []FieldError{{Path: "/", Message: err.Error()}},
	}
}

// DeepMergeObjects parses base and override as JSON objects (defaulting empty
// or null inputs to "{}"), recursively merges override onto base, and returns
// the compact marshaled JSON object.
func DeepMergeObjects(base, override []byte) ([]byte, error) {
	baseMap, err := decodeObject(base)
	if err != nil {
		return nil, fmt.Errorf("base settings: %w", err)
	}
	overrideMap, err := decodeObject(override)
	if err != nil {
		return nil, fmt.Errorf("override settings: %w", err)
	}
	deepMergeMap(baseMap, overrideMap)
	return json.Marshal(baseMap)
}

// NormalizeObject verifies raw is a valid JSON object (or empty/null, which
// normalizes to "{}") and returns its compact JSON encoding.
func NormalizeObject(raw []byte) ([]byte, error) {
	m, err := decodeObject(raw)
	if err != nil {
		return nil, err
	}
	return json.Marshal(m)
}

func (v *Validator) compiled(digest, componentType string, raw []byte) (*jsonschema.Schema, error) {
	var key cacheKey
	if digest != "" {
		key = cacheKey{
			digest:        digest,
			componentType: componentType,
			schemaHash:    sha256.Sum256(raw),
		}
		v.mu.RLock()
		sch, ok := v.cache[key]
		v.mu.RUnlock()
		if ok {
			return sch, nil
		}
	}

	doc, err := jsonschema.UnmarshalJSON(bytes.NewReader(raw))
	if err != nil {
		return nil, fmt.Errorf("parse schema json: %w", err)
	}

	compiler := jsonschema.NewCompiler()
	compiler.DefaultDraft(jsonschema.Draft2020)
	compiler.UseLoader(closedLoader{})

	id := fmt.Sprintf("moonrake://plugin/%s/%s.schema.json", digest, componentType)
	if digest == "" {
		id = fmt.Sprintf("moonrake://plugin/uncached/%s.schema.json", componentType)
	}
	if err := compiler.AddResource(id, doc); err != nil {
		return nil, fmt.Errorf("register schema resource: %w", err)
	}
	sch, err := compiler.Compile(id)
	if err != nil {
		return nil, err
	}

	if digest != "" {
		v.mu.Lock()
		if v.cache == nil {
			v.cache = make(map[cacheKey]*jsonschema.Schema)
		} else if _, exists := v.cache[key]; !exists && len(v.cache) >= maxValidatorCacheEntries {
			clear(v.cache)
		}
		v.cache[key] = sch
		v.mu.Unlock()
	}
	return sch, nil
}

// normalizeInstance converts arbitrary Go values or raw JSON bytes into the
// canonical jsonschema/v6 representation (preserving json.Number for integer
// vs number checks).
func normalizeInstance(v any) (any, error) {
	var raw []byte
	switch val := v.(type) {
	case nil:
		raw = []byte("{}")
	case []byte:
		trimmed := bytes.TrimSpace(val)
		if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
			raw = []byte("{}")
		} else {
			raw = trimmed
		}
	case json.RawMessage:
		trimmed := bytes.TrimSpace(val)
		if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
			raw = []byte("{}")
		} else {
			raw = trimmed
		}
	default:
		var err error
		raw, err = json.Marshal(val)
		if err != nil {
			return nil, err
		}
		if bytes.Equal(bytes.TrimSpace(raw), []byte("null")) {
			raw = []byte("{}")
		}
	}
	return jsonschema.UnmarshalJSON(bytes.NewReader(raw))
}

func formatValidationError(err error) error {
	var ve *jsonschema.ValidationError
	if !errors.As(err, &ve) {
		return err
	}

	printer := message.NewPrinter(language.English)
	var details []string
	collectLeaves(ve, printer, &details)
	if len(details) == 0 {
		return fmt.Errorf("invalid settings: %s", ve.Error())
	}
	slices.Sort(details)
	details = slices.Compact(details)
	return fmt.Errorf("invalid settings: %s", strings.Join(details, "; "))
}

func collectLeaves(ve *jsonschema.ValidationError, printer *message.Printer, out *[]string) {
	if len(ve.Causes) == 0 {
		loc := "/" + strings.Join(ve.InstanceLocation, "/")
		msg := ve.ErrorKind.LocalizedString(printer)
		*out = append(*out, fmt.Sprintf("%s: %s", loc, msg))
		return
	}
	for _, cause := range ve.Causes {
		collectLeaves(cause, printer, out)
	}
}

func decodeObject(raw []byte) (map[string]any, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return map[string]any{}, nil
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.UseNumber()
	var val any
	if err := dec.Decode(&val); err != nil {
		return nil, fmt.Errorf("invalid JSON: %w", err)
	}
	var extra any
	if err := dec.Decode(&extra); !errors.Is(err, io.EOF) {
		return nil, errors.New("invalid JSON: unexpected trailing data")
	}
	m, ok := val.(map[string]any)
	if !ok {
		return nil, errors.New("must be a JSON object")
	}
	return m, nil
}

func deepMergeMap(dst, src map[string]any) {
	for k, v := range src {
		srcMap, srcIsMap := v.(map[string]any)
		dstMap, dstIsMap := dst[k].(map[string]any)
		if srcIsMap && dstIsMap {
			deepMergeMap(dstMap, srcMap)
			continue
		}
		dst[k] = v
	}
}

func extractFieldErrors(ve *jsonschema.ValidationError) []FieldError {
	basic := ve.BasicOutput()
	if basic == nil {
		return []FieldError{{Path: "/", Message: ve.Error()}}
	}

	seen := make(map[string]struct{})
	var out []FieldError
	for _, unit := range basic.Errors {
		if unit.Error == nil {
			continue
		}
		msg := strings.TrimSpace(unit.Error.String())
		if msg == "" {
			continue
		}
		loc := unit.InstanceLocation
		if loc == "" {
			loc = "/"
		}
		key := loc + "\x00" + msg
		if _, dup := seen[key]; dup {
			continue
		}
		seen[key] = struct{}{}
		out = append(out, FieldError{
			Path:    loc,
			Message: msg,
		})
	}
	if len(out) == 0 {
		return []FieldError{{Path: "/", Message: ve.Error()}}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Path != out[j].Path {
			return out[i].Path < out[j].Path
		}
		return out[i].Message < out[j].Message
	})
	return out
}
