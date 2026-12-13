// Package migrate runs deterministic, pure-Go gojq settings migrations bundled
// in a Moonrake plugin's OCI artifact when a component type's schemaVersion
// advances, and validates the migrated result against the target JSON Schema
// 2020-12 before updating stored resources.
package migrate

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/itchyny/gojq"

	"github.com/moonrakeproject/moonrake/packages/core/schema"
)

const (
	// JournalRelPath is the Drizzle-style migration journal path inside a
	// plugin's unpacked migrations directory.
	JournalRelPath = "meta/_journal.json"
	// DefaultTimeout bounds execution of a migration chain.
	DefaultTimeout = 5 * time.Second

	maxJournalBytes = 2 << 20 // 2 MiB safety cap on _journal.json
	maxScriptBytes  = 1 << 20 // 1 MiB safety cap on a single .jq script
	maxOutputBytes  = 4 << 20 // 4 MiB safety cap on migrated settings JSON
)

// ErrValidationFailed indicates the migrated settings did not satisfy the
// target JSON Schema.
var ErrValidationFailed = errors.New("migrated settings failed schema validation")

// ErrPathTraversal indicates a migration script path escaped the migrations
// directory or used forbidden path syntax.
var ErrPathTraversal = errors.New("migration path traversal rejected")

// ErrTimeout indicates a gojq migration script exceeded its execution timeout.
var ErrTimeout = errors.New("migration script timed out")

// Journal is the Drizzle-style migration journal stored at meta/_journal.json
// inside a plugin's migrations OCI layer.
type Journal struct {
	Version string         `json:"version"`
	Entries []JournalEntry `json:"entries"`
}

// JournalEntry describes a single schema version entry for a component type.
type JournalEntry struct {
	ComponentType string `json:"componentType"`
	SchemaVersion int32  `json:"schemaVersion"`
	Tag           string `json:"tag"`
	Script        string `json:"script,omitempty"`
	Snapshot      string `json:"snapshot,omitempty"`
	When          int64  `json:"when,omitempty"`
}

// RunArgs configures a local gojq settings migration run.
type RunArgs struct {
	// MigrationsDir is the unpacked migrations directory from the plugin's
	// cached OCI artifact (containing meta/_journal.json and .jq scripts).
	MigrationsDir string
	// ComponentType is the plugin component type identifier being migrated.
	ComponentType string
	// FromVersion is the Component/Instance's current schemaVersion.
	FromVersion int32
	// ToVersion is the plugin's target schemaVersion.
	ToVersion int32
	// Settings is the current decoded settings object.
	Settings map[string]any
	// TargetSchema is the JSON Schema 2020-12 document for ToVersion. When
	// non-empty, the migrated output is validated before returning.
	TargetSchema []byte
	// Digest caches compiled target schemas when Validator is reused.
	Digest string
	// Validator optionally supplies a shared schema.Validator.
	Validator *schema.Validator
	// Timeout overrides DefaultTimeout when positive.
	Timeout time.Duration
}

// Run executes the contiguous chain of gojq migrations in args.MigrationsDir
// from args.FromVersion to args.ToVersion for args.ComponentType, then
// validates the resulting JSON object against args.TargetSchema when provided.
func Run(ctx context.Context, args RunArgs) (map[string]any, error) {
	current, err := cloneMap(args.Settings)
	if err != nil {
		return nil, fmt.Errorf("clone settings: %w", err)
	}
	if args.FromVersion >= args.ToVersion {
		return current, nil
	}

	if strings.TrimSpace(args.MigrationsDir) == "" {
		return nil, fmt.Errorf("migrations directory is empty; cannot migrate %q from v%d to v%d",
			args.ComponentType, args.FromVersion, args.ToVersion)
	}

	journal, err := loadJournal(args.MigrationsDir)
	if err != nil {
		return nil, err
	}

	steps, err := resolveSteps(journal, args.ComponentType, args.FromVersion, args.ToVersion)
	if err != nil {
		return nil, err
	}

	timeout := args.Timeout
	if timeout <= 0 {
		timeout = DefaultTimeout
	}
	runCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	for _, step := range steps {
		script, err := readScriptSafely(args.MigrationsDir, step.Script)
		if err != nil {
			return nil, err
		}
		next, err := executeStep(runCtx, step, script, current)
		if err != nil {
			return nil, err
		}
		current = next
	}

	if len(bytes.TrimSpace(args.TargetSchema)) > 0 {
		validator := args.Validator
		if validator == nil {
			validator = schema.NewValidator()
		}
		if err := validator.Validate(schema.ValidateArgs{
			Digest:        args.Digest,
			ComponentType: args.ComponentType,
			Schema:        args.TargetSchema,
			Settings:      current,
		}); err != nil {
			return nil, fmt.Errorf("%w: %w", ErrValidationFailed, err)
		}
	}

	return current, nil
}

