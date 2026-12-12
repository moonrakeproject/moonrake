package api

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"time"

	corev1 "k8s.io/api/core/v1"
	k8serrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"sigs.k8s.io/controller-runtime/pkg/client"

	moonrakev1alpha1 "github.com/moonrakeproject/moonrake/apps/operator/api/v1alpha1"

	"github.com/moonrakeproject/moonrake/apps/backend/internal/oci"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/platform/apierr"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/platform/httpx"
)

var pluginNameRegexp = regexp.MustCompile(`^[a-z]([-a-z0-9]*[a-z0-9])?$`)

const maxPluginNameLen = 47

// PluginScopeResponse describes which Projects may use a Plugin.
type PluginScopeResponse struct {
	Type     moonrakev1alpha1.PluginScopeType `json:"type"`
	Projects []string                         `json:"projects"`
}

// PluginStatusResponse summarizes the observed status of an installed Plugin.
type PluginStatusResponse struct {
	Phase                moonrakev1alpha1.PluginPhase                  `json:"phase"`
	Version              string                                        `json:"version,omitempty"`
	DisplayName          string                                        `json:"displayName,omitempty"`
	Description          string                                        `json:"description,omitempty"`
	ResolvedDigest       string                                        `json:"resolvedDigest,omitempty"`
	PluginAPIVersion     string                                        `json:"pluginApiVersion,omitempty"`
	BackendEndpoint      string                                        `json:"backendEndpoint,omitempty"`
	UIEntry              string                                        `json:"uiEntry,omitempty"`
	ComponentTypes       []moonrakev1alpha1.PluginComponentTypeSummary `json:"componentTypes"`
	Panels               []moonrakev1alpha1.PluginPanelSummary         `json:"panels"`
	Actions              []moonrakev1alpha1.PluginActionSummary        `json:"actions"`
	DeclaredCapabilities []moonrakev1alpha1.PluginCapability           `json:"declaredCapabilities"`
	Conditions           []metav1.Condition                            `json:"conditions"`
}

// PluginResponse is the API representation of a cluster-scoped v1alpha1.Plugin.
type PluginResponse struct {
	Name                 string                                 `json:"name"`
	Ref                  string                                 `json:"ref"`
	PullSecretRef        *moonrakev1alpha1.LocalObjectReference `json:"pullSecretRef,omitempty"`
	Scope                PluginScopeResponse                    `json:"scope"`
	Enabled              bool                                   `json:"enabled"`
	Dev                  bool                                   `json:"dev,omitempty"`
	ApprovedCapabilities []moonrakev1alpha1.PluginCapability    `json:"approvedCapabilities"`
	Status               PluginStatusResponse                   `json:"status"`
	CreatedAt            time.Time                              `json:"createdAt"`
}

// PluginInspectResponse is returned by POST /api/plugins/inspect.
type PluginInspectResponse struct {
	Name                         string                                      `json:"name"`
	DisplayName                  string                                      `json:"displayName,omitempty"`
	Description                  string                                      `json:"description,omitempty"`
	Version                      string                                      `json:"version"`
	ResolvedDigest               string                                      `json:"resolvedDigest"`
	PluginAPIVersion             string                                      `json:"pluginApiVersion"`
	Compatible                   bool                                        `json:"compatible"`
	IncompatibleReason           string                                      `json:"incompatibleReason,omitempty"`
	UIEntry                      string                                      `json:"uiEntry,omitempty"`
	ComponentTypes               []moonrakev1alpha1.PluginComponentTypeSummary `json:"componentTypes"`
	Panels                       []moonrakev1alpha1.PluginPanelSummary         `json:"panels"`
	Actions                      []moonrakev1alpha1.PluginActionSummary        `json:"actions"`
	DeclaredCapabilities         []moonrakev1alpha1.PluginCapability           `json:"declaredCapabilities"`
	AddedCapabilities            []moonrakev1alpha1.PluginCapability           `json:"addedCapabilities,omitempty"`
	ExistingApprovedCapabilities []moonrakev1alpha1.PluginCapability           `json:"existingApprovedCapabilities,omitempty"`
}

// PluginDependentEnvironment lists dependent Components inside one Environment.
type PluginDependentEnvironment struct {
	Environment string   `json:"environment"`
	Components  []string `json:"components"`
}

// PluginDependentProject groups dependent Environments inside one Project.
type PluginDependentProject struct {
	Project      string                       `json:"project"`
	Environments []PluginDependentEnvironment `json:"environments"`
}

