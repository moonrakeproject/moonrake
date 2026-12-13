package migrate_test

import (
	"encoding/json"
	"errors"
	"math"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/moonrakeproject/moonrake/packages/core/migrate"
	"github.com/moonrakeproject/moonrake/packages/core/schema"
)

func writeMigrationsDir(t *testing.T, journal migrate.Journal, scripts map[string]string) string {
	t.Helper()
	dir := t.TempDir()
	metaDir := filepath.Join(dir, "meta")
	if err := os.MkdirAll(metaDir, 0o750); err != nil {
		t.Fatalf("mkdir meta: %v", err)
	}
	raw, err := json.Marshal(journal)
	if err != nil {
		t.Fatalf("marshal journal: %v", err)
	}
	if err := os.WriteFile(filepath.Join(metaDir, "_journal.json"), raw, 0o640); err != nil {
		t.Fatalf("write journal: %v", err)
	}
	for rel, content := range scripts {
		p := filepath.Join(dir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0o750); err != nil {
			t.Fatalf("mkdir script dir: %v", err)
		}
		if err := os.WriteFile(p, []byte(content), 0o640); err != nil {
			t.Fatalf("write script %s: %v", rel, err)
		}
	}
	return dir
}

func TestMigrateMultiStepChainV1ToV3(t *testing.T) {
	t.Parallel()

	dir := writeMigrationsDir(t, migrate.Journal{
		Version: "1",
		Entries: []migrate.JournalEntry{
			{
				ComponentType: "postgres",
				SchemaVersion: 1,
				Tag:           "0001_initial",
				Snapshot:      "meta/postgres_v1.snapshot.json",
				When:          1733900000000,
			},
			// Unrelated componentType entry should be ignored.
			{
				ComponentType: "redis",
				SchemaVersion: 2,
				Tag:           "0002_redis_noop",
				Script:        "redis/0002_noop.jq",
				When:          1733900030000,
			},
			// Intentionally out-of-order entries to verify sorting by schemaVersion.
			{
				ComponentType: "postgres",
				SchemaVersion: 3,
				Tag:           "0003_add_backup_and_tier",
				Script:        "postgres/0003_add_backup_and_tier.jq",
				Snapshot:      "meta/postgres_v3.snapshot.json",
				When:          1733900120000,
			},
			{
				ComponentType: "postgres",
				SchemaVersion: 2,
				Tag:           "0002_rename_storage",
				Script:        "postgres/0002_rename_storage.jq",
				Snapshot:      "meta/postgres_v2.snapshot.json",
				When:          1733900060000,
			},
		},
	}, map[string]string{
		"postgres/0002_rename_storage.jq": `if has("storage") then .storageSize = .storage | del(.storage) else . end`,
		"postgres/0003_add_backup_and_tier.jq": `
			(if .tier == "small" then .tier = "starter" elif .tier == "large" then .tier = "enterprise" else . end)
			| .backupEnabled = (.backupEnabled // true)
			| .port = (.port // 5432)
		`,
	})

	targetSchema := []byte(`{
		"$schema": "https://json-schema.org/draft/2020-12/schema",
		"type": "object",
		"required": ["storageSize", "tier", "backupEnabled", "port"],
		"properties": {
			"storageSize": { "type": "string" },
			"tier": { "type": "string", "enum": ["starter", "enterprise"] },
			"backupEnabled": { "type": "boolean" },
			"port": { "type": "integer", "minimum": 1 }
		},
		"additionalProperties": false
	}`)

	out, err := migrate.Run(t.Context(), migrate.RunArgs{
		MigrationsDir: dir,
		ComponentType: "postgres",
		FromVersion:   1,
		ToVersion:     3,
		Settings:      map[string]any{"storage": "20Gi", "tier": "small"},
		TargetSchema:  targetSchema,
		Digest:        "sha256:test",
		Validator:     schema.NewValidator(),
	})
	if err != nil {
		t.Fatalf("migrate.Run failed: %v", err)
	}
	if out["storageSize"] != "20Gi" || out["tier"] != "starter" || out["backupEnabled"] != true || out["port"] != float64(5432) {
		t.Fatalf("unexpected migrated settings: %+v", out)
	}
	if _, hasOld := out["storage"]; hasOld {
		t.Fatalf("old field storage should have been removed: %+v", out)
	}
}

