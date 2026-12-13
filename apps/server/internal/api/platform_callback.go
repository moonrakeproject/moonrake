package api

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"regexp"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/moonrakeproject/moonrake/apps/server/internal/platform/apierr"
	"github.com/moonrakeproject/moonrake/apps/server/internal/platform/httpx"
	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/packages/core/oci"
	"github.com/moonrakeproject/moonrake/packages/core/schema"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
)

const (
	platformCallbackPathPrefix = "/internal/plugin-callback"
	defaultPlatformTokenTTL    = 5 * time.Minute
	maxCallbackBodyBytes       = 1 << 20 // 1 MiB
	maxTaskNameLen             = 63
)

var taskNameRegexp = regexp.MustCompile(`^[a-z0-9]([-a-z0-9]*[a-z0-9])?$`)

// PlatformTokenClaims binds a short-lived plugin platform callback token to a
// single component instance, plugin, and set of approved capabilities.
type PlatformTokenClaims struct {
	Project      string                  `json:"project"`
	Environment  string                  `json:"environment"`
	Namespace    string                  `json:"namespace"`
	Component    string                  `json:"component"`
	Plugin       string                  `json:"plugin"`
	Capabilities []spec.PluginCapability `json:"capabilities"`
	Exp          int64                   `json:"exp"`
}

type platformPodSummary struct {
	Name      string `json:"name"`
	Phase     string `json:"phase"`
	Ready     bool   `json:"ready"`
	Restarts  int32  `json:"restarts"`
	Image     string `json:"image"`
	StartedAt string `json:"startedAt,omitempty"`
}

type platformComponentStatus struct {
	Revision          int32                `json:"revision"`
	Image             string               `json:"image"`
	DesiredReplicas   int32                `json:"desiredReplicas"`
	ReadyReplicas     int32                `json:"readyReplicas"`
	AvailableReplicas int32                `json:"availableReplicas"`
	UpdatedReplicas   int32                `json:"updatedReplicas"`
	Pods              []platformPodSummary `json:"pods"`
}

type platformRevisionSummary struct {
	Revision  int32          `json:"revision"`
	Image     string         `json:"image"`
	Settings  map[string]any `json:"settings"`
	CreatedAt string         `json:"createdAt"`
}

type platformRollbackRequest struct {
	Revision int32 `json:"revision"`
}

type runPlatformJobRequest struct {
	Name                    string            `json:"name,omitempty"`
	Image                   string            `json:"image"`
	Command                 []string          `json:"command,omitempty"`
	Args                    []string          `json:"args,omitempty"`
	Env                     map[string]string `json:"env,omitempty"`
	SecretEnv               map[string]string `json:"secretEnv,omitempty"`
	Labels                  map[string]string `json:"labels,omitempty"`
	TTLSecondsAfterFinished *int32            `json:"ttlSecondsAfterFinished,omitempty"`
}

type platformJobInfo struct {
	Name        string            `json:"name"`
	Phase       string            `json:"phase"`
	JobName     string            `json:"jobName,omitempty"`
	Labels      map[string]string `json:"labels"`
	CreatedAt   string            `json:"createdAt"`
	StartedAt   string            `json:"startedAt,omitempty"`
	CompletedAt string            `json:"completedAt,omitempty"`
	Active      int32             `json:"active"`
	Succeeded   int32             `json:"succeeded"`
	Failed      int32             `json:"failed"`
	Message     string            `json:"message,omitempty"`
}

func generateRandomPlatformKey() []byte {
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		panic("failed to generate platform callback signing key: " + err.Error())
	}
	return key
}

func (h *Handler) platformNow() time.Time {
	if h.platformClock != nil {
		return h.platformClock()
	}
	return time.Now()
}

