package schema_test

import (
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"testing"

	"github.com/moonrakeproject/moonrake/packages/core/schema"
)

const postgresSchema = `{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "type": "object",
  "required": ["version", "storageSize"],
  "additionalProperties": false,
  "properties": {
    "version": {
      "type": "string",
      "enum": ["15", "16", "17"]
    },
    "storageSize": {
      "type": "string",
      "pattern": "^[0-9]+(Gi|Mi)$"
    },
    "replicas": {
      "type": "integer",
      "minimum": 1,
      "maximum": 5
    },
    "pool": {
      "type": "object",
      "properties": {
        "maxConnections": {
          "type": "integer",
          "minimum": 10
        }
      }
    }
  }
}`

func TestValidatorValidAndInvalidSettings(t *testing.T) {
	v := schema.NewValidator()

	t.Run("accepts valid settings and caches compiled schema", func(t *testing.T) {
		settings := map[string]any{
			"version":     "16",
			"storageSize": "10Gi",
			"replicas":    2,
			"pool":        map[string]any{"maxConnections": 100},
		}
		for range 2 {
			err := v.Validate(schema.ValidateArgs{
				Digest:        "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
				ComponentType: "postgres",
				Schema:        []byte(postgresSchema),
				Settings:      settings,
			})
			if err != nil {
				t.Fatalf("unexpected validation error: %v", err)
			}
		}
	})

	t.Run("accepts empty schema as no-op", func(t *testing.T) {
		if err := v.Validate(schema.ValidateArgs{
			ComponentType: "custom",
			Settings:      map[string]any{"anything": true},
		}); err != nil {
			t.Fatalf("expected nil error for empty schema, got %v", err)
		}
	})

	t.Run("reports missing required fields clearly", func(t *testing.T) {
		err := v.Validate(schema.ValidateArgs{
			Digest:        "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
			ComponentType: "postgres",
			Schema:        []byte(postgresSchema),
			Settings:      nil,
		})
		if err == nil {
			t.Fatal("expected error for missing required properties")
		}
		if !strings.Contains(err.Error(), "version") || !strings.Contains(err.Error(), "storageSize") {
			t.Fatalf("error missing required field names: %v", err)
		}
	})

	t.Run("reports nested field-level violations", func(t *testing.T) {
		err := v.Validate(schema.ValidateArgs{
			Digest:        "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
			ComponentType: "postgres",
			Schema:        []byte(postgresSchema),
			Settings: json.RawMessage(`{
				"version": "14",
				"storageSize": "10GB",
				"replicas": 0,
				"pool": {"maxConnections": 5}
			}`),
		})
		if err == nil {
			t.Fatal("expected validation error")
		}
		msg := err.Error()
		for _, want := range []string{"/version", "/storageSize", "/replicas", "/pool/maxConnections"} {
			if !strings.Contains(msg, want) {
				t.Errorf("error %q missing field path %q", msg, want)
			}
		}
	})

	t.Run("rejects unknown property when additionalProperties is false", func(t *testing.T) {
		err := v.Validate(schema.ValidateArgs{
			ComponentType: "postgres",
			Schema:        []byte(postgresSchema),
			Settings: map[string]any{
				"version":     "16",
				"storageSize": "10Gi",
				"unknownKey":  "nope",
			},
		})
		if err == nil {
			t.Fatal("expected error for unknown property")
		}
		if !strings.Contains(err.Error(), "unknownKey") {
			t.Fatalf("error %q did not mention unknownKey", err.Error())
		}
	})

	t.Run("rejects file:// external $ref", func(t *testing.T) {
		fileRefSchema := `{
			"$schema": "https://json-schema.org/draft/2020-12/schema",
			"$ref": "file:///etc/passwd"
		}`
		err := v.Validate(schema.ValidateArgs{
			ComponentType: "evil",
			Schema:        []byte(fileRefSchema),
			Settings:      map[string]any{},
		})
		if err == nil {
			t.Fatal("expected error rejecting file:// $ref")
		}
		if !strings.Contains(err.Error(), "not allowed") {
			t.Fatalf("expected closedLoader rejection message, got: %v", err)
		}
	})

	t.Run("rejects http(s):// external $ref while allowing internal $defs", func(t *testing.T) {
		httpRefSchema := `{
			"$schema": "https://json-schema.org/draft/2020-12/schema",
			"$ref": "https://example.com/remote.schema.json"
		}`
		if err := v.Validate(schema.ValidateArgs{
			ComponentType: "remote",
			Schema:        []byte(httpRefSchema),
			Settings:      map[string]any{},
		}); err == nil || !strings.Contains(err.Error(), "not allowed") {
			t.Fatalf("expected external https:// $ref rejection, got: %v", err)
		}

		internalRefSchema := `{
			"$schema": "https://json-schema.org/draft/2020-12/schema",
			"$defs": {
				"port": { "type": "integer", "minimum": 1, "maximum": 65535 }
			},
			"type": "object",
			"properties": {
				"port": { "$ref": "#/$defs/port" }
			}
		}`
		if err := v.Validate(schema.ValidateArgs{
			ComponentType: "local-defs",
			Schema:        []byte(internalRefSchema),
			Settings:      map[string]any{"port": 8080},
		}); err != nil {
			t.Fatalf("expected internal $defs $ref to succeed, got: %v", err)
		}
	})
}

