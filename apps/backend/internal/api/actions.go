package api

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"connectrpc.com/connect"
	"google.golang.org/protobuf/types/known/structpb"
	corev1 "k8s.io/api/core/v1"
	k8serrors "k8s.io/apimachinery/pkg/api/errors"
	"sigs.k8s.io/controller-runtime/pkg/client"

	moonrakev1alpha1 "github.com/moonrakeproject/moonrake/apps/operator/api/v1alpha1"

	"github.com/moonrakeproject/moonrake/apps/backend/internal/authz"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/kube"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/platform/apierr"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/platform/httpx"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/pluginrpc"
	"github.com/moonrakeproject/moonrake/apps/backend/pkg/pluginv1"
)

const (
	labelComponentType     = "moonrake.io/component-type"
	annotationSettings     = "moonrake.io/settings"
	pluginUnavailableCode  = "PLUGIN_UNAVAILABLE"
	maxActionPayloadBytes  = 4 << 20 // 4 MiB
)

var settingVarRefPattern = regexp.MustCompile(`\$\{\{\s*([a-z0-9](?:[-a-z0-9]*[a-z0-9])?)\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}`)

// OutputsReader reads operator-managed sensitive outputs for a single
// Instance (<instance>-outputs Secret in <project>-<env>).
type OutputsReader interface {
	ReadInstanceOutputs(ctx context.Context, namespace, component string) (map[string]string, error)
}

// KubeOutputsReader reads ONLY the operator-managed <instance>-outputs Secret in
// an environment namespace (verified by app.kubernetes.io/managed-by:
// moonrake-operator), never arbitrary user Secrets.
type KubeOutputsReader struct {
	Reader client.Reader
}

func (r KubeOutputsReader) ReadInstanceOutputs(ctx context.Context, namespace, component string) (map[string]string, error) {
	if r.Reader == nil || namespace == "" || component == "" {
		return nil, nil
	}
	var secret corev1.Secret
	key := client.ObjectKey{Namespace: namespace, Name: component + moonrakev1alpha1.OutputsSecretSuffix}
	if err := r.Reader.Get(ctx, key, &secret); err != nil {
		if k8serrors.IsNotFound(err) {
			return nil, nil
		}
		return nil, err
	}
	if secret.Labels[moonrakev1alpha1.LabelManagedBy] != moonrakev1alpha1.ManagedByValue {
		return nil, nil
	}
	if len(secret.Data) == 0 {
		return nil, nil
	}
	out := make(map[string]string, len(secret.Data))
	for k, v := range secret.Data {
		out[k] = string(v)
	}
	return out, nil
}

func pluginActionSubresource(plugin, action string) string {
	return "plugin." + plugin + "." + action
}

type invokeActionResponse struct {
	Result json.RawMessage `json:"result"`
}

type streamEventPayload struct {
	Data         json.RawMessage `json:"data,omitempty"`
	BinaryBase64 string          `json:"binaryBase64,omitempty"`
}

type pluginUnavailableError struct {
	Code    string `json:"code"`
	Plugin  string `json:"plugin"`
	Message string `json:"message"`
}

type pluginUnavailableResponse struct {
	Error pluginUnavailableError `json:"error"`
}

func writePluginUnavailable(w http.ResponseWriter, plugin, msg string) {
	httpx.WriteJSON(w, http.StatusServiceUnavailable, pluginUnavailableResponse{
		Error: pluginUnavailableError{
			Code:    pluginUnavailableCode,
			Plugin:  plugin,
			Message: msg,
		},
	})
}

func (h *Handler) auditPluginAction(r *http.Request, id authz.Identity, status int, duration time.Duration) {
	slog.InfoContext(r.Context(), "audit",
		"type", "plugin_action",
		"actor", id.User,
		"method", id.Method,
		"project", r.PathValue("project"),
		"environment", r.PathValue("env"),
		"component", r.PathValue("component"),
		"plugin", r.PathValue("plugin"),
		"action", r.PathValue("action"),
		"status", status,
		"durationMs", duration.Milliseconds(),
	)
}