// MintPlatformToken creates an HMAC-SHA256 signed bearer token scoped to claims.
// If claims.Exp is zero, a default 5-minute TTL is applied.
func (h *Handler) MintPlatformToken(claims PlatformTokenClaims) (string, error) {
	if len(h.platformKey) == 0 {
		return "", errors.New("platform callback signing key is not configured")
	}
	if claims.Namespace == "" && claims.Project != "" && claims.Environment != "" {
		claims.Namespace = envNamespaceName(claims.Project, claims.Environment)
	}
	if claims.Exp == 0 {
		claims.Exp = h.platformNow().Add(defaultPlatformTokenTTL).Unix()
	}
	payload, err := json.Marshal(claims)
	if err != nil {
		return "", fmt.Errorf("marshal platform token claims: %w", err)
	}
	payloadB64 := base64.RawURLEncoding.EncodeToString(payload)
	mac := computePlatformHMAC(h.platformKey, payloadB64)
	sigB64 := base64.RawURLEncoding.EncodeToString(mac)
	return payloadB64 + "." + sigB64, nil
}

// VerifyPlatformToken verifies the HMAC-SHA256 signature and expiry of token.
func (h *Handler) VerifyPlatformToken(token string) (*PlatformTokenClaims, error) {
	if len(h.platformKey) == 0 {
		return nil, apierr.Unauthorized("platform callback signing key is not configured")
	}
	payloadB64, sigB64, ok := strings.Cut(token, ".")
	if !ok || payloadB64 == "" || sigB64 == "" || strings.ContainsRune(sigB64, '.') {
		return nil, apierr.Unauthorized("malformed platform token")
	}
	gotMAC, err := base64.RawURLEncoding.DecodeString(sigB64)
	if err != nil {
		return nil, apierr.Unauthorized("malformed platform token signature")
	}
	expectedMAC := computePlatformHMAC(h.platformKey, payloadB64)
	if !hmac.Equal(gotMAC, expectedMAC) {
		return nil, apierr.Unauthorized("invalid platform token signature")
	}
	payload, err := base64.RawURLEncoding.DecodeString(payloadB64)
	if err != nil {
		return nil, apierr.Unauthorized("malformed platform token payload")
	}
	var claims PlatformTokenClaims
	if err := json.Unmarshal(payload, &claims); err != nil {
		return nil, apierr.Unauthorized("invalid platform token claims")
	}
	if claims.Project == "" || claims.Environment == "" || claims.Component == "" || claims.Plugin == "" || claims.Exp <= 0 {
		return nil, apierr.Unauthorized("incomplete platform token claims")
	}
	if claims.Namespace == "" {
		claims.Namespace = envNamespaceName(claims.Project, claims.Environment)
	}
	if h.platformNow().Unix() >= claims.Exp {
		return nil, apierr.Unauthorized("platform token expired")
	}
	return &claims, nil
}

func computePlatformHMAC(key []byte, payloadB64 string) []byte {
	mac := hmac.New(sha256.New, key)
	_, _ = mac.Write([]byte(payloadB64))
	return mac.Sum(nil)
}

func extractBearerToken(r *http.Request) (string, bool) {
	hdr := strings.TrimSpace(r.Header.Get("Authorization"))
	if hdr == "" {
		return "", false
	}
	scheme, token, ok := strings.Cut(hdr, " ")
	if !ok || !strings.EqualFold(scheme, "Bearer") {
		return "", false
	}
	token = strings.TrimSpace(token)
	if token == "" {
		return "", false
	}
	return token, true
}

func (h *Handler) platformCallbackURLForRequest(r *http.Request, isDev bool) string {
	requestOrigin := func() string {
		if r == nil || strings.TrimSpace(r.Host) == "" {
			return ""
		}
		scheme := "http"
		if r.TLS != nil || strings.EqualFold(strings.TrimSpace(r.Header.Get("X-Forwarded-Proto")), "https") {
			scheme = "https"
		}
		return scheme + "://" + r.Host
	}

	var base string
	if isDev {
		base = requestOrigin()
	}
	if base == "" && strings.TrimSpace(h.internalURL) != "" {
		base = strings.TrimRight(strings.TrimSpace(h.internalURL), "/")
	}
	if base == "" {
		base = requestOrigin()
	}
	if base == "" {
		base = "http://127.0.0.1:8080"
	}
	if strings.HasSuffix(base, platformCallbackPathPrefix) {
		return base
	}
	return base + platformCallbackPathPrefix
}

