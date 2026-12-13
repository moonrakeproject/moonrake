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

	"github.com/moonrakeproject/moonrake/apps/server/internal/platform/apierr"
	"github.com/moonrakeproject/moonrake/apps/server/internal/platform/httpx"
	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/packages/core/oci"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
)

var pluginNameRegexp = regexp.MustCompile(`^[a-z]([-a-z0-9]*[a-z0-9])?$`)

const maxPluginNameLen = 47

// PluginScopeResponse describes which Projects may use a Plugin.
type PluginScopeResponse struct {
	Type     spec.PluginScopeType `json:"type"`
	Projects []string             `json:"projects"`
}

// PluginStatusResponse summarizes the observed status of an installed Plugin.
type PluginStatusResponse struct {
	Phase                spec.PluginPhase                  `json:"phase"`
	Version              string                            `json:"version,omitempty"`
	DisplayName          string                            `json:"displayName,omitempty"`
	Description          string                            `json:"description,omitempty"`
	ResolvedDigest       string                            `json:"resolvedDigest,omitempty"`
	PluginAPIVersion     string                            `json:"pluginApiVersion,omitempty"`
	BackendEndpoint      string                            `json:"backendEndpoint,omitempty"`
	UIEntry              string                            `json:"uiEntry,omitempty"`
	ComponentTypes       []spec.PluginComponentTypeSummary `json:"componentTypes"`
	Panels               []spec.PluginPanelSummary         `json:"panels"`
	Actions                    []spec.PluginActionSummary `json:"actions"`
	DeclaredCapabilities       []spec.PluginCapability    `json:"declaredCapabilities"`
	DeclaredRuntimePermissions map[string][]string        `json:"declaredRuntimePermissions,omitempty"`
	Conditions                 []spec.Condition           `json:"conditions"`
}

// PluginResponse is the API representation of a cluster-scoped Plugin.
type PluginResponse struct {
	Name                       string                  `json:"name"`
	Ref                        string                  `json:"ref"`
	PullSecretRef              *spec.LocalObjectRef    `json:"pullSecretRef,omitempty"`
	Scope                      PluginScopeResponse     `json:"scope"`
	Enabled                    bool                    `json:"enabled"`
	Dev                        bool                    `json:"dev,omitempty"`
	ApprovedCapabilities       []spec.PluginCapability `json:"approvedCapabilities"`
	ApprovedRuntimePermissions map[string][]string     `json:"approvedRuntimePermissions,omitempty"`
	Status                     PluginStatusResponse    `json:"status"`
	CreatedAt                  time.Time               `json:"createdAt"`
}

// PluginInspectResponse is returned by POST /api/plugins/inspect.
type PluginInspectResponse struct {
	Name                               string                            `json:"name"`
	DisplayName                        string                            `json:"displayName,omitempty"`
	Description                        string                            `json:"description,omitempty"`
	Version                            string                            `json:"version"`
	ResolvedDigest                     string                            `json:"resolvedDigest"`
	PluginAPIVersion                   string                            `json:"pluginApiVersion"`
	Compatible                         bool                              `json:"compatible"`
	IncompatibleReason                 string                            `json:"incompatibleReason,omitempty"`
	RuntimeName                        string                            `json:"runtimeName,omitempty"`
	RuntimeCompatible                  bool                              `json:"runtimeCompatible"`
	UIEntry                            string                            `json:"uiEntry,omitempty"`
	ComponentTypes                     []spec.PluginComponentTypeSummary `json:"componentTypes"`
	Panels                             []spec.PluginPanelSummary         `json:"panels"`
	Actions                            []spec.PluginActionSummary        `json:"actions"`
	DeclaredCapabilities               []spec.PluginCapability           `json:"declaredCapabilities"`
	AddedCapabilities                  []spec.PluginCapability           `json:"addedCapabilities,omitempty"`
	ExistingApprovedCapabilities       []spec.PluginCapability           `json:"existingApprovedCapabilities,omitempty"`
	DeclaredRuntimePermissions         map[string][]string               `json:"declaredRuntimePermissions,omitempty"`
	AddedRuntimePermissions            map[string][]string               `json:"addedRuntimePermissions,omitempty"`
	ExistingApprovedRuntimePermissions map[string][]string               `json:"existingApprovedRuntimePermissions,omitempty"`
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
// LocalObjectRef object ({"name": "..."}).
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
	var ref spec.LocalObjectRef
	if err := json.Unmarshal(trimmed, &ref); err != nil {
		return fmt.Errorf("pullSecretRef must be a secret name or {\"name\": \"...\"}: %w", err)
	}
	p.Name = strings.TrimSpace(ref.Name)
	return nil
}