func (h *Handler) invokePluginAction(w http.ResponseWriter, r *http.Request) error {
	start := time.Now()
	id := identity(r.Context())
	status := http.StatusOK
	defer func() {
		h.auditPluginAction(r, id, status, time.Since(start))
	}()

	fail := func(err error) error {
		status = apierr.FromKube(err).Status
		return err
	}
	failUnavailable := func(plugin, msg string) error {
		status = http.StatusServiceUnavailable
		writePluginUnavailable(w, plugin, msg)
		return nil
	}

	project := r.PathValue("project")
	env := r.PathValue("env")
	componentName := r.PathValue("component")
	pluginName := r.PathValue("plugin")
	actionName := r.PathValue("action")
	envNS := moonrakev1alpha1.EnvironmentNamespace(project, env)

	var (
		devSess        = h.devTunnels.get(id.User, pluginName)
		actionDef      moonrakev1alpha1.PluginActionSummary
		componentTypes []moonrakev1alpha1.PluginComponentTypeSummary
		capabilities   []moonrakev1alpha1.PluginCapability
		endpoint       string
	)
	if devSess != nil {
		var ok bool
		actionDef, ok = findPluginAction(devSess.summaries.Actions, actionName)
		if !ok {
			return fail(apierr.NotFound(fmt.Sprintf("action %q not found on plugin %q", actionName, pluginName)))
		}
		componentTypes = devSess.summaries.ComponentTypes
		capabilities = devSess.summaries.DeclaredCapabilities
	} else {
		plugin, err := h.requirePlugin(r.Context(), pluginName)
		if err != nil {
			return fail(err)
		}
		if !pluginAllowsProject(plugin.Spec.Scope, project) {
			return fail(apierr.NotFound(fmt.Sprintf("plugin %q is not available in project %q", pluginName, project)))
		}
		if plugin.Spec.Enabled != nil && !*plugin.Spec.Enabled {
			return failUnavailable(pluginName, fmt.Sprintf("plugin %q is disabled", pluginName))
		}
		if plugin.Status.Phase != moonrakev1alpha1.PluginPhaseReady {
			return failUnavailable(pluginName, fmt.Sprintf("plugin %q is not ready (phase: %s)", pluginName, plugin.Status.Phase))
		}
		if strings.TrimSpace(plugin.Status.BackendEndpoint) == "" {
			return failUnavailable(pluginName, fmt.Sprintf("plugin %q has no backend endpoint", pluginName))
		}

		var ok bool
		actionDef, ok = findPluginAction(plugin.Status.Actions, actionName)
		if !ok {
			return fail(apierr.NotFound(fmt.Sprintf("action %q not found on plugin %q", actionName, pluginName)))
		}
		if h.actionProxy == nil {
			return failUnavailable(pluginName, "plugin action proxy is not configured")
		}
		componentTypes = plugin.Status.ComponentTypes
		capabilities = plugin.Spec.ApprovedCapabilities
		endpoint = plugin.Status.BackendEndpoint
	}

	proj, err := h.requireProject(r.Context(), project)
	if err != nil {
		return fail(err)
	}
	envObj, err := h.requireEnvironment(r.Context(), project, env)
	if err != nil {
		return fail(err)
	}
	comp, err := h.requireComponent(r.Context(), project, componentName)
	if err != nil {
		return fail(err)
	}
	var inst moonrakev1alpha1.Instance
	if err := h.discovery.Get(r.Context(), client.ObjectKey{Namespace: envNS, Name: componentName}, &inst); err != nil {
		if k8serrors.IsNotFound(err) {
			return fail(apierr.NotFound(fmt.Sprintf("instance %q not found in %s/%s", componentName, project, env)))
		}
		return fail(apierr.FromKube(err))
	}

	componentType := resolveActionComponentType(comp, &inst, componentTypes, actionDef)
	if !actionMatchesComponent(pluginName, actionDef, comp, &inst) {
		return fail(apierr.BadRequest(fmt.Sprintf("action %q on plugin %q does not apply to component %q", actionName, pluginName, componentName)))
	}

	payloadJSON, err := readActionPayload(r.Body)
	if err != nil {
		return fail(err)
	}

	actionCtx, err := h.buildActionContext(r, id, proj, envObj, comp, &inst, pluginName, componentType, capabilities, devSess != nil)
	if err != nil {
		return fail(err)
	}

	if actionDef.Streaming {
		var runStream func(func(*pluginv1.StreamActionResponse) error) error
		if devSess != nil {
			runStream = func(onEvent func(*pluginv1.StreamActionResponse) error) error {
				return devSess.streamAction(r.Context(), actionName, actionCtx, payloadJSON, onEvent)
			}
		} else {
			invokeArgs := pluginrpc.InvokeArgs{
				Plugin:      pluginName,
				Endpoint:    endpoint,
				Action:      actionName,
				Context:     actionCtx,
				PayloadJSON: payloadJSON,
			}
			runStream = func(onEvent func(*pluginv1.StreamActionResponse) error) error {
				return h.actionProxy.Stream(r.Context(), invokeArgs, onEvent)
			}
		}
		return h.streamPluginAction(w, r, pluginName, runStream, &status)
	}

	var result []byte
	if devSess != nil {
		result, err = devSess.invokeAction(r.Context(), actionName, actionCtx, payloadJSON)
	} else {
		result, err = h.actionProxy.Invoke(r.Context(), pluginrpc.InvokeArgs{
			Plugin:      pluginName,
			Endpoint:    endpoint,
			Action:      actionName,
			Context:     actionCtx,
			PayloadJSON: payloadJSON,
		})
	}
	if err != nil {
		return mapPluginActionError(w, pluginName, err, &status)
	}

	rawResult := bytes.TrimSpace(result)
	if len(rawResult) == 0 || !json.Valid(rawResult) {
		rawResult = []byte("null")
	}
	httpx.WriteJSON(w, http.StatusOK, invokeActionResponse{Result: json.RawMessage(rawResult)})
	return nil
}