func (h *Handler) registerPlatformCallbackRoutes(mux *http.ServeMux) {
	mux.Handle(
		"GET "+platformCallbackPathPrefix+"/component/status",
		h.servePlatformCallback(spec.PluginCapabilityComponentRead, h.platformComponentStatus),
	)
	mux.Handle(
		"GET "+platformCallbackPathPrefix+"/component/revisions",
		h.servePlatformCallback(spec.PluginCapabilityComponentRead, h.platformComponentRevisions),
	)
	mux.Handle(
		"PATCH "+platformCallbackPathPrefix+"/component/settings",
		h.servePlatformCallback(spec.PluginCapabilityComponentWrite, h.platformPatchComponentSettings),
	)
	mux.Handle(
		"POST "+platformCallbackPathPrefix+"/component/rollback",
		h.servePlatformCallback(spec.PluginCapabilityComponentWrite, h.platformRollbackComponent),
	)
	mux.Handle(
		"POST "+platformCallbackPathPrefix+"/jobs",
		h.servePlatformCallback(spec.PluginCapabilityJobsRun, h.platformRunJob),
	)
	mux.Handle(
		"GET "+platformCallbackPathPrefix+"/jobs",
		h.servePlatformCallback(spec.PluginCapabilityJobsRun, h.platformListJobs),
	)
}

func (h *Handler) servePlatformCallback(
	requiredCap spec.PluginCapability,
	fn func(http.ResponseWriter, *http.Request, *PlatformTokenClaims) error,
) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		token, ok := extractBearerToken(r)
		if !ok {
			httpx.WriteError(w, r, apierr.Unauthorized("missing platform bearer token"))
			return
		}
		claims, err := h.VerifyPlatformToken(token)
		if err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		if !slices.Contains(claims.Capabilities, requiredCap) {
			httpx.WriteError(w, r, apierr.Forbidden(fmt.Sprintf("plugin %q lacks required capability %q", claims.Plugin, requiredCap)))
			return
		}
		if err := fn(w, r, claims); err != nil {
			httpx.WriteError(w, r, err)
		}
	})
}

func (h *Handler) platformComponentStatus(w http.ResponseWriter, r *http.Request, claims *PlatformTokenClaims) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	sysCtx := spec.WithoutIdentity(r.Context())
	inst, err := st.Instances().Get(sysCtx, claims.Project, claims.Environment, claims.Component)
	if err != nil {
		if errors.Is(err, driver.ErrNotFound) {
			return apierr.NotFound(fmt.Sprintf("instance %q not found in %s/%s", claims.Component, claims.Project, claims.Environment))
		}
		return apierr.FromDriver(err)
	}

	resp := platformComponentStatus{
		Image:         inst.Status.Image,
		ReadyReplicas: inst.Status.ReadyReplicas,
		Pods:          []platformPodSummary{},
	}
	if rt := inst.Status.Runtime; rt != nil {
		resp.Revision = rt.Revision
		if rt.Image != "" {
			resp.Image = rt.Image
		}
		resp.DesiredReplicas = rt.DesiredReplicas
		resp.ReadyReplicas = rt.ReadyReplicas
		resp.AvailableReplicas = rt.AvailableReplicas
		resp.UpdatedReplicas = rt.UpdatedReplicas
		if len(rt.Replicas) > 0 {
			resp.Pods = make([]platformPodSummary, 0, len(rt.Replicas))
			for _, p := range rt.Replicas {
				summary := platformPodSummary{
					Name:     p.Name,
					Phase:    p.Phase,
					Ready:    p.Ready,
					Restarts: p.Restarts,
					Image:    p.Image,
				}
				if p.StartedAt != nil && !p.StartedAt.IsZero() {
					summary.StartedAt = p.StartedAt.UTC().Format(time.RFC3339)
				}
				resp.Pods = append(resp.Pods, summary)
			}
		}
	}

	httpx.WriteJSON(w, http.StatusOK, resp)
	return nil
}

