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

	apiextensionsv1 "k8s.io/apiextensions-apiserver/pkg/apis/apiextensions/v1"
	k8serrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"sigs.k8s.io/controller-runtime/pkg/client"

	moonrakev1alpha1 "github.com/moonrakeproject/moonrake/apps/operator/api/v1alpha1"

	"github.com/moonrakeproject/moonrake/apps/backend/internal/oci"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/platform/apierr"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/platform/httpx"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/schema"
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
	Project      string                              `json:"project"`
	Environment  string                              `json:"environment"`
	Namespace    string                              `json:"namespace"`
	Component    string                              `json:"component"`
	Plugin       string                              `json:"plugin"`
	Capabilities []moonrakev1alpha1.PluginCapability `json:"capabilities"`
	Exp          int64                               `json:"exp"`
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
	if claims.Namespace == "" || claims.Component == "" || claims.Plugin == "" || claims.Exp <= 0 {
		return nil, apierr.Unauthorized("incomplete platform token claims")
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
		base = fmt.Sprintf("http://moonrake-ui.%s.svc.cluster.local:8080", h.operatorNS)
	}
	if strings.HasSuffix(base, platformCallbackPathPrefix) {
		return base
	}
	return base + platformCallbackPathPrefix
}

func (h *Handler) registerPlatformCallbackRoutes(mux *http.ServeMux) {
	mux.Handle(
		"GET "+platformCallbackPathPrefix+"/component/status",
		h.servePlatformCallback(moonrakev1alpha1.PluginCapabilityComponentRead, h.platformComponentStatus),
	)
	mux.Handle(
		"GET "+platformCallbackPathPrefix+"/component/revisions",
		h.servePlatformCallback(moonrakev1alpha1.PluginCapabilityComponentRead, h.platformComponentRevisions),
	)
	mux.Handle(
		"PATCH "+platformCallbackPathPrefix+"/component/settings",
		h.servePlatformCallback(moonrakev1alpha1.PluginCapabilityComponentWrite, h.platformPatchComponentSettings),
	)
	mux.Handle(
		"POST "+platformCallbackPathPrefix+"/component/rollback",
		h.servePlatformCallback(moonrakev1alpha1.PluginCapabilityComponentWrite, h.platformRollbackComponent),
	)
	mux.Handle(
		"POST "+platformCallbackPathPrefix+"/jobs",
		h.servePlatformCallback(moonrakev1alpha1.PluginCapabilityJobsRun, h.platformRunJob),
	)
	mux.Handle(
		"GET "+platformCallbackPathPrefix+"/jobs",
		h.servePlatformCallback(moonrakev1alpha1.PluginCapabilityJobsRun, h.platformListJobs),
	)
}