// PluginDependentsResponse represents the sorted removal tree for a Plugin.
type PluginDependentsResponse struct {
	Plugin          string                   `json:"plugin"`
	TotalComponents int                      `json:"totalComponents"`
	Projects        []PluginDependentProject `json:"projects"`
}

type pluginDeleteConflictError struct {
	Code    apierr.ErrorCode `json:"code"`
	Message string           `json:"message"`
}

type pluginDeleteConflictResponse struct {
	Error      pluginDeleteConflictError `json:"error"`
	Dependents PluginDependentsResponse  `json:"dependents"`
}

// pullSecretRefInput accepts either a plain secret name string or a
// LocalObjectReference object ({"name": "..."}).
type pullSecretRefInput struct {
	Name string
}

func (p *pullSecretRefInput) UnmarshalJSON(data []byte) error {
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 || string(trimmed) == "null" {
		p.Name = ""
		return nil
	}
	var s string
	if err := json.Unmarshal(trimmed, &s); err == nil {
		p.Name = strings.TrimSpace(s)
		return nil
	}
	var ref moonrakev1alpha1.LocalObjectReference
	if err := json.Unmarshal(trimmed, &ref); err != nil {
		return fmt.Errorf("pullSecretRef must be a secret name or {\"name\": \"...\"}: %w", err)
	}
	p.Name = strings.TrimSpace(ref.Name)
	return nil
}

func (p *pullSecretRefInput) toLocalObjectRef() *moonrakev1alpha1.LocalObjectReference {
	if p == nil || p.Name == "" {
		return nil
	}
	return &moonrakev1alpha1.LocalObjectReference{Name: p.Name}
}

type inspectPluginRequest struct {
	Ref            string              `json:"ref"`
	PullSecretRef  *pullSecretRefInput `json:"pullSecretRef,omitempty"`
	ExistingPlugin string              `json:"existingPlugin,omitempty"`
}

type createPluginRequest struct {
	Name                 string                              `json:"name,omitempty"`
	Ref                  string                              `json:"ref"`
	PullSecretRef        *pullSecretRefInput                 `json:"pullSecretRef,omitempty"`
	Scope                *moonrakev1alpha1.PluginScope       `json:"scope,omitempty"`
	Enabled              *bool                               `json:"enabled,omitempty"`
	ApprovedCapabilities []moonrakev1alpha1.PluginCapability `json:"approvedCapabilities,omitempty"`
}

type patchPluginRequest struct {
	Ref                  *string                              `json:"ref,omitempty"`
	PullSecretRef        *pullSecretRefInput                  `json:"pullSecretRef,omitempty"`
	ClearPullSecret      bool                                 `json:"clearPullSecret,omitempty"`
	Scope                *moonrakev1alpha1.PluginScope        `json:"scope,omitempty"`
	Enabled              *bool                                `json:"enabled,omitempty"`
	ApprovedCapabilities *[]moonrakev1alpha1.PluginCapability `json:"approvedCapabilities,omitempty"`
}

func toPluginResponse(p *moonrakev1alpha1.Plugin) PluginResponse {
	scopeType := p.Spec.Scope.Type
	if scopeType == "" {
		scopeType = moonrakev1alpha1.PluginScopeCluster
	}
	enabled := true
	if p.Spec.Enabled != nil {
		enabled = *p.Spec.Enabled
	}
	phase := p.Status.Phase
	if phase == "" {
		phase = moonrakev1alpha1.PluginPhasePending
	}
	var pullSecret *moonrakev1alpha1.LocalObjectReference
	if p.Spec.PullSecretRef != nil && p.Spec.PullSecretRef.Name != "" {
		pullSecret = &moonrakev1alpha1.LocalObjectReference{Name: p.Spec.PullSecretRef.Name}
	}

	return PluginResponse{
		Name:          p.Name,
		Ref:           p.Spec.Ref,
		PullSecretRef: pullSecret,
		Scope: PluginScopeResponse{
			Type:     scopeType,
			Projects: nonNilSlice(p.Spec.Scope.Projects),
		},
		Enabled:              enabled,
		ApprovedCapabilities: nonNilSlice(p.Spec.ApprovedCapabilities),
		Status: PluginStatusResponse{
			Phase:                phase,
			Version:              p.Status.Version,
			DisplayName:          p.Status.DisplayName,
			Description:          p.Status.Description,
			ResolvedDigest:       p.Status.ResolvedDigest,
			PluginAPIVersion:     p.Status.PluginAPIVersion,
			BackendEndpoint:      p.Status.BackendEndpoint,
			UIEntry:              p.Status.UIEntry,
			ComponentTypes:       nonNilSlice(p.Status.ComponentTypes),
			Panels:               nonNilSlice(p.Status.Panels),
			Actions:              nonNilSlice(p.Status.Actions),
			DeclaredCapabilities: nonNilSlice(p.Status.DeclaredCapabilities),
			Conditions:           nonNilSlice(p.Status.Conditions),
		},
		CreatedAt: p.CreationTimestamp.Time,
	}
}

