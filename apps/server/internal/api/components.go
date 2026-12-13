package api

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"sort"
	"strings"
	"time"

	"github.com/moonrakeproject/moonrake/apps/server/internal/platform/apierr"
	"github.com/moonrakeproject/moonrake/apps/server/internal/platform/httpx"
	"github.com/moonrakeproject/moonrake/packages/core/oci"
	"github.com/moonrakeproject/moonrake/packages/core/schema"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
)

type ComponentResponse struct {
	Name          string               `json:"name"`
	CreatedAt     time.Time            `json:"createdAt"`
	Position      *Position            `json:"position,omitempty"`
	Plugin        string               `json:"plugin,omitempty"`
	ComponentType string               `json:"componentType,omitempty"`
	Provider      string               `json:"provider,omitempty"`
	SchemaVersion int32                `json:"schemaVersion,omitempty"`
	Settings      json.RawMessage      `json:"settings,omitempty"`
	Spec          spec.ComponentSpec   `json:"spec"`
	Status        spec.ComponentStatus `json:"status"`
}

func cloneRawJSON(raw json.RawMessage) json.RawMessage {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return nil
	}
	return append(json.RawMessage(nil), trimmed...)
}

func toComponentResponse(c spec.Component) ComponentResponse {
	pos := c.Spec.Position
	if pos == nil {
		pos = parsePosition(c.Annotations)
	}
	return ComponentResponse{
		Name:          c.Name,
		CreatedAt:     c.CreatedAt,
		Position:      pos,
		Plugin:        c.Spec.Plugin,
		ComponentType: c.Spec.ComponentType,
		Provider:      c.Spec.Provider,
		SchemaVersion: c.Spec.SchemaVersion,
		Settings:      cloneRawJSON(c.Spec.Settings),
		Spec:          c.Spec,
		Status:        c.Status,
	}
}

func (h *Handler) listComponents(w http.ResponseWriter, r *http.Request) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	list, err := st.Components().List(r.Context(), r.PathValue("project"))
	if err != nil {
		return apierr.FromDriver(err)
	}
	out := make([]ComponentResponse, 0, len(list))
	for i := range list {
		out = append(out, toComponentResponse(list[i]))
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	httpx.WriteJSON(w, http.StatusOK, out)
	return nil
}

type createComponentRequest struct {
	Name          string            `json:"name"`
	DisplayName   string            `json:"displayName,omitempty"`
	Position      *Position         `json:"position,omitempty"`
	Plugin        string            `json:"plugin,omitempty"`
	ComponentType string            `json:"componentType,omitempty"`
	Type          string            `json:"type,omitempty"`
	Provider      string            `json:"provider,omitempty"`
	Settings      json.RawMessage   `json:"settings,omitempty"`
	Source        *spec.Source      `json:"source,omitempty"`
	Port          int32             `json:"port,omitempty"`
	HealthCheck   *spec.HealthCheck `json:"healthCheck,omitempty"`
	Replicas      *int32            `json:"replicas,omitempty"`
	Resources     *spec.Resources   `json:"resources,omitempty"`
	Env           []spec.EnvVar     `json:"env,omitempty"`
}