func loadJournal(migrationsDir string) (*Journal, error) {
	journalPath := filepath.Join(migrationsDir, filepath.FromSlash(JournalRelPath))
	info, err := os.Stat(journalPath)
	if err != nil {
		return nil, fmt.Errorf("read migration journal %s: %w", JournalRelPath, err)
	}
	if info.IsDir() {
		return nil, fmt.Errorf("migration journal %s is a directory", JournalRelPath)
	}
	if info.Size() > maxJournalBytes {
		return nil, fmt.Errorf("migration journal %s exceeds %d bytes", JournalRelPath, maxJournalBytes)
	}
	raw, err := os.ReadFile(journalPath)
	if err != nil {
		return nil, fmt.Errorf("read migration journal %s: %w", JournalRelPath, err)
	}
	var journal Journal
	if err := json.Unmarshal(raw, &journal); err != nil {
		return nil, fmt.Errorf("parse migration journal %s: %w", JournalRelPath, err)
	}
	return &journal, nil
}

func resolveSteps(journal *Journal, componentType string, fromVersion, toVersion int32) ([]JournalEntry, error) {
	var steps []JournalEntry
	for _, entry := range journal.Entries {
		if entry.ComponentType != componentType {
			continue
		}
		if entry.SchemaVersion > fromVersion && entry.SchemaVersion <= toVersion {
			steps = append(steps, entry)
		}
	}

	slices.SortFunc(steps, func(a, b JournalEntry) int {
		return cmp.Compare(a.SchemaVersion, b.SchemaVersion)
	})

	expected := fromVersion + 1
	for _, step := range steps {
		if step.SchemaVersion < expected {
			return nil, fmt.Errorf("duplicate migration entry for %q schemaVersion v%d",
				componentType, step.SchemaVersion)
		}
		if step.SchemaVersion != expected {
			return nil, fmt.Errorf("missing migration step for %q to v%d (found v%d; require contiguous chain v%d -> v%d)",
				componentType, expected, step.SchemaVersion, fromVersion, toVersion)
		}
		if strings.TrimSpace(step.Script) == "" {
			return nil, fmt.Errorf("migration entry %q (v%d) for %q is missing a script path",
				step.Tag, step.SchemaVersion, componentType)
		}
		expected++
	}
	if expected <= toVersion {
		return nil, fmt.Errorf("missing migration step for %q to v%d (journal ends at v%d; need v%d)",
			componentType, expected, expected-1, toVersion)
	}

	return steps, nil
}