func (h *Handler) servePlatformCallback(
	requiredCap moonrakev1alpha1.PluginCapability,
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

func (h *Handler) platformReader() (client.Reader, error) {
	if h.platformClient != nil {
		return h.platformClient, nil
	}
	if h.discovery != nil {
		return h.discovery, nil
	}
	return nil, apierr.Internal(errors.New("platform kubernetes client is not configured"))
}

func (h *Handler) platformWriter() (client.Client, error) {
	if h.platformClient == nil {
		return nil, apierr.Internal(errors.New("platform kubernetes write client is not configured"))
	}
	return h.platformClient, nil
}

func (h *Handler) platformComponentStatus(w http.ResponseWriter, r *http.Request, claims *PlatformTokenClaims) error {
	reader, err := h.platformReader()
	if err != nil {
		return err
	}
	var inst moonrakev1alpha1.Instance
	if err := reader.Get(r.Context(), client.ObjectKey{Namespace: claims.Namespace, Name: claims.Component}, &inst); err != nil {
		if k8serrors.IsNotFound(err) {
			return apierr.NotFound(fmt.Sprintf("instance %q not found in namespace %q", claims.Component, claims.Namespace))
		}
		return apierr.FromKube(err)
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
		if len(rt.Pods) > 0 {
			resp.Pods = make([]platformPodSummary, 0, len(rt.Pods))
			for _, p := range rt.Pods {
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
	reader, err := h.platformReader()
	if err != nil {
		return err
	}
	var inst moonrakev1alpha1.Instance
	if err := reader.Get(r.Context(), client.ObjectKey{Namespace: claims.Namespace, Name: claims.Component}, &inst); err != nil {
		if k8serrors.IsNotFound(err) {
			return apierr.NotFound(fmt.Sprintf("instance %q not found in namespace %q", claims.Component, claims.Namespace))
		}
		return apierr.FromKube(err)
	}

	out := make([]platformRevisionSummary, 0, len(inst.Status.Revisions))
	for _, rev := range inst.Status.Revisions {
		out = append(out, toPlatformRevisionSummary(rev))
	}
	httpx.WriteJSON(w, http.StatusOK, out)
	return nil
}

func (h *Handler) platformPatchComponentSettings(w http.ResponseWriter, r *http.Request, claims *PlatformTokenClaims) error {
	cl, err := h.platformWriter()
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

	var inst moonrakev1alpha1.Instance
	if err := cl.Get(r.Context(), client.ObjectKey{Namespace: claims.Namespace, Name: claims.Component}, &inst); err != nil {
		if k8serrors.IsNotFound(err) {
			return apierr.NotFound(fmt.Sprintf("instance %q not found in namespace %q", claims.Component, claims.Namespace))
		}
		return apierr.FromKube(err)
	}

	var currentInstSettings []byte
	if inst.Spec.Settings != nil {
		currentInstSettings = inst.Spec.Settings.Raw
	}
	mergedInstSettings, err := schema.DeepMergeObjects(currentInstSettings, normalizedPatch)
	if err != nil {
		return apierr.BadRequest("invalid settings patch: " + err.Error())
	}

	if err := h.validateCallbackSettingsIfSchemaAvailable(r.Context(), cl, claims, mergedInstSettings); err != nil {
		return err
	}

	base := inst.DeepCopy()
	inst.Spec.Settings = &apiextensionsv1.JSON{Raw: mergedInstSettings}
	if err := cl.Patch(r.Context(), &inst, client.MergeFromWithOptions(base, client.MergeFromWithOptimisticLock{})); err != nil {
		return apierr.FromKube(err)
	}

	httpx.NoContent(w)
	return nil
}

func (h *Handler) validateCallbackSettingsIfSchemaAvailable(
	ctx context.Context,
	reader client.Reader,
	claims *PlatformTokenClaims,
	instSettings []byte,
) error {
	if h.plugins == nil || claims.Project == "" {
		return nil
	}
	var comp moonrakev1alpha1.Component
	if err := reader.Get(ctx, client.ObjectKey{Namespace: claims.Project, Name: claims.Component}, &comp); err != nil {
		return nil
	}
	if comp.Spec.Plugin == "" || comp.Spec.ComponentType == "" {
		return nil
	}
	var plugin moonrakev1alpha1.Plugin
	if err := reader.Get(ctx, client.ObjectKey{Name: comp.Spec.Plugin}, &plugin); err != nil {
		return nil
	}

	ref := oci.RefWithDigest(plugin.Spec.Ref, plugin.Status.ResolvedDigest)
	assets, err := h.fetchPluginAssets(ctx, &plugin, ref)
	if err != nil || assets == nil || assets.Manifest == nil {
		return nil
	}

	var rawSchema []byte
	for _, ct := range assets.Manifest.ComponentTypes {
		if ct.ID == comp.Spec.ComponentType {
			rawSchema = bytes.TrimSpace(ct.SettingsSchema)
			break
		}
	}
	if len(rawSchema) == 0 {
		return nil
	}

	var baseSettings []byte
	if comp.Spec.Settings != nil {
		baseSettings = comp.Spec.Settings.Raw
	}
	effectiveSettings, err := schema.DeepMergeObjects(baseSettings, instSettings)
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
	cl, err := h.platformWriter()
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

	var inst moonrakev1alpha1.Instance
	if err := cl.Get(r.Context(), client.ObjectKey{Namespace: claims.Namespace, Name: claims.Component}, &inst); err != nil {
		if k8serrors.IsNotFound(err) {
			return apierr.NotFound(fmt.Sprintf("instance %q not found in namespace %q", claims.Component, claims.Namespace))
		}
		return apierr.FromKube(err)
	}

	var target *moonrakev1alpha1.InstanceRevisionSummary
	for i := range inst.Status.Revisions {
		if inst.Status.Revisions[i].Revision == req.Revision {
			target = &inst.Status.Revisions[i]
			break
		}
	}
	if target == nil {
		return apierr.NotFound(fmt.Sprintf("revision %d not found for component %q", req.Revision, claims.Component))
	}

	base := inst.DeepCopy()
	if target.Settings != nil {
		inst.Spec.Settings = target.Settings.DeepCopy()
	} else {
		inst.Spec.Settings = nil
	}
	if err := cl.Patch(r.Context(), &inst, client.MergeFromWithOptions(base, client.MergeFromWithOptimisticLock{})); err != nil {
		return apierr.FromKube(err)
	}

	httpx.WriteJSON(w, http.StatusOK, toPlatformRevisionSummary(*target))
	return nil
}

func (h *Handler) platformRunJob(w http.ResponseWriter, r *http.Request, claims *PlatformTokenClaims) error {
	cl, err := h.platformWriter()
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
	metaLabels[moonrakev1alpha1.LabelComponent] = claims.Component
	metaLabels[moonrakev1alpha1.LabelPlugin] = claims.Plugin
	if claims.Project != "" {
		metaLabels[moonrakev1alpha1.LabelProject] = claims.Project
	}
	if claims.Environment != "" {
		metaLabels[moonrakev1alpha1.LabelEnvironment] = claims.Environment
	}

	task := &moonrakev1alpha1.Task{
		ObjectMeta: metav1.ObjectMeta{
			Name:              taskName,
			Namespace:         claims.Namespace,
			Labels:            metaLabels,
			CreationTimestamp: metav1.NewTime(h.platformNow().UTC()),
		},
		Spec: moonrakev1alpha1.TaskSpec{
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

	if err := cl.Create(r.Context(), task); err != nil {
		return apierr.FromKube(err)
	}

	httpx.WriteJSON(w, http.StatusCreated, toPlatformJobInfo(task, h.platformNow()))
	return nil
}

func (h *Handler) platformListJobs(w http.ResponseWriter, r *http.Request, claims *PlatformTokenClaims) error {
	reader, err := h.platformReader()
	if err != nil {
		return err
	}
	var list moonrakev1alpha1.TaskList
	if err := reader.List(r.Context(), &list, client.InNamespace(claims.Namespace)); err != nil {
		return apierr.FromKube(err)
	}

	matched := make([]moonrakev1alpha1.Task, 0, len(list.Items))
	for i := range list.Items {
		t := list.Items[i]
		if t.Spec.Component == claims.Component && t.Spec.Plugin == claims.Plugin {
			matched = append(matched, t)
		}
	}
	sort.Slice(matched, func(i, j int) bool {
		ti := matched[i].CreationTimestamp.Time
		tj := matched[j].CreationTimestamp.Time
		if !ti.Equal(tj) {
			return ti.After(tj)
		}
		return matched[i].Name < matched[j].Name
	})

	now := h.platformNow()
	out := make([]platformJobInfo, 0, len(matched))
	for i := range matched {
		out = append(out, toPlatformJobInfo(&matched[i], now))
	}
	httpx.WriteJSON(w, http.StatusOK, out)
	return nil
}

func toPlatformRevisionSummary(rev moonrakev1alpha1.InstanceRevisionSummary) platformRevisionSummary {
	settings := map[string]any{}
	if rev.Settings != nil {
		trimmed := bytes.TrimSpace(rev.Settings.Raw)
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

func toPlatformJobInfo(task *moonrakev1alpha1.Task, fallbackNow time.Time) platformJobInfo {
	phase := string(task.Status.Phase)
	if phase == "" {
		phase = string(moonrakev1alpha1.TaskPhasePending)
	}
	labels := map[string]string{}
	if len(task.Spec.Labels) > 0 {
		maps.Copy(labels, task.Spec.Labels)
	}
	createdAt := fallbackNow.UTC().Format(time.RFC3339)
	if !task.CreationTimestamp.IsZero() {
		createdAt = task.CreationTimestamp.UTC().Format(time.RFC3339)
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