func (p *pullSecretRefInput) toLocalObjectRef() *spec.LocalObjectRef {
	if p == nil || p.Name == "" {
		return nil
	}
	return &spec.LocalObjectRef{Name: p.Name}
}

type inspectPluginRequest struct {
	Ref            string              `json:"ref"`
	PullSecretRef  *pullSecretRefInput `json:"pullSecretRef,omitempty"`
	ExistingPlugin string              `json:"existingPlugin,omitempty"`
}

type createPluginRequest struct {
	Name                       string                  `json:"name,omitempty"`
	Ref                        string                  `json:"ref"`
	PullSecretRef              *pullSecretRefInput     `json:"pullSecretRef,omitempty"`
	Scope                      *spec.PluginScope       `json:"scope,omitempty"`
	Enabled                    *bool                   `json:"enabled,omitempty"`
	ApprovedCapabilities       []spec.PluginCapability `json:"approvedCapabilities,omitempty"`
	ApprovedRuntimePermissions map[string][]string     `json:"approvedRuntimePermissions,omitempty"`
}

type patchPluginRequest struct {
	Ref                        *string                  `json:"ref,omitempty"`
	PullSecretRef              *pullSecretRefInput      `json:"pullSecretRef,omitempty"`
	ClearPullSecret            bool                     `json:"clearPullSecret,omitempty"`
	Scope                      *spec.PluginScope        `json:"scope,omitempty"`
	Enabled                    *bool                    `json:"enabled,omitempty"`
	ApprovedCapabilities       *[]spec.PluginCapability `json:"approvedCapabilities,omitempty"`
	ApprovedRuntimePermissions *map[string][]string     `json:"approvedRuntimePermissions,omitempty"`
}

func toPluginResponse(p spec.Plugin) PluginResponse {
	scopeType := p.Spec.Scope.Type
	if scopeType == "" {
		scopeType = spec.PluginScopeCluster
	}
	enabled := true
	if p.Spec.Enabled != nil {
		enabled = *p.Spec.Enabled
	}
	phase := p.Status.Phase
	if phase == "" {
		phase = spec.PluginPhasePending
	}
	var pullSecret *spec.LocalObjectRef
	if p.Spec.PullSecretRef != nil && p.Spec.PullSecretRef.Name != "" {
		pullSecret = &spec.LocalObjectRef{Name: p.Spec.PullSecretRef.Name}
	}

	return PluginResponse{
		Name:          p.Name,
		Ref:           p.Spec.Ref,
		PullSecretRef: pullSecret,
		Scope: PluginScopeResponse{
			Type:     scopeType,
			Projects: nonNilSlice(p.Spec.Scope.Projects),
		},
		Enabled:                    enabled,
		ApprovedCapabilities:       nonNilSlice(p.Spec.ApprovedCapabilities),
		ApprovedRuntimePermissions: cloneRuntimePerms(p.Spec.ApprovedRuntimePermissions),
		Status: PluginStatusResponse{
			Phase:                      phase,
			Version:                    p.Status.Version,
			DisplayName:                p.Status.DisplayName,
			Description:                p.Status.Description,
			ResolvedDigest:             p.Status.ResolvedDigest,
			PluginAPIVersion:           p.Status.PluginAPIVersion,
			BackendEndpoint:            p.Status.BackendEndpoint,
			UIEntry:                    p.Status.UIEntry,
			ComponentTypes:             nonNilSlice(p.Status.ComponentTypes),
			Panels:                     nonNilSlice(p.Status.Panels),
			Actions:                    nonNilSlice(p.Status.Actions),
			DeclaredCapabilities:       nonNilSlice(p.Status.DeclaredCapabilities),
			DeclaredRuntimePermissions: cloneRuntimePerms(p.Status.DeclaredRuntimePermissions),
			Conditions:                 nonNilSlice(p.Status.Conditions),
		},
		CreatedAt: p.CreatedAt,
	}
}

func nonNilSlice[T any](s []T) []T {
	if len(s) == 0 {
		return []T{}
	}
	return slices.Clone(s)
}