func nonNilSlice[T any](s []T) []T {
	if len(s) == 0 {
		return []T{}
	}
	return slices.Clone(s)
}

func (h *Handler) requirePlugin(ctx context.Context, name string) (*moonrakev1alpha1.Plugin, error) {
	var p moonrakev1alpha1.Plugin
	if err := h.discovery.Get(ctx, client.ObjectKey{Name: name}, &p); err != nil {
		if k8serrors.IsNotFound(err) {
			return nil, apierr.NotFound(fmt.Sprintf("plugin %q not found", name))
		}
		return nil, apierr.FromKube(err)
	}
	return &p, nil
}

func (h *Handler) requirePluginRegistry() (oci.PluginRegistry, error) {
	if h.plugins == nil {
		return nil, apierr.ServiceUnavailable("plugin OCI registry reader is not configured")
	}
	return h.plugins, nil
}

// readPluginPullSecret reads a dockerconfigjson Secret from the operator's
// namespace using the backend's release-namespace ServiceAccount.
func (h *Handler) readPluginPullSecret(ctx context.Context, name string) ([]byte, error) {
	name = strings.TrimSpace(name)
	if name == "" {
		return nil, nil
	}
	var secret corev1.Secret
	if err := h.discovery.Get(ctx, client.ObjectKey{Namespace: h.operatorNS, Name: name}, &secret); err != nil {
		if k8serrors.IsNotFound(err) {
			return nil, apierr.BadRequest(fmt.Sprintf("pull secret %q not found in namespace %q", name, h.operatorNS))
		}
		return nil, apierr.FromKube(err)
	}
	if secret.Type != corev1.SecretTypeDockerConfigJson {
		return nil, apierr.BadRequest(fmt.Sprintf("pull secret %q must be of type %s", name, corev1.SecretTypeDockerConfigJson))
	}
	data := secret.Data[corev1.DockerConfigJsonKey]
	if len(data) == 0 {
		return nil, apierr.BadRequest(fmt.Sprintf("pull secret %q is missing %s", name, corev1.DockerConfigJsonKey))
	}
	return data, nil
}

func pluginAllowsProject(scope moonrakev1alpha1.PluginScope, project string) bool {
	if scope.Type == "" || scope.Type == moonrakev1alpha1.PluginScopeCluster {
		return true
	}
	return slices.Contains(scope.Projects, project)
}