func (h *Handler) buildComponentFromCreate(
	ctx context.Context,
	project string,
	req createComponentRequest,
) (spec.Component, createComponentRequest, error) {
	name := strings.TrimSpace(strings.ToLower(req.Name))
	if name == "" {
		return spec.Component{}, createComponentRequest{}, apierr.BadRequest("name is required")
	}

	var annotations map[string]string
	if req.Position != nil {
		annotations = map[string]string{annotationUIPosition: formatPosition(*req.Position)}
	}

	displayName := strings.TrimSpace(req.DisplayName)
	pluginName := strings.TrimSpace(strings.ToLower(req.Plugin))
	componentType := strings.TrimSpace(firstNonEmpty(req.ComponentType, req.Type))
	isPluginComponent := pluginName != "" || componentType != ""

	normalized := req
	normalized.Name = name
	normalized.DisplayName = displayName

	if isPluginComponent {
		if pluginName == "" || componentType == "" {
			return spec.Component{}, createComponentRequest{}, apierr.BadRequest("plugin and componentType must both be provided")
		}
		if req.Source != nil || req.Port != 0 {
			return spec.Component{}, createComponentRequest{}, apierr.BadRequest("plugin and componentType cannot be combined with source or port")
		}

		providerID := strings.TrimSpace(req.Provider)
		normalizedSettings, err := schema.NormalizeObject(req.Settings)
		if err != nil {
			return spec.Component{}, createComponentRequest{}, apierr.BadRequest("invalid settings: " + err.Error())
		}
		schemaVersion, err := h.validatePluginComponentSettings(ctx, project, pluginName, componentType, providerID, normalizedSettings)
		if err != nil {
			return spec.Component{}, createComponentRequest{}, err
		}
		if providerID != "" {
			if err := h.validatePluginComponentProvider(ctx, pluginName, componentType, providerID); err != nil {
				return spec.Component{}, createComponentRequest{}, err
			}
		}

		normalized.Plugin = pluginName
		normalized.ComponentType = componentType
		normalized.Type = ""
		normalized.Provider = providerID
		normalized.Settings = normalizedSettings

		comp := spec.Component{
			Name:        name,
			Project:     project,
			Labels:      map[string]string{labelPlugin: pluginName},
			Annotations: annotations,
			Spec: spec.ComponentSpec{
				DisplayName:   displayName,
				Plugin:        pluginName,
				ComponentType: componentType,
				Provider:      providerID,
				SchemaVersion: schemaVersion,
				Settings:      normalizedSettings,
				HealthCheck:   req.HealthCheck,
				Replicas:      req.Replicas,
				Resources:     req.Resources,
				Env:           req.Env,
				Position:      req.Position,
			},
		}
		return comp, normalized, nil
	}

	var src spec.Source
	if req.Source != nil {
		src = *req.Source
	}
	if src.Type == "" {
		src.Type = spec.SourceGitHub
	}
	normalized.Plugin = ""
	normalized.ComponentType = ""
	normalized.Type = ""
	normalized.Settings = nil
	normalized.Source = &src

	comp := spec.Component{
		Name:        name,
		Project:     project,
		Annotations: annotations,
		Spec: spec.ComponentSpec{
			DisplayName: displayName,
			Source:      &src,
			Port:        req.Port,
			HealthCheck: req.HealthCheck,
			Replicas:    req.Replicas,
			Resources:   req.Resources,
			Env:         req.Env,
			Position:    req.Position,
		},
	}
	return comp, normalized, nil
}

func (h *Handler) createComponent(w http.ResponseWriter, r *http.Request) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	project := r.PathValue("project")
	if _, err := h.requireProject(r.Context(), project); err != nil {
		return err
	}
	var req createComponentRequest
	if err := httpx.DecodeJSON(r, &req); err != nil {
		return err
	}
	comp, _, err := h.buildComponentFromCreate(r.Context(), project, req)
	if err != nil {
		return err
	}

	created, err := st.Components().Create(r.Context(), comp)
	if err != nil {
		return apierr.FromDriver(err)
	}
	httpx.WriteJSON(w, http.StatusCreated, toComponentResponse(created))
	return nil
}

func (h *Handler) getComponent(w http.ResponseWriter, r *http.Request) error {
	comp, err := h.requireComponent(r.Context(), r.PathValue("project"), r.PathValue("component"))
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, toComponentResponse(comp))
	return nil
}

type patchComponentRequest struct {
	DisplayName      *string           `json:"displayName,omitempty"`
	Position         *Position         `json:"position,omitempty"`
	Settings         *json.RawMessage  `json:"settings,omitempty"`
	Source           *spec.Source      `json:"source,omitempty"`
	Port             *int32            `json:"port,omitempty"`
	HealthCheck      *spec.HealthCheck `json:"healthCheck,omitempty"`
	ClearHealthCheck bool              `json:"clearHealthCheck,omitempty"`
	Replicas         *int32            `json:"replicas,omitempty"`
	Resources        *spec.Resources   `json:"resources,omitempty"`
	ClearResources   bool              `json:"clearResources,omitempty"`
	Env              *[]spec.EnvVar    `json:"env,omitempty"`
}

func (h *Handler) applyComponentPatch(
	ctx context.Context,
	project string,
	comp spec.Component,
	req patchComponentRequest,
) (spec.Component, error) {
	if req.DisplayName != nil {
		comp.Spec.DisplayName = strings.TrimSpace(*req.DisplayName)
	}
	if req.Position != nil {
		pos := *req.Position
		comp.Spec.Position = &pos
		comp.Annotations = maps.Clone(comp.Annotations)
		if comp.Annotations == nil {
			comp.Annotations = map[string]string{}
		}
		comp.Annotations[annotationUIPosition] = formatPosition(pos)
	}
	if req.Settings != nil {
		if comp.Spec.Plugin == "" || comp.Spec.ComponentType == "" {
			return spec.Component{}, apierr.BadRequest("settings can only be updated on plugin-backed components")
		}
		normalizedSettings, err := schema.NormalizeObject(*req.Settings)
		if err != nil {
			return spec.Component{}, apierr.BadRequest("invalid settings: " + err.Error())
		}
		schemaVersion, err := h.validatePluginComponentSettings(ctx, project, comp.Spec.Plugin, comp.Spec.ComponentType, comp.Spec.Provider, normalizedSettings)
		if err != nil {
			return spec.Component{}, err
		}
		comp.Spec.Settings = normalizedSettings
		if schemaVersion > 0 {
			comp.Spec.SchemaVersion = schemaVersion
		}
	}
	if req.Source != nil {
		src := *req.Source
		if src.Type == "" {
			src.Type = spec.SourceGitHub
		}
		comp.Spec.Source = &src
	}
	if req.Port != nil {
		comp.Spec.Port = *req.Port
	}
	if req.ClearHealthCheck {
		comp.Spec.HealthCheck = nil
	} else if req.HealthCheck != nil {
		comp.Spec.HealthCheck = req.HealthCheck
	}
	if req.Replicas != nil {
		comp.Spec.Replicas = req.Replicas
	}
	if req.ClearResources {
		comp.Spec.Resources = nil
	} else if req.Resources != nil {
		comp.Spec.Resources = req.Resources
	}
	if req.Env != nil {
		comp.Spec.Env = *req.Env
	}
	return comp, nil
}