func TestValidatorDistinctSchemasSameDigestAndComponentType(t *testing.T) {
	v := schema.NewValidator()
	const (
		digest        = "sha256:1111111111111111111111111111111111111111111111111111111111111111"
		componentType = "postgres"
	)

	providerASchema := []byte(`{
		"$schema": "https://json-schema.org/draft/2020-12/schema",
		"type": "object",
		"required": ["region"],
		"additionalProperties": false,
		"properties": {
			"region": { "type": "string" }
		}
	}`)
	providerBSchema := []byte(`{
		"$schema": "https://json-schema.org/draft/2020-12/schema",
		"type": "object",
		"required": ["storageClass"],
		"additionalProperties": false,
		"properties": {
			"storageClass": { "type": "string" }
		}
	}`)

	if err := v.Validate(schema.ValidateArgs{
		Digest:        digest,
		ComponentType: componentType,
		Schema:        providerASchema,
		Settings:      map[string]any{"region": "us-east-1"},
	}); err != nil {
		t.Fatalf("provider A valid settings rejected: %v", err)
	}

	if err := v.Validate(schema.ValidateArgs{
		Digest:        digest,
		ComponentType: componentType,
		Schema:        providerBSchema,
		Settings:      map[string]any{"storageClass": "gp3"},
	}); err != nil {
		t.Fatalf("provider B valid settings rejected (cache poisoned by provider A): %v", err)
	}

	if err := v.Validate(schema.ValidateArgs{
		Digest:        digest,
		ComponentType: componentType,
		Schema:        providerBSchema,
		Settings:      map[string]any{"region": "us-east-1"},
	}); err == nil {
		t.Fatal("expected provider B schema to reject provider A settings")
	}

	if err := v.Validate(schema.ValidateArgs{
		Digest:        digest,
		ComponentType: componentType,
		Schema:        providerASchema,
		Settings:      map[string]any{"storageClass": "gp3"},
	}); err == nil {
		t.Fatal("expected provider A schema to reject provider B settings")
	}

	// Verify concurrent validation with distinct schemas for the same
	// (digest, componentType) remains isolated and race-free.
	var wg sync.WaitGroup
	errCh := make(chan error, 32)
	for range 16 {
		wg.Add(2)
		go func() {
			defer wg.Done()
			if err := v.Validate(schema.ValidateArgs{
				Digest:        digest,
				ComponentType: componentType,
				Schema:        providerASchema,
				Settings:      map[string]any{"region": "eu-west-1"},
			}); err != nil {
				errCh <- err
			}
		}()
		go func() {
			defer wg.Done()
			if err := v.Validate(schema.ValidateArgs{
				Digest:        digest,
				ComponentType: componentType,
				Schema:        providerBSchema,
				Settings:      map[string]any{"storageClass": "standard"},
			}); err != nil {
				errCh <- err
			}
		}()
	}
	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Fatalf("concurrent validation failed: %v", err)
	}
}

func TestValidateDraft2020(t *testing.T) {
	pgSchema := []byte(`{
		"$schema": "https://json-schema.org/draft/2020-12/schema",
		"type": "object",
		"required": ["version", "storageGb"],
		"additionalProperties": false,
		"properties": {
			"version": { "type": "string", "enum": ["15", "16", "17"] },
			"storageGb": { "type": "integer", "minimum": 1, "maximum": 1000 },
			"backup": {
				"type": "object",
				"properties": {
					"enabled": { "type": "boolean" },
					"retentionDays": { "type": "integer", "minimum": 1 }
				}
			}
		}
	}`)

	if err := schema.Validate(pgSchema, []byte(`{"version":"16","storageGb":20,"backup":{"enabled":true,"retentionDays":7}}`)); err != nil {
		t.Fatalf("valid payload rejected: %v", err)
	}

	err := schema.Validate(pgSchema, []byte(`{"version":"14","storageGb":0,"extra":true}`))
	if err == nil {
		t.Fatal("expected validation error for invalid payload")
	}
	var ve *schema.ValidationError
	if !errors.As(err, &ve) {
		t.Fatalf("expected *schema.ValidationError, got %T: %v", err, err)
	}
	if len(ve.Errors) < 2 {
		t.Fatalf("expected multiple structured field errors, got %+v", ve.Errors)
	}

	// Empty schema allows empty settings.
	if err := schema.Validate(nil, nil); err != nil {
		t.Fatalf("empty schema/settings failed: %v", err)
	}

	// External $ref must be rejected.
	externalRefSchema := []byte(`{"$ref":"file:///etc/passwd"}`)
	if err := schema.Validate(externalRefSchema, []byte(`{}`)); err == nil {
		t.Fatal("expected external $ref schema to fail compilation")
	}
}

