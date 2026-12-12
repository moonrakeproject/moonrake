// Package schema compiles, caches, and evaluates JSON Schema 2020-12
// documents declared by Moonrake plugin component types.
package schema

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"

	"github.com/santhosh-tekuri/jsonschema/v6"
	"golang.org/x/text/language"
	"golang.org/x/text/message"
)

// closedLoader blocks external network and filesystem $ref resolution during
// schema compilation.
type closedLoader struct{}

func (closedLoader) Load(url string) (any, error) {
	return nil, fmt.Errorf("external schema reference %q is not allowed", url)
}

type cacheKey struct {
	digest        string
	componentType string
}

// Validator compiles and caches JSON Schema 2020-12 schemas keyed by
// (digest, componentType).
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

// ValidateArgs configures a single schema validation check.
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

func (v *Validator) compiled(digest, componentType string, raw []byte) (*jsonschema.Schema, error) {
	key := cacheKey{digest: digest, componentType: componentType}
	if digest != "" {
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