func (h *Handler) platformComponentRevisions(w http.ResponseWriter, r *http.Request, claims *PlatformTokenClaims) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	sysCtx := spec.WithoutIdentity(r.Context())
	inst, err := st.Instances().Get(sysCtx, claims.Project, claims.Environment, claims.Component)
	if err != nil {
		if errors.Is(err, driver.ErrNotFound) {
			return apierr.NotFound(fmt.Sprintf("instance %q not found in %s/%s", claims.Component, claims.Project, claims.Environment))
		}
		return apierr.FromDriver(err)
	}

	out := make([]platformRevisionSummary, 0, len(inst.Status.Revisions))
	for _, rev := range inst.Status.Revisions {
		out = append(out, toPlatformRevisionSummary(rev))
	}
	httpx.WriteJSON(w, http.StatusOK, out)
	return nil
}

func (h *Handler) platformPatchComponentSettings(w http.ResponseWriter, r *http.Request, claims *PlatformTokenClaims) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	rawBody, err := io.ReadAll(io.LimitReader(r.Body, maxCallbackBodyBytes+1))
	if err != nil {
		return apierr.BadRequest("failed to read settings patch body: " + err.Error())
	}
	if len(rawBody) > maxCallbackBodyBytes {
		return apierr.BadRequest("settings patch exceeds maximum allowed size")
	}
	trimmedBody := bytes.TrimSpace(rawBody)
	if len(trimmedBody) == 0 {
		return apierr.BadRequest("settings patch body is required")
	}
	normalizedPatch, err := schema.NormalizeObject(trimmedBody)
	if err != nil {
		return apierr.BadRequest("invalid settings patch: " + err.Error())
	}

	sysCtx := spec.WithoutIdentity(r.Context())
	inst, err := st.Instances().Get(sysCtx, claims.Project, claims.Environment, claims.Component)
	if err != nil {
		if errors.Is(err, driver.ErrNotFound) {
			return apierr.NotFound(fmt.Sprintf("instance %q not found in %s/%s", claims.Component, claims.Project, claims.Environment))
		}
		return apierr.FromDriver(err)
	}

	mergedInstSettings, err := schema.DeepMergeObjects(inst.Spec.Settings, normalizedPatch)
	if err != nil {
		return apierr.BadRequest("invalid settings patch: " + err.Error())
	}

	if err := h.validateCallbackSettingsIfSchemaAvailable(sysCtx, st, claims, inst, mergedInstSettings); err != nil {
		return err
	}

	inst.Spec.Settings = json.RawMessage(mergedInstSettings)
	if _, err := st.Instances().Update(sysCtx, inst); err != nil {
		return apierr.FromDriver(err)
	}

	httpx.NoContent(w)
	return nil
}

func (h *Handler) validateCallbackSettingsIfSchemaAvailable(
	ctx context.Context,
	st driver.State,
	claims *PlatformTokenClaims,
	inst spec.Instance,
	instSettings []byte,
) error {
	if h.plugins == nil || claims.Project == "" {
		return nil
	}
	comp, err := st.Components().Get(ctx, claims.Project, claims.Component)
	if err != nil {
		return nil
	}
	if comp.Spec.Plugin == "" || comp.Spec.ComponentType == "" {
		return nil
	}
	plugin, err := st.Plugins().Get(ctx, comp.Spec.Plugin)
	if err != nil {
		return nil
	}

	ref, err := oci.RefWithDigest(plugin.Spec.Ref, plugin.Status.ResolvedDigest)
	if err != nil {
		return nil
	}
	assets, err := h.fetchPluginAssets(ctx, plugin, ref)
	if err != nil || assets == nil || assets.Manifest == nil {
		return nil
	}

	provider := effectiveInstanceProvider(inst, comp)
	var rawSchema []byte
	for _, ct := range assets.Manifest.ComponentTypes {
		if ct.ID == comp.Spec.ComponentType {
			rawSchema = bytes.TrimSpace(ct.EffectiveSettingsSchema(provider))
			break
		}
	}
	if len(rawSchema) == 0 || bytes.Equal(rawSchema, []byte("null")) {
		return nil
	}

	effectiveSettings, err := schema.DeepMergeObjects(comp.Spec.Settings, instSettings)
	if err != nil {
		return apierr.BadRequest("invalid settings: " + err.Error())
	}
	if err := schema.Validate(rawSchema, effectiveSettings); err != nil {
		var ve *schema.ValidationError
		if errors.As(err, &ve) {
			return apierr.BadRequestWithDetails("settings validation failed: "+ve.Error(), ve.Errors)
		}
		return apierr.Internal(err)
	}
	return nil
}