func (h *Handler) requirePlugin(ctx context.Context, name string) (spec.Plugin, error) {
	st, err := h.requireState()
	if err != nil {
		return spec.Plugin{}, err
	}
	p, err := st.Plugins().Get(ctx, name)
	if err != nil {
		if errors.Is(err, driver.ErrNotFound) {
			return spec.Plugin{}, apierr.NotFound(fmt.Sprintf("plugin %q not found", name))
		}
		return spec.Plugin{}, apierr.FromDriver(err)
	}
	return p, nil
}

func (h *Handler) requirePluginRegistry() (oci.PluginRegistry, error) {
	if h.plugins == nil {
		return nil, apierr.ServiceUnavailable("plugin OCI registry reader is not configured")
	}
	return h.plugins, nil
}

// readPluginPullSecret reads a cluster-shared registry credential's raw
// dockerconfigjson payload using platform credentials.
func (h *Handler) readPluginPullSecret(ctx context.Context, name string) ([]byte, error) {
	name = strings.TrimSpace(name)
	if name == "" {
		return nil, nil
	}
	st, err := h.requireState()
	if err != nil {
		return nil, err
	}
	reg, err := st.Registries().GetCluster(spec.WithoutIdentity(ctx), name)
	if err != nil {
		if errors.Is(err, driver.ErrNotFound) || errors.Is(err, driver.ErrInvalid) {
			return nil, apierr.BadRequest(fmt.Sprintf("pull secret %q not found", name))
		}
		return nil, apierr.FromDriver(err)
	}
	if len(reg.DockerConfigJSON) == 0 {
		return nil, apierr.BadRequest(fmt.Sprintf("pull secret %q is missing dockerconfigjson data", name))
	}
	return reg.DockerConfigJSON, nil
}

func pluginAllowsProject(scope spec.PluginScope, project string) bool {
	if scope.Type == "" || scope.Type == spec.PluginScopeCluster {
		return true
	}
	return slices.Contains(scope.Projects, project)
}

func (h *Handler) listPlugins(w http.ResponseWriter, r *http.Request) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	items, err := st.Plugins().List(r.Context())
	if err != nil {
		return apierr.FromDriver(err)
	}
	project := strings.TrimSpace(r.URL.Query().Get("project"))

	out := make([]PluginResponse, 0, len(items))
	indexByName := make(map[string]int, len(items))
	for _, item := range items {
		if project != "" && !pluginAllowsProject(item.Spec.Scope, project) {
			continue
		}
		resp := toPluginResponse(item)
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

	runtimeName := ""
	if h.runtime != nil {
		runtimeName = h.runtime.Name()
	}
	declaredRuntimePerms := extractDeclaredRuntimePermissions(res.Manifest)
	runtimeCompatible := isManifestCompatibleWithRuntime(res.Summaries.ComponentTypes, runtimeName)
	compatible := res.Compatible && runtimeCompatible
	incompatibleReason := res.IncompatibleReason
	if incompatibleReason == "" && !runtimeCompatible {
		incompatibleReason = fmt.Sprintf("plugin requires a different runtime (active runtime: %q)", runtimeName)
	}

	resp := PluginInspectResponse{
		Name:                       res.Manifest.Name,
		DisplayName:                res.Manifest.DisplayName,
		Description:                res.Manifest.Description,
		Version:                    res.Manifest.Version,
		ResolvedDigest:             res.Digest,
		PluginAPIVersion:           res.Manifest.PluginAPIVersion,
		Compatible:                 compatible,
		IncompatibleReason:         incompatibleReason,
		RuntimeName:                runtimeName,
		RuntimeCompatible:          runtimeCompatible,
		UIEntry:                    res.Manifest.UIEntry,
		ComponentTypes:             nonNilSlice(res.Summaries.ComponentTypes),
		Panels:                     nonNilSlice(res.Summaries.Panels),
		Actions:                    nonNilSlice(res.Summaries.Actions),
		DeclaredCapabilities:       nonNilSlice(res.Summaries.DeclaredCapabilities),
		DeclaredRuntimePermissions: declaredRuntimePerms,
	}

	lookupName := strings.TrimSpace(req.ExistingPlugin)
	if lookupName == "" {
		lookupName = res.Manifest.Name
	}
	if lookupName != "" {
		st, err := h.requireState()
		if err != nil {
			return err
		}
		existing, err := st.Plugins().Get(r.Context(), lookupName)
		if err == nil {
			resp.ExistingApprovedCapabilities = slices.Clone(existing.Spec.ApprovedCapabilities)
			resp.AddedCapabilities = unapprovedCapabilities(res.Summaries.DeclaredCapabilities, existing.Spec.ApprovedCapabilities)
			resp.ExistingApprovedRuntimePermissions = cloneRuntimePerms(existing.Spec.ApprovedRuntimePermissions)
			resp.AddedRuntimePermissions = diffRuntimePermissions(declaredRuntimePerms, existing.Spec.ApprovedRuntimePermissions)
		} else if !errors.Is(err, driver.ErrNotFound) {
			return apierr.FromDriver(err)
		}
	}

	httpx.WriteJSON(w, http.StatusOK, resp)
	return nil
}