func (h *Handler) listPlugins(w http.ResponseWriter, r *http.Request) error {
	var list moonrakev1alpha1.PluginList
	if err := h.discovery.List(r.Context(), &list); err != nil {
		return apierr.FromKube(err)
	}
	project := strings.TrimSpace(r.URL.Query().Get("project"))

	out := make([]PluginResponse, 0, len(list.Items))
	indexByName := make(map[string]int, len(list.Items))
	for i := range list.Items {
		if project != "" && !pluginAllowsProject(list.Items[i].Spec.Scope, project) {
			continue
		}
		resp := toPluginResponse(&list.Items[i])
		indexByName[resp.Name] = len(out)
		out = append(out, resp)
	}
	for _, devSess := range h.devTunnels.listForUser(identity(r.Context()).User) {
		devResp := devSess.toPluginResponse()
		if idx, exists := indexByName[devResp.Name]; exists {
			out[idx] = devResp
		} else {
			indexByName[devResp.Name] = len(out)
			out = append(out, devResp)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	httpx.WriteJSON(w, http.StatusOK, out)
	return nil
}

func (h *Handler) getPlugin(w http.ResponseWriter, r *http.Request) error {
	name := r.PathValue("name")
	if devSess := h.devTunnels.get(identity(r.Context()).User, name); devSess != nil {
		httpx.WriteJSON(w, http.StatusOK, devSess.toPluginResponse())
		return nil
	}
	p, err := h.requirePlugin(r.Context(), name)
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, toPluginResponse(p))
	return nil
}

func (h *Handler) inspectPlugin(w http.ResponseWriter, r *http.Request) error {
	reg, err := h.requirePluginRegistry()
	if err != nil {
		return err
	}
	var req inspectPluginRequest
	if err := httpx.DecodeJSON(r, &req); err != nil {
		return err
	}
	ref := strings.TrimSpace(req.Ref)
	if ref == "" {
		return apierr.BadRequest("ref is required")
	}

	var pullSecretBytes []byte
	if req.PullSecretRef != nil && req.PullSecretRef.Name != "" {
		pullSecretBytes, err = h.readPluginPullSecret(r.Context(), req.PullSecretRef.Name)
		if err != nil {
			return err
		}
	}

	res, err := reg.Inspect(r.Context(), ref, pullSecretBytes)
	if err != nil {
		if errors.Is(err, oci.ErrInvalidReference) {
			return apierr.BadRequest(err.Error())
		}
		return apierr.ServiceUnavailable("failed to inspect plugin artifact: " + err.Error())
	}

	resp := PluginInspectResponse{
		Name:                 res.Manifest.Name,
		DisplayName:          res.Manifest.DisplayName,
		Description:          res.Manifest.Description,
		Version:              res.Manifest.Version,
		ResolvedDigest:       res.Digest,
		PluginAPIVersion:     res.Manifest.PluginAPIVersion,
		Compatible:           res.Compatible,
		IncompatibleReason:   res.IncompatibleReason,
		UIEntry:              res.Manifest.UIEntry,
		ComponentTypes:       nonNilSlice(res.Summaries.ComponentTypes),
		Panels:               nonNilSlice(res.Summaries.Panels),
		Actions:              nonNilSlice(res.Summaries.Actions),
		DeclaredCapabilities: nonNilSlice(res.Summaries.DeclaredCapabilities),
	}

	lookupName := strings.TrimSpace(req.ExistingPlugin)
	if lookupName == "" {
		lookupName = res.Manifest.Name
	}
	if lookupName != "" {
		var existing moonrakev1alpha1.Plugin
		err := h.discovery.Get(r.Context(), client.ObjectKey{Name: lookupName}, &existing)
		if err == nil {
			resp.ExistingApprovedCapabilities = slices.Clone(existing.Spec.ApprovedCapabilities)
			resp.AddedCapabilities = unapprovedCapabilities(res.Summaries.DeclaredCapabilities, existing.Spec.ApprovedCapabilities)
		} else if !k8serrors.IsNotFound(err) {
			return apierr.FromKube(err)
		}
	}

	httpx.WriteJSON(w, http.StatusOK, resp)
	return nil
}

func (h *Handler) createPlugin(w http.ResponseWriter, r *http.Request) error {
	var req createPluginRequest
	if err := httpx.DecodeJSON(r, &req); err != nil {
		return err
	}
	ref := strings.TrimSpace(req.Ref)
	if _, err := oci.ValidateRef(ref); err != nil {
		return apierr.BadRequest(err.Error())
	}

	name := strings.TrimSpace(strings.ToLower(req.Name))
	if name == "" {
		if h.plugins == nil {
			return apierr.BadRequest("name is required")
		}
		var pullSecretBytes []byte
		if req.PullSecretRef != nil && req.PullSecretRef.Name != "" {
			var err error
			pullSecretBytes, err = h.readPluginPullSecret(r.Context(), req.PullSecretRef.Name)
			if err != nil {
				return err
			}
		}
		res, err := h.plugins.Inspect(r.Context(), ref, pullSecretBytes)
		if err != nil {
			return apierr.BadRequest("name is required when artifact cannot be inspected: " + err.Error())
		}
		name = strings.TrimSpace(strings.ToLower(res.Manifest.Name))
	}
	if err := validatePluginName(name); err != nil {
		return err
	}

	scope, err := normalizePluginScope(req.Scope)
	if err != nil {
		return err
	}

	approvedCaps, err := validatePluginCapabilities(req.ApprovedCapabilities)
	if err != nil {
		return err
	}

	enabled := true
	if req.Enabled != nil {
		enabled = *req.Enabled
	}

	plugin := &moonrakev1alpha1.Plugin{
		ObjectMeta: metav1.ObjectMeta{Name: name},
		Spec: moonrakev1alpha1.PluginSpec{
			Ref:                  ref,
			PullSecretRef:        req.PullSecretRef.toLocalObjectRef(),
			Scope:                scope,
			Enabled:              &enabled,
			ApprovedCapabilities: approvedCaps,
		},
	}

	uc, err := h.userClient(r)
	if err != nil {
		return err
	}
	if err := uc.Client.Create(r.Context(), plugin); err != nil {
		return apierr.FromUserKube(err)
	}
	httpx.WriteJSON(w, http.StatusCreated, toPluginResponse(plugin))
	return nil
}

func (h *Handler) patchPlugin(w http.ResponseWriter, r *http.Request) error {
	var req patchPluginRequest
	if err := httpx.DecodeJSON(r, &req); err != nil {
		return err
	}
	plugin, err := h.requirePlugin(r.Context(), r.PathValue("name"))
	if err != nil {
		return err
	}
	base := plugin.DeepCopy()

	if req.Ref != nil {
		ref := strings.TrimSpace(*req.Ref)
		if _, err := oci.ValidateRef(ref); err != nil {
			return apierr.BadRequest(err.Error())
		}
		plugin.Spec.Ref = ref
	}
	if req.ClearPullSecret {
		plugin.Spec.PullSecretRef = nil
	} else if req.PullSecretRef != nil {
		plugin.Spec.PullSecretRef = req.PullSecretRef.toLocalObjectRef()
	}
	if req.Scope != nil {
		scope, err := normalizePluginScope(req.Scope)
		if err != nil {
			return err
		}
		plugin.Spec.Scope = scope
	}
	if req.Enabled != nil {
		v := *req.Enabled
		plugin.Spec.Enabled = &v
	}
	if req.ApprovedCapabilities != nil {
		approvedCaps, err := validatePluginCapabilities(*req.ApprovedCapabilities)
		if err != nil {
			return err
		}
		plugin.Spec.ApprovedCapabilities = approvedCaps
	}

	uc, err := h.userClient(r)
	if err != nil {
		return err
	}
	if err := uc.Client.Patch(r.Context(), plugin, client.MergeFromWithOptions(base, client.MergeFromWithOptimisticLock{})); err != nil {
		return apierr.FromUserKube(err)
	}
	httpx.WriteJSON(w, http.StatusOK, toPluginResponse(plugin))
	return nil
}

func (h *Handler) getPluginDependents(w http.ResponseWriter, r *http.Request) error {
	plugin, err := h.requirePlugin(r.Context(), r.PathValue("name"))
	if err != nil {
		return err
	}
	tree, err := h.pluginDependents(r.Context(), plugin.Name)
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, tree)
	return nil
}