func TestDeepMergeObjects(t *testing.T) {
	base := []byte(`{"version":"16","storageGb":10,"backup":{"enabled":true,"retentionDays":7}}`)
	override := []byte(`{"storageGb":50,"backup":{"retentionDays":30}}`)

	merged, err := schema.DeepMergeObjects(base, override)
	if err != nil {
		t.Fatalf("DeepMergeObjects: %v", err)
	}

	var got map[string]any
	if err := json.Unmarshal(merged, &got); err != nil {
		t.Fatalf("unmarshal merged: %v", err)
	}
	if got["version"] != "16" || got["storageGb"] != float64(50) {
		t.Fatalf("merged top-level = %+v", got)
	}
	backup, ok := got["backup"].(map[string]any)
	if !ok || backup["enabled"] != true || backup["retentionDays"] != float64(30) {
		t.Fatalf("merged backup = %+v", got["backup"])
	}
}

func TestNormalizeAndMergeRejectTrailingJSON(t *testing.T) {
	t.Parallel()

	rejected := []struct {
		name string
		raw  string
	}{
		{name: "trailing object", raw: `{"a":1}{"b":2}`},
		{name: "trailing object with space", raw: `{"a":1} {"b":2}`},
		{name: "trailing number", raw: `{"a":1} 123`},
		{name: "trailing string", raw: `{"a":1} "extra"`},
		{name: "trailing boolean", raw: `{"a":1} true`},
		{name: "trailing null", raw: `{"a":1} null`},
		{name: "trailing garbage", raw: `{"a":1} xyz`},
		{name: "null with trailing object", raw: `null {"a":1}`},
	}

	for _, tc := range rejected {
		t.Run("NormalizeObject/"+tc.name, func(t *testing.T) {
			t.Parallel()
			_, err := schema.NormalizeObject([]byte(tc.raw))
			if err == nil {
				t.Fatalf("NormalizeObject(%q) succeeded, want trailing JSON error", tc.raw)
			}
			if !strings.Contains(err.Error(), "unexpected trailing data") {
				t.Fatalf("NormalizeObject(%q) error = %v, want substring %q", tc.raw, err, "unexpected trailing data")
			}
		})

		t.Run("DeepMergeObjects/base/"+tc.name, func(t *testing.T) {
			t.Parallel()
			_, err := schema.DeepMergeObjects([]byte(tc.raw), []byte(`{"b":2}`))
			if err == nil || !strings.Contains(err.Error(), "unexpected trailing data") {
				t.Fatalf("DeepMergeObjects(base=%q) error = %v, want trailing JSON error", tc.raw, err)
			}
		})

		t.Run("DeepMergeObjects/override/"+tc.name, func(t *testing.T) {
			t.Parallel()
			_, err := schema.DeepMergeObjects([]byte(`{"a":1}`), []byte(tc.raw))
			if err == nil || !strings.Contains(err.Error(), "unexpected trailing data") {
				t.Fatalf("DeepMergeObjects(override=%q) error = %v, want trailing JSON error", tc.raw, err)
			}
		})
	}

	t.Run("accepts trailing whitespace", func(t *testing.T) {
		t.Parallel()
		got, err := schema.NormalizeObject([]byte("{\"a\":1}  \n\t "))
		if err != nil {
			t.Fatalf("NormalizeObject with trailing whitespace failed: %v", err)
		}
		if string(got) != `{"a":1}` {
			t.Fatalf("NormalizeObject = %s, want %s", got, `{"a":1}`)
		}

		merged, err := schema.DeepMergeObjects([]byte("{\"a\":1}  \n\t "), []byte("{\"b\":2}\r\n\t "))
		if err != nil {
			t.Fatalf("DeepMergeObjects with trailing whitespace failed: %v", err)
		}
		var m map[string]any
		if err := json.Unmarshal(merged, &m); err != nil {
			t.Fatalf("unmarshal merged: %v", err)
		}
		if m["a"] != float64(1) || m["b"] != float64(2) {
			t.Fatalf("merged = %+v, want a=1 b=2", m)
		}
	})

	t.Run("rejects non-object JSON", func(t *testing.T) {
		t.Parallel()
		for _, raw := range []string{`[1,2]`, `"hello"`, `42`, `true`} {
			_, err := schema.NormalizeObject([]byte(raw))
			if err == nil || !strings.Contains(err.Error(), "must be a JSON object") {
				t.Fatalf("NormalizeObject(%q) error = %v, want must be a JSON object", raw, err)
			}
		}
	})
}