func (h *Handler) streamPluginAction(
	w http.ResponseWriter,
	r *http.Request,
	pluginName string,
	runStream func(func(*pluginv1.StreamActionResponse) error) error,
	status *int,
) error {
	var (
		started bool
		rc      *http.ResponseController
	)

	err := runStream(func(msg *pluginv1.StreamActionResponse) error {
		if !started {
			rc = initSSE(w)
			started = true
		}
		evName := sanitizeSSEEvent(msg.GetEvent())
		if evName == "" {
			evName = "message"
		}
		payload := buildStreamEventPayload(msg)
		encoded, marshalErr := json.Marshal(payload)
		if marshalErr != nil {
			return marshalErr
		}
		if _, writeErr := fmt.Fprintf(w, "event: %s\ndata: %s\n\n", evName, encoded); writeErr != nil {
			return writeErr
		}
		if err := rc.Flush(); err != nil {
			return err
		}
		return nil
	})
	if err != nil {
		if r.Context().Err() != nil {
			return nil
		}
		if !started {
			return mapPluginActionError(w, pluginName, err, status)
		}
		// Headers were already sent as SSE; emit an error event and update audit status.
		var ae *apierr.APIError
		if isPluginUnavailableErr(err) {
			*status = http.StatusServiceUnavailable
			encoded, _ := json.Marshal(pluginUnavailableResponse{
				Error: pluginUnavailableError{
					Code:    pluginUnavailableCode,
					Plugin:  pluginName,
					Message: pluginUnavailableMessage(pluginName, err),
				},
			})
			_, _ = fmt.Fprintf(w, "event: error\ndata: %s\n\n", encoded)
			_ = rc.Flush()
			return nil
		}
		ae = mapConnectAPIError(err)
		*status = ae.Status
		encoded, _ := json.Marshal(map[string]any{"error": ae})
		_, _ = fmt.Fprintf(w, "event: error\ndata: %s\n\n", encoded)
		_ = rc.Flush()
		return nil
	}

	if !started {
		rc = initSSE(w)
		w.WriteHeader(http.StatusOK)
		_ = rc.Flush()
	}
	return nil
}

func mapPluginActionError(w http.ResponseWriter, pluginName string, err error, status *int) error {
	if isPluginUnavailableErr(err) {
		*status = http.StatusServiceUnavailable
		writePluginUnavailable(w, pluginName, pluginUnavailableMessage(pluginName, err))
		return nil
	}
	ae := mapConnectAPIError(err)
	*status = ae.Status
	return ae
}

func isPluginUnavailableErr(err error) bool {
	if errors.Is(err, pluginrpc.ErrPluginUnavailable) {
		return true
	}
	var ce *connect.Error
	if errors.As(err, &ce) {
		return ce.Code() == connect.CodeUnavailable || ce.Code() == connect.CodeDeadlineExceeded
	}
	return false
}

func pluginUnavailableMessage(pluginName string, err error) string {
	var ce *connect.Error
	if errors.As(err, &ce) && strings.TrimSpace(ce.Message()) != "" {
		return ce.Message()
	}
	return fmt.Sprintf("plugin %q is temporarily unavailable", pluginName)
}

