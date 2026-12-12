package schema_test

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/moonrakeproject/moonrake/apps/operator/internal/schema"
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