func (h *Handler) platformRollbackComponent(w http.ResponseWriter, r *http.Request, claims *PlatformTokenClaims) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	var req platformRollbackRequest
	if err := httpx.DecodeJSON(r, &req); err != nil {
		return err
	}
	if req.Revision < 1 {
		return apierr.BadRequest("revision must be >= 1")
	}

	sysCtx := spec.WithoutIdentity(r.Context())
	inst, err := st.Instances().Get(sysCtx, claims.Project, claims.Environment, claims.Component)
	if err != nil {
		if errors.Is(err, driver.ErrNotFound) {
			return apierr.NotFound(fmt.Sprintf("instance %q not found in %s/%s", claims.Component, claims.Project, claims.Environment))
		}
		return apierr.FromDriver(err)
	}

	var target *spec.InstanceRevisionSummary
	for i := range inst.Status.Revisions {
		if inst.Status.Revisions[i].Revision == req.Revision {
			target = &inst.Status.Revisions[i]
			break
		}
	}
	if target == nil {
		return apierr.NotFound(fmt.Sprintf("revision %d not found for component %q", req.Revision, claims.Component))
	}

	if len(target.Settings) > 0 {
		inst.Spec.Settings = json.RawMessage(slices.Clone(target.Settings))
	} else {
		inst.Spec.Settings = nil
	}
	if _, err := st.Instances().Update(sysCtx, inst); err != nil {
		return apierr.FromDriver(err)
	}

	httpx.WriteJSON(w, http.StatusOK, toPlatformRevisionSummary(*target))
	return nil
}

func (h *Handler) platformRunJob(w http.ResponseWriter, r *http.Request, claims *PlatformTokenClaims) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	var req runPlatformJobRequest
	if err := httpx.DecodeJSON(r, &req); err != nil {
		return err
	}
	image := strings.TrimSpace(req.Image)
	if image == "" {
		return apierr.BadRequest("image is required")
	}
	if req.TTLSecondsAfterFinished != nil && *req.TTLSecondsAfterFinished < 0 {
		return apierr.BadRequest("ttlSecondsAfterFinished must be >= 0")
	}

	taskName, err := resolveTaskName(claims.Component, req.Name)
	if err != nil {
		return err
	}

	metaLabels := make(map[string]string, len(req.Labels)+4)
	maps.Copy(metaLabels, req.Labels)
	metaLabels[labelComponent] = claims.Component
	metaLabels[labelPlugin] = claims.Plugin
	if claims.Project != "" {
		metaLabels[labelProject] = claims.Project
	}
	if claims.Environment != "" {
		metaLabels[labelEnvironment] = claims.Environment
	}

	task := spec.Task{
		Name:        taskName,
		Project:     claims.Project,
		Environment: claims.Environment,
		Labels:      metaLabels,
		CreatedAt:   h.platformNow().UTC(),
		Spec: spec.TaskSpec{
			Component:               claims.Component,
			Plugin:                  claims.Plugin,
			Image:                   image,
			Command:                 slices.Clone(req.Command),
			Args:                    slices.Clone(req.Args),
			Env:                     maps.Clone(req.Env),
			SecretEnv:               maps.Clone(req.SecretEnv),
			Labels:                  maps.Clone(req.Labels),
			TTLSecondsAfterFinished: req.TTLSecondsAfterFinished,
		},
	}

	sysCtx := spec.WithoutIdentity(r.Context())
	created, err := st.Tasks().Create(sysCtx, task)
	if err != nil {
		return apierr.FromDriver(err)
	}

	httpx.WriteJSON(w, http.StatusCreated, toPlatformJobInfo(created, h.platformNow()))
	return nil
}