func (h *Handler) deletePlugin(w http.ResponseWriter, r *http.Request) error {
	plugin, err := h.requirePlugin(r.Context(), r.PathValue("name"))
	if err != nil {
		return err
	}
	tree, err := h.pluginDependents(r.Context(), plugin.Name)
	if err != nil {
		return err
	}

	force := r.URL.Query().Get("force") == "true"
	if tree.TotalComponents > 0 && !force {
		httpx.WriteJSON(w, http.StatusConflict, pluginDeleteConflictResponse{
			Error: pluginDeleteConflictError{
				Code:    apierr.CodeConflict,
				Message: "Plugin is still in use by components",
			},
			Dependents: tree,
		})
		return nil
	}

	uc, err := h.userClient(r)
	if err != nil {
		return err
	}
	if tree.TotalComponents > 0 && force {
		base := plugin.DeepCopy()
		if plugin.Annotations == nil {
			plugin.Annotations = map[string]string{}
		}
		plugin.Annotations[moonrakev1alpha1.AnnotationForceRemove] = "true"
		if err := uc.Client.Patch(r.Context(), plugin, client.MergeFromWithOptions(base, client.MergeFromWithOptimisticLock{})); err != nil {
			return apierr.FromUserKube(err)
		}
	}
	if err := uc.Client.Delete(r.Context(), plugin); err != nil {
		return apierr.FromUserKube(err)
	}
	httpx.NoContent(w)
	return nil
}