func readScriptSafely(migrationsDir, scriptRel string) (string, error) {
	if scriptRel == "" || strings.ContainsRune(scriptRel, '\x00') {
		return "", fmt.Errorf("%w: empty or NUL script path", ErrPathTraversal)
	}
	if strings.ContainsRune(scriptRel, '\\') {
		return "", fmt.Errorf("%w: backslash not allowed in script path %q", ErrPathTraversal, scriptRel)
	}
	if strings.HasPrefix(scriptRel, "/") || filepath.IsAbs(scriptRel) || filepath.VolumeName(scriptRel) != "" {
		return "", fmt.Errorf("%w: absolute script path %q", ErrPathTraversal, scriptRel)
	}
	for _, seg := range strings.Split(scriptRel, "/") {
		if seg == ".." {
			return "", fmt.Errorf("%w: relative traversal in script path %q", ErrPathTraversal, scriptRel)
		}
	}

	cleaned := path.Clean(scriptRel)
	if cleaned == "." || cleaned == ".." || strings.HasPrefix(cleaned, "../") || strings.HasPrefix(cleaned, "/") {
		return "", fmt.Errorf("%w: script path %q escapes migrations directory", ErrPathTraversal, scriptRel)
	}

	absRoot, err := filepath.Abs(migrationsDir)
	if err != nil {
		return "", fmt.Errorf("resolve migrations directory: %w", err)
	}
	targetPath := filepath.Join(absRoot, filepath.FromSlash(cleaned))
	rel, err := filepath.Rel(absRoot, targetPath)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
		return "", fmt.Errorf("%w: script path %q escapes %s", ErrPathTraversal, scriptRel, absRoot)
	}

	evalRoot, err := filepath.EvalSymlinks(absRoot)
	if err != nil {
		return "", fmt.Errorf("resolve migrations directory: %w", err)
	}
	evalTarget, err := filepath.EvalSymlinks(targetPath)
	if err != nil {
		return "", fmt.Errorf("read migration script %q: %w", scriptRel, err)
	}
	evalRel, err := filepath.Rel(evalRoot, evalTarget)
	if err != nil || evalRel == ".." || strings.HasPrefix(evalRel, ".."+string(filepath.Separator)) || filepath.IsAbs(evalRel) {
		return "", fmt.Errorf("%w: script path %q resolves outside migrations directory", ErrPathTraversal, scriptRel)
	}

	info, err := os.Stat(evalTarget)
	if err != nil {
		return "", fmt.Errorf("stat migration script %q: %w", scriptRel, err)
	}
	if info.IsDir() {
		return "", fmt.Errorf("migration script %q is a directory", scriptRel)
	}
	if info.Size() > maxScriptBytes {
		return "", fmt.Errorf("migration script %q exceeds %d bytes", scriptRel, maxScriptBytes)
	}

	raw, err := os.ReadFile(evalTarget)
	if err != nil {
		return "", fmt.Errorf("read migration script %q: %w", scriptRel, err)
	}
	return string(raw), nil
}

func executeStep(ctx context.Context, step JournalEntry, script string, input map[string]any) (map[string]any, error) {
	query, err := gojq.Parse(script)
	if err != nil {
		return nil, fmt.Errorf("parse migration script %q (v%d): %w", step.Script, step.SchemaVersion, err)
	}
	code, err := gojq.Compile(query)
	if err != nil {
		return nil, fmt.Errorf("compile migration script %q (v%d): %w", step.Script, step.SchemaVersion, err)
	}

	iter := code.RunWithContext(ctx, input)
	val, ok := iter.Next()
	if !ok {
		return nil, fmt.Errorf("migration script %q (v%d) produced 0 outputs (expected 1 JSON object)",
			step.Script, step.SchemaVersion)
	}
	if err, isErr := val.(error); isErr {
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return nil, fmt.Errorf("%w: migration script %q (v%d): %w", ErrTimeout, step.Script, step.SchemaVersion, err)
		}
		return nil, fmt.Errorf("execute migration script %q (v%d): %w", step.Script, step.SchemaVersion, err)
	}
	outObj, isObj := val.(map[string]any)
	if !isObj {
		return nil, fmt.Errorf("migration script %q (v%d) produced non-object output (%T)",
			step.Script, step.SchemaVersion, val)
	}

	if extra, hasMore := iter.Next(); hasMore {
		if err, isErr := extra.(error); isErr {
			if errors.Is(err, context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded) {
				return nil, fmt.Errorf("%w: migration script %q (v%d): %w", ErrTimeout, step.Script, step.SchemaVersion, err)
			}
			return nil, fmt.Errorf("execute migration script %q (v%d): %w", step.Script, step.SchemaVersion, err)
		}
		return nil, fmt.Errorf("migration script %q (v%d) produced multiple outputs (expected 1 JSON object)",
			step.Script, step.SchemaVersion)
	}

	return normalizeObject(outObj, step)
}

func normalizeObject(in map[string]any, step JournalEntry) (map[string]any, error) {
	raw, err := json.Marshal(in)
	if err != nil {
		return nil, fmt.Errorf("encode output of migration script %q (v%d): %w", step.Script, step.SchemaVersion, err)
	}
	if len(raw) > maxOutputBytes {
		return nil, fmt.Errorf("output of migration script %q (v%d) exceeds %d bytes",
			step.Script, step.SchemaVersion, maxOutputBytes)
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, fmt.Errorf("decode output of migration script %q (v%d): %w", step.Script, step.SchemaVersion, err)
	}
	if out == nil {
		return map[string]any{}, nil
	}
	return out, nil
}

func cloneMap(in map[string]any) (map[string]any, error) {
	if len(in) == 0 {
		return map[string]any{}, nil
	}
	raw, err := json.Marshal(in)
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, err
	}
	if out == nil {
		return map[string]any{}, nil
	}
	return out, nil
}