func (h *Handler) platformListJobs(w http.ResponseWriter, r *http.Request, claims *PlatformTokenClaims) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	sysCtx := spec.WithoutIdentity(r.Context())
	items, err := st.Tasks().List(sysCtx, claims.Project, claims.Environment)
	if err != nil {
		return apierr.FromDriver(err)
	}

	matched := make([]spec.Task, 0, len(items))
	for _, t := range items {
		if t.Spec.Component == claims.Component && t.Spec.Plugin == claims.Plugin {
			matched = append(matched, t)
		}
	}
	sort.Slice(matched, func(i, j int) bool {
		ti := matched[i].CreatedAt
		tj := matched[j].CreatedAt
		if !ti.Equal(tj) {
			return ti.After(tj)
		}
		return matched[i].Name < matched[j].Name
	})

	now := h.platformNow()
	out := make([]platformJobInfo, 0, len(matched))
	for _, t := range matched {
		out = append(out, toPlatformJobInfo(t, now))
	}
	httpx.WriteJSON(w, http.StatusOK, out)
	return nil
}

func toPlatformRevisionSummary(rev spec.InstanceRevisionSummary) platformRevisionSummary {
	settings := map[string]any{}
	if len(rev.Settings) > 0 {
		trimmed := bytes.TrimSpace(rev.Settings)
		if len(trimmed) > 0 && !bytes.Equal(trimmed, []byte("null")) {
			var parsed map[string]any
			if err := json.Unmarshal(trimmed, &parsed); err == nil && parsed != nil {
				settings = parsed
			}
		}
	}
	var createdAt string
	if !rev.CreatedAt.IsZero() {
		createdAt = rev.CreatedAt.UTC().Format(time.RFC3339)
	}
	return platformRevisionSummary{
		Revision:  rev.Revision,
		Image:     rev.Image,
		Settings:  settings,
		CreatedAt: createdAt,
	}
}

func toPlatformJobInfo(task spec.Task, fallbackNow time.Time) platformJobInfo {
	phase := string(task.Status.Phase)
	if phase == "" {
		phase = string(spec.TaskPhasePending)
	}
	labels := map[string]string{}
	if len(task.Spec.Labels) > 0 {
		maps.Copy(labels, task.Spec.Labels)
	}
	createdAt := fallbackNow.UTC().Format(time.RFC3339)
	if !task.CreatedAt.IsZero() {
		createdAt = task.CreatedAt.UTC().Format(time.RFC3339)
	}
	info := platformJobInfo{
		Name:      task.Name,
		Phase:     phase,
		JobName:   task.Status.JobName,
		Labels:    labels,
		CreatedAt: createdAt,
		Active:    task.Status.Active,
		Succeeded: task.Status.Succeeded,
		Failed:    task.Status.Failed,
		Message:   task.Status.Message,
	}
	if task.Status.StartedAt != nil && !task.Status.StartedAt.IsZero() {
		info.StartedAt = task.Status.StartedAt.UTC().Format(time.RFC3339)
	}
	if task.Status.CompletedAt != nil && !task.Status.CompletedAt.IsZero() {
		info.CompletedAt = task.Status.CompletedAt.UTC().Format(time.RFC3339)
	}
	return info
}

func resolveTaskName(component, requested string) (string, error) {
	name := strings.TrimSpace(strings.ToLower(requested))
	if name != "" {
		if len(name) > maxTaskNameLen || !taskNameRegexp.MatchString(name) {
			return "", apierr.BadRequest("job name must be a valid DNS label (lowercase letters, digits and '-', at most 63 characters)")
		}
		return name, nil
	}
	suffixBytes := make([]byte, 4)
	if _, err := rand.Read(suffixBytes); err != nil {
		return "", apierr.Internal(fmt.Errorf("generate task name suffix: %w", err))
	}
	suffix := hex.EncodeToString(suffixBytes)
	prefix := strings.Trim(strings.ToLower(component), "-")
	if prefix == "" {
		prefix = "task"
	}
	maxPrefix := maxTaskNameLen - 1 - len(suffix)
	if len(prefix) > maxPrefix {
		prefix = strings.TrimRight(prefix[:maxPrefix], "-")
		if prefix == "" {
			prefix = "task"
		}
	}
	return prefix + "-" + suffix, nil
}