func (h *Handler) getPluginSchema(w http.ResponseWriter, r *http.Request) error {
	name := r.PathValue("name")
	componentType := r.PathValue("componentType")
	if componentType == "" {
		return apierr.BadRequest("componentType is required")
	}

	if devSess := h.devTunnels.get(identity(r.Context()).User, name); devSess != nil {
		for _, ct := range devSess.manifest.ComponentTypes {
			if ct.ID != componentType {
				continue
			}
			raw := bytes.TrimSpace(ct.SettingsSchema)
			if len(raw) == 0 {
				raw = []byte("{}")
			}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(raw)
			return nil
		}
		return apierr.NotFound(fmt.Sprintf("component type %q not found in plugin %q", componentType, name))
	}

	plugin, err := h.requirePlugin(r.Context(), name)
	if err != nil {
		return err
	}

	ref := oci.RefWithDigest(plugin.Spec.Ref, plugin.Status.ResolvedDigest)
	assets, err := h.fetchPluginAssets(r.Context(), plugin, ref)
	if err != nil {
		return err
	}

	for _, ct := range assets.Manifest.ComponentTypes {
		if ct.ID != componentType {
			continue
		}
		schema := bytes.TrimSpace(ct.SettingsSchema)
		if len(schema) == 0 {
			schema = []byte("{}")
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(schema)
		return nil
	}
	return apierr.NotFound(fmt.Sprintf("component type %q not found in plugin %q", componentType, plugin.Name))
}

func (h *Handler) servePluginUIAsset(w http.ResponseWriter, r *http.Request) error {
	plugin, err := h.requirePlugin(r.Context(), r.PathValue("name"))
	if err != nil {
		return err
	}
	if plugin.Spec.Enabled != nil && !*plugin.Spec.Enabled {
		return apierr.NotFound(fmt.Sprintf("plugin %q is disabled", plugin.Name))
	}
	if plugin.Status.Phase != moonrakev1alpha1.PluginPhaseReady {
		return apierr.NotFound(fmt.Sprintf("plugin %q is not ready", plugin.Name))
	}
	digest := r.PathValue("digest")
	if plugin.Status.ResolvedDigest == "" || digest != plugin.Status.ResolvedDigest {
		return apierr.NotFound("plugin digest not found")
	}

	assetPath := r.PathValue("path")
	if hasUnsafeEscapedPath(r.URL.EscapedPath()) || assetPath == "" {
		return apierr.BadRequest("invalid asset path")
	}

	ref := oci.RefWithDigest(plugin.Spec.Ref, digest)
	assets, err := h.fetchPluginAssets(r.Context(), plugin, ref)
	if err != nil {
		return err
	}

	data, err := assets.ReadUIFile(assetPath)
	if err != nil {
		switch {
		case errors.Is(err, oci.ErrPathTraversal):
			return apierr.BadRequest("invalid asset path")
		case errors.Is(err, os.ErrNotExist):
			return apierr.NotFound("plugin UI asset not found")
		default:
			return apierr.Internal(err)
		}
	}

	w.Header().Set("Content-Type", uiAssetContentType(assetPath))
	w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(data)
	return nil
}

func (h *Handler) fetchPluginAssets(ctx context.Context, plugin *moonrakev1alpha1.Plugin, ref string) (*oci.CachedAssets, error) {
	reg, err := h.requirePluginRegistry()
	if err != nil {
		return nil, err
	}
	var pullSecretBytes []byte
	if plugin.Spec.PullSecretRef != nil && plugin.Spec.PullSecretRef.Name != "" {
		var secretErr error
		pullSecretBytes, secretErr = h.readPluginPullSecret(ctx, plugin.Spec.PullSecretRef.Name)
		if secretErr != nil {
			// If the immutable digest is already cached on disk, FetchAssets can
			// still serve it without pulling from the registry.
			assets, fetchErr := reg.FetchAssets(ctx, ref, nil)
			if fetchErr == nil {
				return assets, nil
			}
			return nil, secretErr
		}
	}
	assets, err := reg.FetchAssets(ctx, ref, pullSecretBytes)
	if err != nil {
		if errors.Is(err, oci.ErrInvalidReference) {
			return nil, apierr.BadRequest(err.Error())
		}
		return nil, apierr.ServiceUnavailable("failed to fetch plugin assets: " + err.Error())
	}
	return assets, nil
}

// pluginDependents scans Projects, Environments, Components (labelled
// moonrake.io/plugin=<name>), and Instances to build a deterministic
// sorted removal tree (Project -> Environment -> Component[]).
func (h *Handler) pluginDependents(ctx context.Context, pluginName string) (PluginDependentsResponse, error) {
	var projects moonrakev1alpha1.ProjectList
	if err := h.discovery.List(ctx, &projects); err != nil {
		return PluginDependentsResponse{}, apierr.FromKube(err)
	}

	var envs moonrakev1alpha1.EnvironmentList
	if err := h.discovery.List(ctx, &envs); err != nil {
		return PluginDependentsResponse{}, apierr.FromKube(err)
	}

	type envCoord struct {
		project string
		env     string
	}
	envsByProject := make(map[string][]string)
	envByNamespace := make(map[string]envCoord, len(envs.Items))
	for i := range envs.Items {
		e := &envs.Items[i]
		envsByProject[e.Namespace] = append(envsByProject[e.Namespace], e.Name)
		envByNamespace[moonrakev1alpha1.EnvironmentNamespace(e.Namespace, e.Name)] = envCoord{
			project: e.Namespace,
			env:     e.Name,
		}
	}

	var components moonrakev1alpha1.ComponentList
	if err := h.discovery.List(ctx, &components, client.MatchingLabels{moonrakev1alpha1.LabelPlugin: pluginName}); err != nil {
		return PluginDependentsResponse{}, apierr.FromKube(err)
	}

	var instances moonrakev1alpha1.InstanceList
	if err := h.discovery.List(ctx, &instances); err != nil {
		return PluginDependentsResponse{}, apierr.FromKube(err)
	}

	// Map project -> env -> set of component names.
	tree := make(map[string]map[string]map[string]struct{})
	addToTree := func(proj, env, comp string) {
		if tree[proj] == nil {
			tree[proj] = make(map[string]map[string]struct{})
		}
		if tree[proj][env] == nil {
			tree[proj][env] = make(map[string]struct{})
		}
		tree[proj][env][comp] = struct{}{}
	}

	matchedComponents := make(map[string]*moonrakev1alpha1.Component, len(components.Items))
	uniqueComponents := make(map[string]struct{}, len(components.Items))
	componentHasInstance := make(map[string]bool, len(components.Items))

	for i := range components.Items {
		comp := &components.Items[i]
		key := comp.Namespace + "/" + comp.Name
		matchedComponents[key] = comp
		uniqueComponents[key] = struct{}{}
	}

	for i := range instances.Items {
		inst := &instances.Items[i]
		compName := inst.Labels[moonrakev1alpha1.LabelComponent]
		if compName == "" {
			compName = inst.Spec.Component
		}
		if compName == "" {
			compName = inst.Name
		}

		proj := inst.Labels[moonrakev1alpha1.LabelProject]
		env := inst.Labels[moonrakev1alpha1.LabelEnvironment]
		if coord, ok := envByNamespace[inst.Namespace]; ok {
			if proj == "" {
				proj = coord.project
			}
			if env == "" {
				env = coord.env
			}
		}
		if proj == "" {
			proj = inst.Namespace
		}

		compKey := proj + "/" + compName
		_, fromMatchedComp := matchedComponents[compKey]
		fromLabel := inst.Labels[moonrakev1alpha1.LabelPlugin] == pluginName
		if !fromMatchedComp && !fromLabel {
			continue
		}

		uniqueComponents[compKey] = struct{}{}
		componentHasInstance[compKey] = true
		addToTree(proj, env, compName)
	}

	// Include matched Components that do not yet have Instance objects.
	for key, comp := range matchedComponents {
		if componentHasInstance[key] {
			continue
		}
		proj := comp.Namespace
		switch {
		case len(comp.Status.Instances) > 0:
			for _, env := range comp.Status.Instances {
				addToTree(proj, env, comp.Name)
			}
		case len(envsByProject[proj]) > 0:
			for _, env := range envsByProject[proj] {
				addToTree(proj, env, comp.Name)
			}
		default:
			addToTree(proj, "", comp.Name)
		}
	}

	projectNames := make([]string, 0, len(tree))
	for proj := range tree {
		projectNames = append(projectNames, proj)
	}
	sort.Strings(projectNames)

	depProjects := make([]PluginDependentProject, 0, len(projectNames))
	for _, proj := range projectNames {
		envMap := tree[proj]
		envNames := make([]string, 0, len(envMap))
		for env := range envMap {
			envNames = append(envNames, env)
		}
		sort.Strings(envNames)

		depEnvs := make([]PluginDependentEnvironment, 0, len(envNames))
		for _, env := range envNames {
			compNames := make([]string, 0, len(envMap[env]))
			for comp := range envMap[env] {
				compNames = append(compNames, comp)
			}
			sort.Strings(compNames)
			depEnvs = append(depEnvs, PluginDependentEnvironment{
				Environment: env,
				Components:  compNames,
			})
		}

		depProjects = append(depProjects, PluginDependentProject{
			Project:      proj,
			Environments: depEnvs,
		})
	}

	return PluginDependentsResponse{
		Plugin:          pluginName,
		TotalComponents: len(uniqueComponents),
		Projects:        depProjects,
	}, nil
}

func validatePluginName(name string) error {
	if name == "" {
		return apierr.BadRequest("name is required")
	}
	if len(name) > maxPluginNameLen {
		return apierr.BadRequest(fmt.Sprintf("plugin name must be at most %d characters", maxPluginNameLen))
	}
	if !pluginNameRegexp.MatchString(name) {
		return apierr.BadRequest("plugin name must be lowercase letters, digits and '-', start with a letter and end with a letter or digit")
	}
	return nil
}

func normalizePluginScope(in *moonrakev1alpha1.PluginScope) (moonrakev1alpha1.PluginScope, error) {
	if in == nil {
		return moonrakev1alpha1.PluginScope{Type: moonrakev1alpha1.PluginScopeCluster}, nil
	}
	scopeType := in.Type
	if scopeType == "" {
		scopeType = moonrakev1alpha1.PluginScopeCluster
	}
	projects := make([]string, 0, len(in.Projects))
	for _, p := range in.Projects {
		if trimmed := strings.TrimSpace(p); trimmed != "" {
			projects = append(projects, trimmed)
		}
	}
	switch scopeType {
	case moonrakev1alpha1.PluginScopeCluster:
		if len(projects) > 0 {
			return moonrakev1alpha1.PluginScope{}, apierr.BadRequest("projects must be empty when scope type is Cluster")
		}
		return moonrakev1alpha1.PluginScope{Type: moonrakev1alpha1.PluginScopeCluster}, nil
	case moonrakev1alpha1.PluginScopeProjects:
		if len(projects) == 0 {
			return moonrakev1alpha1.PluginScope{}, apierr.BadRequest("projects must be non-empty when scope type is Projects")
		}
		return moonrakev1alpha1.PluginScope{Type: moonrakev1alpha1.PluginScopeProjects, Projects: projects}, nil
	default:
		return moonrakev1alpha1.PluginScope{}, apierr.BadRequest(fmt.Sprintf("invalid scope type %q: must be Cluster or Projects", scopeType))
	}
}

// validatePluginCapabilities verifies every requested capability against the
// supported Moonrake capability enum and deduplicates while preserving order.
func validatePluginCapabilities(caps []moonrakev1alpha1.PluginCapability) ([]moonrakev1alpha1.PluginCapability, error) {
	if len(caps) == 0 {
		return nil, nil
	}
	out := make([]moonrakev1alpha1.PluginCapability, 0, len(caps))
	seen := make(map[moonrakev1alpha1.PluginCapability]struct{}, len(caps))
	for _, c := range caps {
		if !oci.IsValidCapability(c) {
			return nil, apierr.BadRequest(fmt.Sprintf("unsupported plugin capability %q", c))
		}
		if _, dup := seen[c]; dup {
			continue
		}
		seen[c] = struct{}{}
		out = append(out, c)
	}
	return out, nil
}

// unapprovedCapabilities returns every capability in declared that is not in
// approved (mirroring the operator).
func unapprovedCapabilities(declared, approved []moonrakev1alpha1.PluginCapability) []moonrakev1alpha1.PluginCapability {
	var added []moonrakev1alpha1.PluginCapability
	for _, c := range declared {
		if !slices.Contains(approved, c) {
			added = append(added, c)
		}
	}
	return added
}

func hasUnsafeEscapedPath(escaped string) bool {
	lower := strings.ToLower(escaped)
	return strings.Contains(lower, "%2e%2e") || strings.Contains(lower, "%5c") || strings.Contains(lower, "%00")
}

func uiAssetContentType(assetPath string) string {
	ext := strings.ToLower(filepath.Ext(assetPath))
	switch ext {
	case ".js", ".mjs":
		return "application/javascript; charset=utf-8"
	case ".css":
		return "text/css; charset=utf-8"
	case ".svg":
		return "image/svg+xml"
	case ".json", ".map":
		return "application/json; charset=utf-8"
	case ".wasm":
		return "application/wasm"
	case ".png":
		return "image/png"
	case ".jpg", ".jpeg":
		return "image/jpeg"
	case ".webp":
		return "image/webp"
	case ".woff2":
		return "font/woff2"
	case ".woff":
		return "font/woff"
	}
	if ct := mime.TypeByExtension(ext); ct != "" {
		return ct
	}
	return "application/octet-stream"
}