func mapConnectAPIError(err error) *apierr.APIError {
	var ae *apierr.APIError
	if errors.As(err, &ae) {
		return ae
	}
	var ce *connect.Error
	if errors.As(err, &ce) {
		msg := ce.Message()
		switch ce.Code() {
		case connect.CodeInvalidArgument:
			return apierr.BadRequest(msg)
		case connect.CodeNotFound:
			return apierr.NotFound(msg)
		case connect.CodePermissionDenied:
			return apierr.Forbidden(msg)
		case connect.CodeUnauthenticated:
			return apierr.Unauthorized(msg)
		case connect.CodeAlreadyExists, connect.CodeFailedPrecondition, connect.CodeAborted:
			return apierr.Conflict(msg)
		default:
			return apierr.Internal(err)
		}
	}
	return apierr.Internal(err)
}

func (h *Handler) buildActionContext(
	r *http.Request,
	id authz.Identity,
	proj *moonrakev1alpha1.Project,
	envObj *moonrakev1alpha1.Environment,
	comp *moonrakev1alpha1.Component,
	inst *moonrakev1alpha1.Instance,
	pluginName string,
	componentType string,
	capabilities []moonrakev1alpha1.PluginCapability,
	isDev bool,
) (*pluginv1.ActionContext, error) {
	ctx := r.Context()
	envNS := moonrakev1alpha1.EnvironmentNamespace(proj.Name, envObj.Name)

	variables := make(map[string]string)
	outputs := make(map[string]string)

	// Lazily obtain per-user client and cache Secrets for secretRef resolution.
	var (
		userCl      *kube.UserClient
		userClTried bool
		secretCache = make(map[string]*corev1.Secret)
		refCache    = make(map[string]*moonrakev1alpha1.Instance)
	)
	readSecretKey := func(secretName, key string) (string, bool) {
		if !userClTried {
			userClTried = true
			if uc, err := h.userClient(r); err == nil {
				userCl = uc
			}
		}
		if userCl == nil {
			return "", false
		}
		sec, cached := secretCache[secretName]
		if !cached {
			var fetched corev1.Secret
			if err := userCl.Client.Get(ctx, client.ObjectKey{Namespace: envNS, Name: secretName}, &fetched); err != nil {
				secretCache[secretName] = nil
				return "", false
			}
			sec = &fetched
			secretCache[secretName] = sec
		}
		if sec == nil {
			return "", false
		}
		val, ok := sec.Data[key]
		if !ok {
			return "", false
		}
		return string(val), true
	}

	readComponentOutput := func(ref *moonrakev1alpha1.ComponentRef) (string, bool) {
		other, cached := refCache[ref.Name]
		if !cached {
			var fetched moonrakev1alpha1.Instance
			if err := h.discovery.Get(ctx, client.ObjectKey{Namespace: envNS, Name: ref.Name}, &fetched); err != nil {
				refCache[ref.Name] = nil
				return "", false
			}
			other = &fetched
			refCache[ref.Name] = other
		}
		if other == nil {
			return "", false
		}
		if other.Status.Outputs != nil {
			switch ref.Output {
			case moonrakev1alpha1.OutputHost:
				if other.Status.Outputs.Host != "" {
					return other.Status.Outputs.Host, true
				}
			case moonrakev1alpha1.OutputPort:
				if other.Status.Outputs.Port > 0 {
					return strconv.Itoa(int(other.Status.Outputs.Port)), true
				}
			case moonrakev1alpha1.OutputInternalURL:
				if other.Status.Outputs.InternalURL != "" {
					return other.Status.Outputs.InternalURL, true
				}
			case moonrakev1alpha1.OutputURL:
				if other.Status.Outputs.URL != "" {
					return other.Status.Outputs.URL, true
				}
			}
		}
		if ov, ok := other.Status.ComponentOutputs[string(ref.Output)]; ok && !ov.Sensitive && ov.Value != "" {
			return ov.Value, true
		}
		return "", false
	}

	applyEnvVars := func(vars []moonrakev1alpha1.EnvVar) {
		for _, ev := range vars {
			if ev.Name == "" {
				continue
			}
			if ev.Value != nil {
				variables[ev.Name] = *ev.Value
				continue
			}
			if ev.ValueFrom == nil {
				continue
			}
			if ev.ValueFrom.ComponentRef != nil {
				if v, ok := readComponentOutput(ev.ValueFrom.ComponentRef); ok {
					variables[ev.Name] = v
				}
			} else if ev.ValueFrom.SecretRef != nil {
				if v, ok := readSecretKey(ev.ValueFrom.SecretRef.Name, ev.ValueFrom.SecretRef.Key); ok {
					variables[ev.Name] = v
				}
			}
		}
	}

	applyEnvVars(proj.Spec.Variables)
	applyEnvVars(envObj.Spec.Variables)
	applyEnvVars(comp.Spec.Env)
	applyEnvVars(inst.Spec.Env)

	if inst.Status.Outputs != nil {
		if inst.Status.Outputs.Host != "" {
			outputs["host"] = inst.Status.Outputs.Host
		}
		if inst.Status.Outputs.Port > 0 {
			outputs["port"] = strconv.Itoa(int(inst.Status.Outputs.Port))
		}
		if inst.Status.Outputs.InternalURL != "" {
			outputs["internalUrl"] = inst.Status.Outputs.InternalURL
		}
		if inst.Status.Outputs.URL != "" {
			outputs["url"] = inst.Status.Outputs.URL
		}
	}
	for k, ov := range inst.Status.ComponentOutputs {
		if !ov.Sensitive && ov.Value != "" {
			outputs[k] = ov.Value
		}
	}

	if h.outputs != nil && comp.Spec.Plugin != "" && comp.Spec.Plugin == pluginName {
		sensitiveOutputs, err := h.outputs.ReadInstanceOutputs(ctx, envNS, comp.Name)
		if err != nil {
			return nil, apierr.Internal(fmt.Errorf("read instance outputs: %w", err))
		}
		for k, v := range sensitiveOutputs {
			outputs[k] = v
		}
	}

	settingsStruct, err := mergeActionSettings(comp, inst, readComponentOutput)
	if err != nil {
		return nil, apierr.Internal(err)
	}

	actionCtx := &pluginv1.ActionContext{
		Project:       proj.Name,
		Environment:   envObj.Name,
		Namespace:     envNS,
		Component:     comp.Name,
		ComponentType: componentType,
		Actor: &pluginv1.ActionActor{
			User:   id.User,
			Groups: slices.Clone(id.Groups),
		},
		Settings:  settingsStruct,
		Variables: variables,
		Outputs:   outputs,
	}

	if len(capabilities) > 0 {
		token, err := h.MintPlatformToken(PlatformTokenClaims{
			Project:      proj.Name,
			Environment:  envObj.Name,
			Namespace:    envNS,
			Component:    comp.Name,
			Plugin:       pluginName,
			Capabilities: slices.Clone(capabilities),
		})
		if err != nil {
			return nil, apierr.Internal(err)
		}
		actionCtx.PlatformUrl = h.platformCallbackURLForRequest(r, isDev)
		actionCtx.PlatformToken = token
	}

	return actionCtx, nil
}