func (h *Handler) patchComponent(w http.ResponseWriter, r *http.Request) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	var req patchComponentRequest
	if err := httpx.DecodeJSON(r, &req); err != nil {
		return err
	}
	project := r.PathValue("project")
	comp, err := h.requireComponent(r.Context(), project, r.PathValue("component"))
	if err != nil {
		return err
	}
	comp, err = h.applyComponentPatch(r.Context(), project, comp, req)
	if err != nil {
		return err
	}

	updated, err := st.Components().Update(r.Context(), comp)
	if err != nil {
		return apierr.FromDriver(err)
	}
	httpx.WriteJSON(w, http.StatusOK, toComponentResponse(updated))
	return nil
}

func (h *Handler) deleteComponent(w http.ResponseWriter, r *http.Request) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	comp, err := h.requireComponent(r.Context(), r.PathValue("project"), r.PathValue("component"))
	if err != nil {
		return err
	}
	if err := st.Components().Delete(r.Context(), comp.Project, comp.Name); err != nil {
		return apierr.FromDriver(err)
	}
	httpx.NoContent(w)
	return nil
}

// validatePluginComponentSettings verifies that plugin exists, is enabled and
// Ready, is scoped to project, declares componentType, and that settingsJSON
// conforms to the component type's effective JSON Schema 2020-12 definition
// for provider (falling back to the base schema when provider has no override).
func (h *Handler) validatePluginComponentSettings(
	ctx context.Context,
	project string,
	pluginName string,
	componentType string,
	provider string,
	settingsJSON []byte,
) (int32, error) {
	plugin, err := h.requirePlugin(ctx, pluginName)
	if err != nil {
		return 0, err
	}
	if !pluginAllowsProject(plugin.Spec.Scope, project) {
		return 0, apierr.Forbidden(fmt.Sprintf("plugin %q is not scoped to project %q", pluginName, project))
	}
	if plugin.Spec.Enabled != nil && !*plugin.Spec.Enabled {
		return 0, apierr.BadRequest(fmt.Sprintf("plugin %q is disabled", pluginName))
	}
	if plugin.Status.Phase != spec.PluginPhaseReady {
		return 0, apierr.BadRequest(fmt.Sprintf("plugin %q is not ready (phase: %s)", pluginName, plugin.Status.Phase))
	}

	var (
		foundSummary  bool
		schemaVersion int32
	)
	for _, ct := range plugin.Status.ComponentTypes {
		if ct.ID == componentType {
			foundSummary = true
			schemaVersion = ct.SchemaVersion
			break
		}
	}
	if !foundSummary {
		return 0, apierr.BadRequest(fmt.Sprintf("component type %q is not declared on plugin %q", componentType, pluginName))
	}

	ref, err := oci.RefWithDigest(plugin.Spec.Ref, plugin.Status.ResolvedDigest)
	if err != nil {
		return 0, apierr.BadRequest(err.Error())
	}
	assets, err := h.fetchPluginAssets(ctx, plugin, ref)
	if err != nil {
		return 0, err
	}

	var (
		foundSchema bool
		rawSchema   []byte
	)
	if assets != nil && assets.Manifest != nil {
		for _, ct := range assets.Manifest.ComponentTypes {
			if ct.ID == componentType {
				foundSchema = true
				rawSchema = ct.EffectiveSettingsSchema(provider)
				if schemaVersion == 0 {
					schemaVersion = ct.SchemaVersion
				}
				break
			}
		}
	}
	if !foundSchema {
		return 0, apierr.BadRequest(fmt.Sprintf("component type %q schema not found in plugin %q", componentType, pluginName))
	}

	if err := schema.Validate(rawSchema, settingsJSON); err != nil {
		var ve *schema.ValidationError
		if errors.As(err, &ve) {
			return 0, apierr.BadRequestWithDetails("settings validation failed: "+ve.Error(), ve.Errors)
		}
		return 0, apierr.Internal(err)
	}
	return schemaVersion, nil
}
