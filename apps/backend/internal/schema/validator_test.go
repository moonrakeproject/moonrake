package schema_test

import (
	"encoding/json"
	"errors"
	"testing"

	"github.com/moonrakeproject/moonrake/apps/backend/internal/schema"
)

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