func (h *Handler) createPlugin(w http.ResponseWriter, r *http.Request) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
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

	plugin := spec.Plugin{
		Name: name,
		Spec: spec.PluginSpec{
			Ref:                        ref,
			PullSecretRef:              req.PullSecretRef.toLocalObjectRef(),
			Scope:                      scope,
			Enabled:                    &enabled,
			ApprovedCapabilities:       approvedCaps,
			ApprovedRuntimePermissions: normalizeRuntimePerms(req.ApprovedRuntimePermissions),
		},
	}

	created, err := st.Plugins().Create(r.Context(), plugin)
	if err != nil {
		return apierr.FromDriver(err)
	}
	httpx.WriteJSON(w, http.StatusCreated, toPluginResponse(created))
	return nil
}

func (h *Handler) patchPlugin(w http.ResponseWriter, r *http.Request) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	var req patchPluginRequest
	if err := httpx.DecodeJSON(r, &req); err != nil {
		return err
	}
	plugin, err := h.requirePlugin(r.Context(), r.PathValue("name"))
	if err != nil {
		return err
	}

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
	if req.ApprovedRuntimePermissions != nil {
		plugin.Spec.ApprovedRuntimePermissions = normalizeRuntimePerms(*req.ApprovedRuntimePermissions)
	}

	updated, err := st.Plugins().Update(r.Context(), plugin)
	if err != nil {
		return apierr.FromDriver(err)
	}
	httpx.WriteJSON(w, http.StatusOK, toPluginResponse(updated))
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
	st, err := h.requireState()
	if err != nil {
		return err
	}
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

	if tree.TotalComponents > 0 && force {
		if plugin.Annotations == nil {
			plugin.Annotations = map[string]string{}
		}
		plugin.Annotations[annotationForceRemove] = "true"
		if _, err := st.Plugins().Update(r.Context(), plugin); err != nil {
			return apierr.FromDriver(err)
		}
	}
	if err := st.Plugins().Delete(r.Context(), plugin.Name); err != nil {
		return apierr.FromDriver(err)
	}
	httpx.NoContent(w)
	return nil
}