func TestMigratePartialInstanceOverride(t *testing.T) {
	t.Parallel()

	dir := writeMigrationsDir(t, migrate.Journal{
		Version: "1",
		Entries: []migrate.JournalEntry{
			{
				ComponentType: "postgres",
				SchemaVersion: 2,
				Tag:           "0002_rename_storage",
				Script:        "postgres/0002_rename_storage.jq",
			},
		},
	}, map[string]string{
		"postgres/0002_rename_storage.jq": `if has("old") then .new = .old | del(.old) else . end`,
	})

	// Override containing the renamed field.
	outWithOld, err := migrate.Run(t.Context(), migrate.RunArgs{
		MigrationsDir: dir,
		ComponentType: "postgres",
		FromVersion:   1,
		ToVersion:     2,
		Settings:      map[string]any{"old": "50Gi"},
	})
	if err != nil {
		t.Fatalf("migrate partial override with old key failed: %v", err)
	}
	if outWithOld["new"] != "50Gi" || len(outWithOld) != 1 {
		t.Fatalf("unexpected migrated override: %+v", outWithOld)
	}

	// Override that does NOT set the renamed field passes through untouched.
	outWithoutOld, err := migrate.Run(t.Context(), migrate.RunArgs{
		MigrationsDir: dir,
		ComponentType: "postgres",
		FromVersion:   1,
		ToVersion:     2,
		Settings:      map[string]any{"replicas": 3},
	})
	if err != nil {
		t.Fatalf("migrate partial override without old key failed: %v", err)
	}
	if outWithoutOld["replicas"] != float64(3) || len(outWithoutOld) != 1 {
		t.Fatalf("unexpected untouched override: %+v", outWithoutOld)
	}
}

func TestMigrateMissingStepErrors(t *testing.T) {
	t.Parallel()

	// Gap in middle: v1 -> v3 with only v3 defined (missing v2).
	dirGap := writeMigrationsDir(t, migrate.Journal{
		Version: "1",
		Entries: []migrate.JournalEntry{
			{ComponentType: "postgres", SchemaVersion: 1, Tag: "0001_init"},
			{ComponentType: "postgres", SchemaVersion: 3, Tag: "0003_jump", Script: "postgres/0003.jq"},
		},
	}, map[string]string{
		"postgres/0003.jq": `.`,
	})

	if _, err := migrate.Run(t.Context(), migrate.RunArgs{
		MigrationsDir: dirGap,
		ComponentType: "postgres",
		FromVersion:   1,
		ToVersion:     3,
		Settings:      map[string]any{},
	}); err == nil || !strings.Contains(err.Error(), "missing migration step") {
		t.Fatalf("expected missing step error for v2 gap, got: %v", err)
	}

	// Missing final step: v1 -> v3 with only v2 defined.
	dirShort := writeMigrationsDir(t, migrate.Journal{
		Version: "1",
		Entries: []migrate.JournalEntry{
			{ComponentType: "postgres", SchemaVersion: 2, Tag: "0002_step", Script: "postgres/0002.jq"},
		},
	}, map[string]string{
		"postgres/0002.jq": `.`,
	})

	if _, err := migrate.Run(t.Context(), migrate.RunArgs{
		MigrationsDir: dirShort,
		ComponentType: "postgres",
		FromVersion:   1,
		ToVersion:     3,
		Settings:      map[string]any{},
	}); err == nil || !strings.Contains(err.Error(), "missing migration step") {
		t.Fatalf("expected missing step error for v3 end, got: %v", err)
	}

	// Empty migrationsDir when version bump needed.
	if _, err := migrate.Run(t.Context(), migrate.RunArgs{
		ComponentType: "postgres",
		FromVersion:   1,
		ToVersion:     2,
	}); err == nil || !strings.Contains(err.Error(), "migrations directory is empty") {
		t.Fatalf("expected empty migrationsDir error, got: %v", err)
	}
}