func mergeActionSettings(
	comp *moonrakev1alpha1.Component,
	inst *moonrakev1alpha1.Instance,
	readComponentOutput func(*moonrakev1alpha1.ComponentRef) (string, bool),
) (*structpb.Struct, error) {
	merged := make(map[string]any)
	mergeRaw := func(raw []byte) {
		raw = bytes.TrimSpace(raw)
		if len(raw) == 0 {
			return
		}
		var obj map[string]any
		if err := json.Unmarshal(raw, &obj); err != nil {
			return
		}
		deepMergeMap(merged, obj)
	}
	if comp.Spec.Settings != nil {
		mergeRaw(comp.Spec.Settings.Raw)
	}
	if raw := comp.Annotations[annotationSettings]; raw != "" {
		mergeRaw([]byte(raw))
	}
	if inst.Spec.Settings != nil {
		mergeRaw(inst.Spec.Settings.Raw)
	}
	if raw := inst.Annotations[annotationSettings]; raw != "" {
		mergeRaw([]byte(raw))
	}
	if readComponentOutput != nil {
		resolveSettingsVarRefs(merged, readComponentOutput)
	}
	return structpb.NewStruct(merged)
}

func resolveSettingsVarRefs(
	m map[string]any,
	readComponentOutput func(*moonrakev1alpha1.ComponentRef) (string, bool),
) {
	for k, v := range m {
		m[k] = resolveSettingValueVarRefs(v, readComponentOutput)
	}
}