func (h *Handler) getPluginSchema(w http.ResponseWriter, r *http.Request) error {
	name := r.PathValue("name")
	componentType := r.PathValue("componentType")
	provider := strings.TrimSpace(r.URL.Query().Get("provider"))
	if componentType == "" {
		return apierr.BadRequest("componentType is required")
	}

	if devSess := h.devTunnels.get(identity(r.Context()).User, name); devSess != nil {
		for _, ct := range devSess.manifest.ComponentTypes {
			if ct.ID != componentType {
				continue
			}
			raw := bytes.TrimSpace(ct.EffectiveSettingsSchema(provider))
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

	ref, err := oci.RefWithDigest(plugin.Spec.Ref, plugin.Status.ResolvedDigest)
	if err != nil {
		return apierr.BadRequest(err.Error())
	}
	assets, err := h.fetchPluginAssets(r.Context(), plugin, ref)
	if err != nil {
		return err
	}

	for _, ct := range assets.Manifest.ComponentTypes {
		if ct.ID != componentType {
			continue
		}
		schema := bytes.TrimSpace(ct.EffectiveSettingsSchema(provider))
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
	if plugin.Status.Phase != spec.PluginPhaseReady {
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

	ref, err := oci.RefWithDigest(plugin.Spec.Ref, digest)
	if err != nil {
		return apierr.BadRequest(err.Error())
	}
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
	w.Header().Set("Cache-Control", "private, max-age=31536000, immutable")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(data)
	return nil
}

func (h *Handler) fetchPluginAssets(ctx context.Context, plugin spec.Plugin, ref string) (*oci.CachedArtifact, error) {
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

// pluginDependents scans Projects, Environments, Components, and Instances to
// build a deterministic sorted removal tree (Project -> Environment -> Component[]).
func (h *Handler) pluginDependents(ctx context.Context, pluginName string) (PluginDependentsResponse, error) {
	st, err := h.requireState()
	if err != nil {
		return PluginDependentsResponse{}, err
	}
	sysCtx := spec.WithoutIdentity(ctx)

	projects, err := st.Projects().List(sysCtx)
	if err != nil {
		return PluginDependentsResponse{}, apierr.FromDriver(err)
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

	envsByProject := make(map[string][]string, len(projects))
	matchedComponents := make(map[string]spec.Component)
	uniqueComponents := make(map[string]struct{})
	componentHasInstance := make(map[string]bool)

	for _, proj := range projects {
		envs, err := st.Environments().List(sysCtx, proj.Name)
		if err != nil {
			return PluginDependentsResponse{}, apierr.FromDriver(err)
		}
		for _, env := range envs {
			envsByProject[proj.Name] = append(envsByProject[proj.Name], env.Name)
		}

		comps, err := st.Components().List(sysCtx, proj.Name)
		if err != nil {
			return PluginDependentsResponse{}, apierr.FromDriver(err)
		}
		for _, comp := range comps {
			if comp.Spec.Plugin != pluginName && comp.Labels[labelPlugin] != pluginName {
				continue
			}
			key := proj.Name + "/" + comp.Name
			matchedComponents[key] = comp
			uniqueComponents[key] = struct{}{}
		}

		for _, env := range envs {
			insts, err := st.Instances().List(sysCtx, proj.Name, env.Name)
			if err != nil {
				return PluginDependentsResponse{}, apierr.FromDriver(err)
			}
			for _, inst := range insts {
				compName := inst.Labels[labelComponent]
				if compName == "" {
					compName = inst.Spec.Component
				}
				if compName == "" {
					compName = inst.Name
				}

				compKey := proj.Name + "/" + compName
				_, fromMatchedComp := matchedComponents[compKey]
				fromLabel := inst.Labels[labelPlugin] == pluginName
				if !fromMatchedComp && !fromLabel {
					continue
				}

				uniqueComponents[compKey] = struct{}{}
				componentHasInstance[compKey] = true
				addToTree(proj.Name, env.Name, compName)
			}
		}
	}

	// Include matched Components that do not yet have Instance objects.
	for key, comp := range matchedComponents {
		if componentHasInstance[key] {
			continue
		}
		proj := comp.Project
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

func normalizePluginScope(in *spec.PluginScope) (spec.PluginScope, error) {
	if in == nil {
		return spec.PluginScope{Type: spec.PluginScopeCluster}, nil
	}
	scopeType := in.Type
	if scopeType == "" {
		scopeType = spec.PluginScopeCluster
	}
	projects := make([]string, 0, len(in.Projects))
	for _, p := range in.Projects {
		if trimmed := strings.TrimSpace(p); trimmed != "" {
			projects = append(projects, trimmed)
		}
	}
	switch scopeType {
	case spec.PluginScopeCluster:
		if len(projects) > 0 {
			return spec.PluginScope{}, apierr.BadRequest("projects must be empty when scope type is Cluster")
		}
		return spec.PluginScope{Type: spec.PluginScopeCluster}, nil
	case spec.PluginScopeProjects:
		if len(projects) == 0 {
			return spec.PluginScope{}, apierr.BadRequest("projects must be non-empty when scope type is Projects")
		}
		return spec.PluginScope{Type: spec.PluginScopeProjects, Projects: projects}, nil
	default:
		return spec.PluginScope{}, apierr.BadRequest(fmt.Sprintf("invalid scope type %q: must be Cluster or Projects", scopeType))
	}
}

// validatePluginCapabilities verifies every requested capability against the
// supported Moonrake capability enum and deduplicates while preserving order.
func validatePluginCapabilities(caps []spec.PluginCapability) ([]spec.PluginCapability, error) {
	if len(caps) == 0 {
		return nil, nil
	}
	out := make([]spec.PluginCapability, 0, len(caps))
	seen := make(map[spec.PluginCapability]struct{}, len(caps))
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
func unapprovedCapabilities(declared, approved []spec.PluginCapability) []spec.PluginCapability {
	var added []spec.PluginCapability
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