func TestMigrateInvalidJQSyntaxAndBadOutputs(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name    string
		script  string
		wantSub string
	}{
		{
			name:    "invalid jq syntax",
			script:  `if has("a" then . else .`,
			wantSub: "parse migration script",
		},
		{
			name:    "zero outputs",
			script:  `empty`,
			wantSub: "0 outputs",
		},
		{
			name:    "multiple outputs",
			script:  `., .`,
			wantSub: "multiple outputs",
		},
		{
			name:    "non-object output array",
			script:  `[1, 2, 3]`,
			wantSub: "non-object output",
		},
		{
			name:    "non-object output string",
			script:  `"hello"`,
			wantSub: "non-object output",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			dir := writeMigrationsDir(t, migrate.Journal{
				Version: "1",
				Entries: []migrate.JournalEntry{
					{ComponentType: "pg", SchemaVersion: 2, Tag: "0002_bad", Script: "pg/0002_bad.jq"},
				},
			}, map[string]string{
				"pg/0002_bad.jq": tc.script,
			})

			_, err := migrate.Run(t.Context(), migrate.RunArgs{
				MigrationsDir: dir,
				ComponentType: "pg",
				FromVersion:   1,
				ToVersion:     2,
				Settings:      map[string]any{"a": 1},
			})
			if err == nil || !strings.Contains(err.Error(), tc.wantSub) {
				t.Fatalf("got error %v, want substring %q", err, tc.wantSub)
			}
		})
	}
}

func TestMigrateTimeoutInfiniteLoopGuard(t *testing.T) {
	t.Parallel()

	// [while(true; .)] spins forever inside gojq until cancelled by context timeout.
	dirTimeout := writeMigrationsDir(t, migrate.Journal{
		Version: "1",
		Entries: []migrate.JournalEntry{
			{ComponentType: "pg", SchemaVersion: 2, Tag: "0002_loop", Script: "pg/0002_loop.jq"},
		},
	}, map[string]string{
		"pg/0002_loop.jq": `[while(true; .)]`,
	})

	start := time.Now()
	_, err := migrate.Run(t.Context(), migrate.RunArgs{
		MigrationsDir: dirTimeout,
		ComponentType: "pg",
		FromVersion:   1,
		ToVersion:     2,
		Settings:      map[string]any{"a": 1},
		Timeout:       50 * time.Millisecond,
	})
	if err == nil {
		t.Fatal("expected timeout error for infinite loop script")
	}
	if !errors.Is(err, migrate.ErrTimeout) {
		t.Fatalf("expected ErrTimeout, got: %v", err)
	}
	if elapsed := time.Since(start); elapsed > 2*time.Second {
		t.Fatalf("timeout guard took too long: %v", elapsed)
	}

	// Bare while(true; .) yields infinite stream and is immediately rejected as multiple outputs.
	dirStream := writeMigrationsDir(t, migrate.Journal{
		Version: "1",
		Entries: []migrate.JournalEntry{
			{ComponentType: "pg", SchemaVersion: 2, Tag: "0002_stream", Script: "pg/0002_stream.jq"},
		},
	}, map[string]string{
		"pg/0002_stream.jq": `while(true; .)`,
	})

	_, err = migrate.Run(t.Context(), migrate.RunArgs{
		MigrationsDir: dirStream,
		ComponentType: "pg",
		FromVersion:   1,
		ToVersion:     2,
		Settings:      map[string]any{"a": 1},
		Timeout:       200 * time.Millisecond,
	})
	if err == nil || !strings.Contains(err.Error(), "multiple outputs") {
		t.Fatalf("expected multiple outputs error for bare while(true; .), got: %v", err)
	}
}

func TestMigrateRejectsPathTraversal(t *testing.T) {
	t.Parallel()

	paths := []string{
		"../outside.jq",
		"pg/../../outside.jq",
		"/etc/passwd",
		`pg\..\outside.jq`,
		".",
	}

	for _, badPath := range paths {
		t.Run(badPath, func(t *testing.T) {
			t.Parallel()
			dir := writeMigrationsDir(t, migrate.Journal{
				Version: "1",
				Entries: []migrate.JournalEntry{
					{ComponentType: "pg", SchemaVersion: 2, Tag: "0002_evil", Script: badPath},
				},
			}, nil)

			_, err := migrate.Run(t.Context(), migrate.RunArgs{
				MigrationsDir: dir,
				ComponentType: "pg",
				FromVersion:   1,
				ToVersion:     2,
				Settings:      map[string]any{},
			})
			if !errors.Is(err, migrate.ErrPathTraversal) {
				t.Fatalf("script %q error = %v, want ErrPathTraversal", badPath, err)
			}
		})
	}
}

