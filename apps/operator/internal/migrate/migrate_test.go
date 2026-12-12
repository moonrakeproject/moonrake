package migrate_test

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/moonrakeproject/moonrake/apps/operator/internal/migrate"
	"github.com/moonrakeproject/moonrake/apps/operator/internal/schema"
)

func TestMigrateSettingsConnectRPCRoundTrip(t *testing.T) {
	const wantToken = "test-plugin-token-123"

	var gotPath, gotContentType, gotProto, gotToken string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		gotContentType = r.Header.Get("Content-Type")
		gotProto = r.Header.Get("Connect-Protocol-Version")
		gotToken = r.Header.Get(migrate.PluginTokenHeader)

		var req struct {
			ComponentType string `json:"componentType"`
			FromVersion   int32  `json:"fromVersion"`
			ToVersion     int32  `json:"toVersion"`
			SettingsJSON  string `json:"settingsJson"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		if req.ComponentType != "postgres" || req.FromVersion != 1 || req.ToVersion != 3 {
			http.Error(w, "unexpected request metadata", http.StatusBadRequest)
			return
		}

		var in map[string]any
		if err := json.Unmarshal([]byte(req.SettingsJSON), &in); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}

		migrated := map[string]any{
			"storageSize": in["storage"],
			"tier":        "starter",
			"port":        5432,
			"region":      "default",
		}
		outBytes, _ := json.Marshal(migrated)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]string{
			"settingsJson": string(outBytes),
		})
	}))
	defer srv.Close()

	targetSchema := []byte(`{
		"$schema": "https://json-schema.org/draft/2020-12/schema",
		"type": "object",
		"required": ["storageSize", "tier", "port", "region"],
		"properties": {
			"storageSize": { "type": "string" },
			"tier": { "type": "string", "enum": ["starter", "enterprise"] },
			"port": { "type": "integer", "minimum": 1 },
			"region": { "type": "string" }
		},
		"additionalProperties": false
	}`)

	out, err := migrate.Run(t.Context(), migrate.RunArgs{
		Endpoint:      srv.URL,
		Token:         wantToken,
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

	if gotPath != migrate.MigrateSettingsPath {
		t.Fatalf("path = %q, want %q", gotPath, migrate.MigrateSettingsPath)
	}
	if gotContentType != "application/json" || gotProto != "1" || gotToken != wantToken {
		t.Fatalf("headers mismatch: content-type=%q proto=%q token=%q", gotContentType, gotProto, gotToken)
	}
	if out["storageSize"] != "20Gi" || out["tier"] != "starter" || out["port"] != float64(5432) || out["region"] != "default" {
		t.Fatalf("unexpected migrated settings: %+v", out)
	}
}

func TestMigrateSettingsRejectsInvalidOutputAgainstTargetSchema(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]string{
			"settingsJson": `{"memory":"not-an-int"}`,
		})
	}))
	defer srv.Close()

	_, err := migrate.Run(t.Context(), migrate.RunArgs{
		Endpoint:      srv.URL,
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

func TestMigrateSettingsClassifiesUnavailableAndPermanentErrors(t *testing.T) {
	unavail := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusServiceUnavailable)
		_ = json.NewEncoder(w).Encode(map[string]string{
			"code":    "unavailable",
			"message": "pod starting",
		})
	}))
	defer unavail.Close()

	_, err := migrate.Run(t.Context(), migrate.RunArgs{
		Endpoint:      unavail.URL,
		ComponentType: "pg",
		FromVersion:   1,
		ToVersion:     2,
	})
	if !errors.Is(err, migrate.ErrBackendUnavailable) {
		t.Fatalf("expected ErrBackendUnavailable for 503, got: %v", err)
	}

	permanent := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusPreconditionFailed)
		_ = json.NewEncoder(w).Encode(map[string]string{
			"code":    "failed_precondition",
			"message": "no migration path from v1 to v3",
		})
	}))
	defer permanent.Close()

	_, err = migrate.Run(t.Context(), migrate.RunArgs{
		Endpoint:      permanent.URL,
		ComponentType: "pg",
		FromVersion:   1,
		ToVersion:     3,
	})
	if err == nil || errors.Is(err, migrate.ErrBackendUnavailable) || !strings.Contains(err.Error(), "no migration path") {
		t.Fatalf("expected permanent Connect error, got: %v", err)
	}

	slow := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		select {
		case <-time.After(500 * time.Millisecond):
		case <-r.Context().Done():
		}
	}))
	defer slow.Close()

	_, err = migrate.Run(t.Context(), migrate.RunArgs{
		Endpoint:      slow.URL,
		ComponentType: "pg",
		FromVersion:   1,
		ToVersion:     2,
		Timeout:       40 * time.Millisecond,
	})
	if !errors.Is(err, migrate.ErrBackendUnavailable) {
		t.Fatalf("expected ErrBackendUnavailable on timeout, got: %v", err)
	}
}

func TestMigrateSettingsSameVersionAndDowngrade(t *testing.T) {
	// Same version makes zero network calls and validates against schema.
	out, err := migrate.Run(t.Context(), migrate.RunArgs{
		ComponentType: "pg",
		FromVersion:   2,
		ToVersion:     2,
		Settings:      map[string]any{"storage": "10Gi"},
	})
	if err != nil || out["storage"] != "10Gi" {
		t.Fatalf("same-version run got (%+v, %v)", out, err)
	}

	// Downgrade rejected.
	if _, err := migrate.Run(t.Context(), migrate.RunArgs{
		ComponentType: "pg",
		FromVersion:   3,
		ToVersion:     2,
	}); err == nil || !strings.Contains(err.Error(), "downgrade") {
		t.Fatalf("expected downgrade error, got: %v", err)
	}

	// Missing endpoint when version bump needed.
	if _, err := migrate.Run(t.Context(), migrate.RunArgs{
		ComponentType: "pg",
		FromVersion:   1,
		ToVersion:     2,
	}); err == nil || !strings.Contains(err.Error(), "endpoint is empty") {
		t.Fatalf("expected empty endpoint error, got: %v", err)
	}
}
