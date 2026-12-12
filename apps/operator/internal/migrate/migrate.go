// Package migrate calls a plugin backend's ConnectRPC MigrateSettings RPC when
// a Moonrake plugin upgrades a component type's schema, and validates the result
// against the target JSON Schema 2020-12 in Go before the operator patches
// Kubernetes resources.
package migrate

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/moonrakeproject/moonrake/apps/operator/internal/schema"
)

const (
	// MigrateSettingsPath is the ConnectRPC unary path for MigrateSettings.
	MigrateSettingsPath = "/moonrake.plugin.v1.PluginService/MigrateSettings"
	// PluginTokenHeader carries the operator-generated shared token for plugin
	// backend requests.
	PluginTokenHeader = "X-Moonrake-Plugin-Token"
	// DefaultTimeout bounds a single MigrateSettings RPC call.
	DefaultTimeout = 10 * time.Second

	maxResponseBytes = 4 << 20 // 4 MiB safety cap on migrated settings JSON
)

// ErrValidationFailed indicates the migrated settings did not satisfy the
// target JSON Schema.
var ErrValidationFailed = errors.New("migrated settings failed schema validation")

// ErrBackendUnavailable indicates the plugin backend could not be reached or
// is temporarily unavailable (e.g. rolling out during upgrade), so callers
// should requeue without disrupting running workloads.
var ErrBackendUnavailable = errors.New("plugin backend unavailable for settings migration")

// RunArgs configures a single settings migration call against a plugin backend.
type RunArgs struct {
	// Endpoint is the base HTTP URL of the plugin backend service
	// (e.g. http://postgres.moonrake-plugin-postgres.svc:8080).
	Endpoint string
	// Token is the shared secret from moonrake-plugin-token sent in
	// X-Moonrake-Plugin-Token.
	Token string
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
	// HTTPClient optionally overrides the HTTP client (useful in tests).
	HTTPClient *http.Client
	// Timeout overrides DefaultTimeout when positive.
	Timeout time.Duration
}

type migrateSettingsRequest struct {
	ComponentType string `json:"componentType"`
	FromVersion   int32  `json:"fromVersion"`
	ToVersion     int32  `json:"toVersion"`
	SettingsJSON  string `json:"settingsJson"`
}

type migrateSettingsResponse struct {
	SettingsJSON string `json:"settingsJson"`
}

type connectErrorBody struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

// Run invokes the plugin backend's MigrateSettings ConnectRPC method to migrate
// args.Settings from args.FromVersion to args.ToVersion, then validates the
// returned settings against args.TargetSchema in Go.
func Run(ctx context.Context, args RunArgs) (map[string]any, error) {
	if args.ToVersion < args.FromVersion {
		return nil, fmt.Errorf("cannot downgrade settings for %q from v%d to v%d",
			args.ComponentType, args.FromVersion, args.ToVersion)
	}

	current := cloneMap(args.Settings)
	if args.FromVersion != args.ToVersion {
		if strings.TrimSpace(args.Endpoint) == "" {
			return nil, fmt.Errorf("plugin backend endpoint is empty; cannot migrate %q from v%d to v%d",
				args.ComponentType, args.FromVersion, args.ToVersion)
		}

		migrated, err := callMigrateRPC(ctx, args, current)
		if err != nil {
			return nil, err
		}
		current = migrated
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

func callMigrateRPC(ctx context.Context, args RunArgs, settings map[string]any) (map[string]any, error) {
	settingsBytes, err := json.Marshal(settings)
	if err != nil {
		return nil, fmt.Errorf("encode settings for migration: %w", err)
	}

	reqBody, err := json.Marshal(migrateSettingsRequest{
		ComponentType: args.ComponentType,
		FromVersion:   args.FromVersion,
		ToVersion:     args.ToVersion,
		SettingsJSON:  string(settingsBytes),
	})
	if err != nil {
		return nil, fmt.Errorf("encode MigrateSettings request: %w", err)
	}

	timeout := args.Timeout
	if timeout <= 0 {
		timeout = DefaultTimeout
	}
	callCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	url := strings.TrimRight(args.Endpoint, "/") + MigrateSettingsPath
	req, err := http.NewRequestWithContext(callCtx, http.MethodPost, url, bytes.NewReader(reqBody))
	if err != nil {
		return nil, fmt.Errorf("build MigrateSettings request: %w", err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Connect-Protocol-Version", "1")
	if args.Token != "" {
		req.Header.Set(PluginTokenHeader, args.Token)
	}

	httpClient := args.HTTPClient
	if httpClient == nil {
		httpClient = http.DefaultClient
	}

	resp, err := httpClient.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, fmt.Errorf("%w: %w", ErrBackendUnavailable, err)
	}
	defer func() { _ = resp.Body.Close() }()

	body, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBytes+1))
	if err != nil {
		return nil, fmt.Errorf("%w: read MigrateSettings response: %w", ErrBackendUnavailable, err)
	}
	if len(body) > maxResponseBytes {
		return nil, fmt.Errorf("MigrateSettings response exceeds %d bytes", maxResponseBytes)
	}

	if resp.StatusCode != http.StatusOK {
		return nil, classifyConnectError(resp.StatusCode, body)
	}

	var rpcResp migrateSettingsResponse
	if err := json.Unmarshal(body, &rpcResp); err != nil {
		return nil, fmt.Errorf("decode MigrateSettings response: %w", err)
	}

	if strings.TrimSpace(rpcResp.SettingsJSON) == "" {
		return map[string]any{}, nil
	}

	var decoded any
	if err := json.Unmarshal([]byte(rpcResp.SettingsJSON), &decoded); err != nil {
		return nil, fmt.Errorf("decode migrated settings JSON: %w", err)
	}
	out, ok := decoded.(map[string]any)
	if !ok {
		return nil, fmt.Errorf("MigrateSettings returned non-object JSON (%T)", decoded)
	}
	return out, nil
}

func classifyConnectError(statusCode int, body []byte) error {
	var cerr connectErrorBody
	_ = json.Unmarshal(body, &cerr)

	msg := cerr.Message
	if msg == "" {
		msg = strings.TrimSpace(string(body))
	}
	if msg == "" {
		msg = http.StatusText(statusCode)
	}

	isUnavailable := statusCode == http.StatusBadGateway ||
		statusCode == http.StatusServiceUnavailable ||
		statusCode == http.StatusGatewayTimeout ||
		cerr.Code == "unavailable" ||
		cerr.Code == "deadline_exceeded"
	if isUnavailable {
		return fmt.Errorf("%w: %s", ErrBackendUnavailable, msg)
	}
	if cerr.Code != "" {
		return fmt.Errorf("plugin MigrateSettings (%s): %s", cerr.Code, msg)
	}
	return fmt.Errorf("plugin MigrateSettings (HTTP %d): %s", statusCode, msg)
}

func cloneMap(in map[string]any) map[string]any {
	if len(in) == 0 {
		return map[string]any{}
	}
	raw, err := json.Marshal(in)
	if err != nil {
		return map[string]any{}
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil || out == nil {
		return map[string]any{}
	}
	return out
}