func TestMigrateRejectsInvalidOutputAgainstTargetSchema(t *testing.T) {
	t.Parallel()

	dir := writeMigrationsDir(t, migrate.Journal{
		Version: "1",
		Entries: []migrate.JournalEntry{
			{ComponentType: "cache", SchemaVersion: 2, Tag: "0002_bad_type", Script: "cache/0002.jq"},
		},
	}, map[string]string{
		"cache/0002.jq": `{memory: "not-an-int"}`,
	})

	_, err := migrate.Run(t.Context(), migrate.RunArgs{
		MigrationsDir: dir,
		ComponentType: "cache",
		FromVersion:   1,
		ToVersion:     2,
		Settings:      map[string]any{"mem": "bad-value"},
		TargetSchema: []byte(`{
			"$schema": "https://json-schema.org/draft/2020-12/schema",
			"type": "object",
			"required": ["memory"],
			"properties": { "memory": { "type": "integer" } }
		}`),
	})
	if err == nil {
		t.Fatal("expected target schema validation error")
	}
	if !errors.Is(err, migrate.ErrValidationFailed) {
		t.Fatalf("expected ErrValidationFailed, got: %v", err)
	}
}

func TestMigrateSameOrHigherVersionReturnsInputUnchanged(t *testing.T) {
	t.Parallel()

	// Same version makes no filesystem access and returns cloned input unchanged.
	in := map[string]any{"storage": "10Gi"}
	out, err := migrate.Run(t.Context(), migrate.RunArgs{
		ComponentType: "pg",
		FromVersion:   2,
		ToVersion:     2,
		Settings:      in,
	})
	if err != nil || out["storage"] != "10Gi" {
		t.Fatalf("same-version run got (%+v, %v)", out, err)
	}

	// Higher fromVersion also returns input unchanged without requiring migrationsDir.
	out2, err := migrate.Run(t.Context(), migrate.RunArgs{
		ComponentType: "pg",
		FromVersion:   3,
		ToVersion:     2,
		Settings:      in,
	})
	if err != nil || out2["storage"] != "10Gi" {
		t.Fatalf("fromVersion > toVersion run got (%+v, %v)", out2, err)
	}
}

func TestMigrateRejectsNonJSONMarshalableSettings(t *testing.T) {
	t.Parallel()

	dir := writeMigrationsDir(t, migrate.Journal{
		Version: "1",
		Entries: []migrate.JournalEntry{
			{ComponentType: "pg", SchemaVersion: 2, Tag: "0002_noop", Script: "pg/0002_noop.jq"},
		},
	}, map[string]string{
		"pg/0002_noop.jq": `.`,
	})

	cases := []struct {
		name     string
		settings map[string]any
	}{
		{name: "NaN", settings: map[string]any{"x": math.NaN()}},
		{name: "Inf", settings: map[string]any{"x": math.Inf(1)}},
		{name: "channel", settings: map[string]any{"ch": make(chan int)}},
		{name: "func", settings: map[string]any{"fn": func() {}}},
		{name: "nested NaN", settings: map[string]any{"nested": map[string]any{"x": math.NaN()}}},
	}

	for _, tc := range cases {
		t.Run("same_version/"+tc.name, func(t *testing.T) {
			t.Parallel()
			out, err := migrate.Run(t.Context(), migrate.RunArgs{
				ComponentType: "pg",
				FromVersion:   2,
				ToVersion:     2,
				Settings:      tc.settings,
			})
			if err == nil {
				t.Fatalf("expected error for non-JSON-marshalable settings %s, got output %+v", tc.name, out)
			}
			if out != nil {
				t.Fatalf("expected nil output on error, got %+v", out)
			}
			if !strings.Contains(err.Error(), "clone settings") {
				t.Fatalf("error = %v, want substring %q", err, "clone settings")
			}
		})

		t.Run("migrate_step/"+tc.name, func(t *testing.T) {
			t.Parallel()
			out, err := migrate.Run(t.Context(), migrate.RunArgs{
				MigrationsDir: dir,
				ComponentType: "pg",
				FromVersion:   1,
				ToVersion:     2,
				Settings:      tc.settings,
			})
			if err == nil {
				t.Fatalf("expected error for non-JSON-marshalable settings %s, got output %+v", tc.name, out)
			}
			if out != nil {
				t.Fatalf("expected nil output on error, got %+v", out)
			}
			if !strings.Contains(err.Error(), "clone settings") {
				t.Fatalf("error = %v, want substring %q", err, "clone settings")
			}
		})
	}
}