func resolveSettingValueVarRefs(
	v any,
	readComponentOutput func(*moonrakev1alpha1.ComponentRef) (string, bool),
) any {
	switch val := v.(type) {
	case string:
		if !strings.Contains(val, "${{") {
			return val
		}
		return settingVarRefPattern.ReplaceAllStringFunc(val, func(match string) string {
			sub := settingVarRefPattern.FindStringSubmatch(match)
			if len(sub) != 3 {
				return match
			}
			resolved, ok := readComponentOutput(&moonrakev1alpha1.ComponentRef{
				Name:   sub[1],
				Output: moonrakev1alpha1.ComponentOutput(sub[2]),
			})
			if !ok {
				return match
			}
			return resolved
		})
	case map[string]any:
		resolveSettingsVarRefs(val, readComponentOutput)
		return val
	case []any:
		for i, elem := range val {
			val[i] = resolveSettingValueVarRefs(elem, readComponentOutput)
		}
		return val
	default:
		return v
	}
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

func actionMatchesComponent(
	pluginName string,
	action moonrakev1alpha1.PluginActionSummary,
	comp *moonrakev1alpha1.Component,
	inst *moonrakev1alpha1.Instance,
) bool {
	compPlugin := comp.Spec.Plugin
	compType := firstNonEmpty(comp.Spec.ComponentType, comp.Labels[labelComponentType], inst.Labels[labelComponentType])

	if len(action.ComponentTypes) == 0 {
		return compPlugin != "" && compPlugin == pluginName
	}

	for _, target := range action.ComponentTypes {
		if target == "*" {
			return true
		}
		if targetPlugin, targetType, qualified := strings.Cut(target, "/"); qualified {
			if compPlugin == targetPlugin && compType == targetType {
				return true
			}
			continue
		}
		if compPlugin == pluginName && compType == target {
			return true
		}
	}
	return false
}

func resolveActionComponentType(
	comp *moonrakev1alpha1.Component,
	inst *moonrakev1alpha1.Instance,
	componentTypes []moonrakev1alpha1.PluginComponentTypeSummary,
	action moonrakev1alpha1.PluginActionSummary,
) string {
	if ct := firstNonEmpty(comp.Spec.ComponentType, comp.Labels[labelComponentType], inst.Labels[labelComponentType]); ct != "" {
		return ct
	}
	if comp.Spec.Plugin == "" {
		return "app"
	}
	if len(action.ComponentTypes) > 0 && action.ComponentTypes[0] != "*" {
		return action.ComponentTypes[0]
	}
	if len(componentTypes) > 0 {
		return componentTypes[0].ID
	}
	return ""
}

func findPluginAction(actions []moonrakev1alpha1.PluginActionSummary, id string) (moonrakev1alpha1.PluginActionSummary, bool) {
	for _, a := range actions {
		if a.ID == id {
			return a, true
		}
	}
	return moonrakev1alpha1.PluginActionSummary{}, false
}

func readActionPayload(body io.Reader) (string, error) {
	if body == nil {
		return "{}", nil
	}
	data, err := io.ReadAll(io.LimitReader(body, maxActionPayloadBytes+1))
	if err != nil {
		return "", apierr.BadRequest("failed to read request body: " + err.Error())
	}
	if len(data) > maxActionPayloadBytes {
		return "", apierr.BadRequest("request payload exceeds maximum allowed size")
	}
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 {
		return "{}", nil
	}
	if !json.Valid(trimmed) {
		return "", apierr.BadRequest("invalid JSON body")
	}
	return string(trimmed), nil
}

func sanitizeSSEEvent(ev string) string {
	ev = strings.TrimSpace(ev)
	ev = strings.ReplaceAll(ev, "\r", "")
	ev = strings.ReplaceAll(ev, "\n", "")
	return ev
}

func buildStreamEventPayload(msg *pluginv1.StreamActionResponse) streamEventPayload {
	var p streamEventPayload
	if raw := bytes.TrimSpace([]byte(msg.GetDataJson())); len(raw) > 0 {
		if json.Valid(raw) {
			p.Data = json.RawMessage(raw)
		} else {
			if encoded, err := json.Marshal(string(raw)); err == nil {
				p.Data = json.RawMessage(encoded)
			}
		}
	}
	if chunk := msg.GetBinaryChunk(); len(chunk) > 0 {
		p.BinaryBase64 = base64.StdEncoding.EncodeToString(chunk)
	}
	return p
}
