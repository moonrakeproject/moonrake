package api

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"sort"
	"strings"
	"time"

	apiextensionsv1 "k8s.io/apiextensions-apiserver/pkg/apis/apiextensions/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"sigs.k8s.io/controller-runtime/pkg/client"

	moonrakev1alpha1 "github.com/moonrakeproject/moonrake/apps/operator/api/v1alpha1"

	"github.com/moonrakeproject/moonrake/apps/backend/internal/oci"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/platform/apierr"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/platform/httpx"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/schema"
)

type ComponentResponse struct {
	Name          string                           `json:"name"`
	CreatedAt     time.Time                        `json:"createdAt"`
	Position      *Position                        `json:"position,omitempty"`
	Plugin        string                           `json:"plugin,omitempty"`
	ComponentType string                           `json:"componentType,omitempty"`
	SchemaVersion int32                            `json:"schemaVersion,omitempty"`
	Settings      json.RawMessage                  `json:"settings,omitempty"`
	Spec          moonrakev1alpha1.ComponentSpec   `json:"spec"`
	Status        moonrakev1alpha1.ComponentStatus `json:"status"`
}

func cloneRawJSON(j *apiextensionsv1.JSON) json.RawMessage {
	if j == nil {
		return nil
	}
	trimmed := bytes.TrimSpace(j.Raw)
	if len(trimmed) == 0 {
		return nil
	}
	return append(json.RawMessage(nil), trimmed...)
}

func toComponentResponse(c *moonrakev1alpha1.Component) ComponentResponse {
	return ComponentResponse{
		Name:          c.Name,
		CreatedAt:     c.CreationTimestamp.Time,
		Position:      parsePosition(c.Annotations),
		Plugin:        c.Spec.Plugin,
		ComponentType: c.Spec.ComponentType,
		SchemaVersion: c.Spec.SchemaVersion,
		Settings:      cloneRawJSON(c.Spec.Settings),
		Spec:          c.Spec,
		Status:        c.Status,
	}
}

func (h *Handler) listComponents(w http.ResponseWriter, r *http.Request) error {
	var list moonrakev1alpha1.ComponentList
	if err := h.discovery.List(r.Context(), &list, client.InNamespace(r.PathValue("project"))); err != nil {
		return apierr.FromKube(err)
	}
	out := make([]ComponentResponse, 0, len(list.Items))
	for i := range list.Items {
		out = append(out, toComponentResponse(&list.Items[i]))
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	httpx.WriteJSON(w, http.StatusOK, out)
	return nil
}

type createComponentRequest struct {
	Name          string                        `json:"name"`
	DisplayName   string                        `json:"displayName,omitempty"`
	Position      *Position                     `json:"position,omitempty"`
	Plugin        string                        `json:"plugin,omitempty"`
	ComponentType string                        `json:"componentType,omitempty"`
	Type          string                        `json:"type,omitempty"`
	Settings      json.RawMessage               `json:"settings,omitempty"`
	Source        *moonrakev1alpha1.Source      `json:"source,omitempty"`
	Port          int32                         `json:"port,omitempty"`
	HealthCheck   *moonrakev1alpha1.HealthCheck `json:"healthCheck,omitempty"`
	Replicas      *int32                        `json:"replicas,omitempty"`
	Resources     *moonrakev1alpha1.Resources   `json:"resources,omitempty"`
	Env           []moonrakev1alpha1.EnvVar     `json:"env,omitempty"`
}

func (h *Handler) createComponent(w http.ResponseWriter, r *http.Request) error {
	project := r.PathValue("project")
	if _, err := h.requireProject(r.Context(), project); err != nil {
		return err
	}
	var req createComponentRequest
	if err := httpx.DecodeJSON(r, &req); err != nil {
		return err
	}
	name := strings.TrimSpace(strings.ToLower(req.Name))
	if name == "" {
		return apierr.BadRequest("name is required")
	}

	var annotations map[string]string
	if req.Position != nil {
		annotations = map[string]string{annotationUIPosition: formatPosition(*req.Position)}
	}

	pluginName := strings.TrimSpace(strings.ToLower(req.Plugin))
	componentType := strings.TrimSpace(firstNonEmpty(req.ComponentType, req.Type))
	isPluginComponent := pluginName != "" || componentType != ""

	var comp *moonrakev1alpha1.Component
	if isPluginComponent {
		if pluginName == "" || componentType == "" {
			return apierr.BadRequest("plugin and componentType must both be provided")
		}
		if req.Source != nil || req.Port != 0 {
			return apierr.BadRequest("plugin and componentType cannot be combined with source or port")
		}

		normalizedSettings, err := schema.NormalizeObject(req.Settings)
		if err != nil {
			return apierr.BadRequest("invalid settings: " + err.Error())
		}
		schemaVersion, err := h.validatePluginComponentSettings(r.Context(), project, pluginName, componentType, normalizedSettings)
		if err != nil {
			return err
		}

		spec := moonrakev1alpha1.ComponentSpec{
			DisplayName:   strings.TrimSpace(req.DisplayName),
			Plugin:        pluginName,
			ComponentType: componentType,
			SchemaVersion: schemaVersion,
			Settings:      &apiextensionsv1.JSON{Raw: normalizedSettings},
			HealthCheck:   req.HealthCheck,
			Replicas:      req.Replicas,
			Resources:     req.Resources,
			Env:           req.Env,
		}
		comp = &moonrakev1alpha1.Component{
			ObjectMeta: metav1.ObjectMeta{
				Name:        name,
				Namespace:   project,
				Labels:      map[string]string{moonrakev1alpha1.LabelPlugin: pluginName},
				Annotations: annotations,
			},
			Spec: spec,
		}
	} else {
		var src moonrakev1alpha1.Source
		if req.Source != nil {
			src = *req.Source
		}
		if src.Type == "" {
			src.Type = moonrakev1alpha1.SourceGitHub
		}
		comp = &moonrakev1alpha1.Component{
			ObjectMeta: metav1.ObjectMeta{
				Name:        name,
				Namespace:   project,
				Annotations: annotations,
			},
			Spec: moonrakev1alpha1.ComponentSpec{
				DisplayName: strings.TrimSpace(req.DisplayName),
				Source:      src,
				Port:        req.Port,
				HealthCheck: req.HealthCheck,
				Replicas:    req.Replicas,
				Resources:   req.Resources,
				Env:         req.Env,
			},
		}
	}

	uc, err := h.userClient(r)
	if err != nil {
		return err
	}
	if err := uc.Client.Create(r.Context(), comp); err != nil {
		return apierr.FromUserKube(err)
	}
	httpx.WriteJSON(w, http.StatusCreated, toComponentResponse(comp))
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
	DisplayName      *string                       `json:"displayName,omitempty"`
	Position         *Position                     `json:"position,omitempty"`
	Settings         *json.RawMessage              `json:"settings,omitempty"`
	Source           *moonrakev1alpha1.Source      `json:"source,omitempty"`
	Port             *int32                        `json:"port,omitempty"`
	HealthCheck      *moonrakev1alpha1.HealthCheck `json:"healthCheck,omitempty"`
	ClearHealthCheck bool                          `json:"clearHealthCheck,omitempty"`
	Replicas         *int32                        `json:"replicas,omitempty"`
	Resources        *moonrakev1alpha1.Resources   `json:"resources,omitempty"`
	ClearResources   bool                          `json:"clearResources,omitempty"`
	Env              *[]moonrakev1alpha1.EnvVar    `json:"env,omitempty"`
}

func (h *Handler) patchComponent(w http.ResponseWriter, r *http.Request) error {
	var req patchComponentRequest
	if err := httpx.DecodeJSON(r, &req); err != nil {
		return err
	}
	project := r.PathValue("project")
	comp, err := h.requireComponent(r.Context(), project, r.PathValue("component"))
	if err != nil {
		return err
	}
	base := comp.DeepCopy()

	if req.DisplayName != nil {
		comp.Spec.DisplayName = strings.TrimSpace(*req.DisplayName)
	}
	if req.Position != nil {
		if comp.Annotations == nil {
			comp.Annotations = map[string]string{}
		}
		comp.Annotations[annotationUIPosition] = formatPosition(*req.Position)
	}
	if req.Settings != nil {
		if comp.Spec.Plugin == "" || comp.Spec.ComponentType == "" {
			return apierr.BadRequest("settings can only be updated on plugin-backed components")
		}
		normalizedSettings, err := schema.NormalizeObject(*req.Settings)
		if err != nil {
			return apierr.BadRequest("invalid settings: " + err.Error())
		}
		schemaVersion, err := h.validatePluginComponentSettings(r.Context(), project, comp.Spec.Plugin, comp.Spec.ComponentType, normalizedSettings)
		if err != nil {
			return err
		}
		comp.Spec.Settings = &apiextensionsv1.JSON{Raw: normalizedSettings}
		if schemaVersion > 0 {
			comp.Spec.SchemaVersion = schemaVersion
		}
	}
	if req.Source != nil {
		src := *req.Source
		if src.Type == "" {
			src.Type = moonrakev1alpha1.SourceGitHub
		}
		comp.Spec.Source = src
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

	uc, err := h.userClient(r)
	if err != nil {
		return err
	}
	if err := uc.Client.Patch(r.Context(), comp, client.MergeFromWithOptions(base, client.MergeFromWithOptimisticLock{})); err != nil {
		return apierr.FromUserKube(err)
	}
	httpx.WriteJSON(w, http.StatusOK, toComponentResponse(comp))
	return nil
}

func (h *Handler) deleteComponent(w http.ResponseWriter, r *http.Request) error {
	comp, err := h.requireComponent(r.Context(), r.PathValue("project"), r.PathValue("component"))
	if err != nil {
		return err
	}
	uc, err := h.userClient(r)
	if err != nil {
		return err
	}
	if err := uc.Client.Delete(r.Context(), comp); err != nil {
		return apierr.FromUserKube(err)
	}
	httpx.NoContent(w)
	return nil
}

// validatePluginComponentSettings verifies that plugin exists, is enabled and
// Ready, is scoped to project, declares componentType, and that settingsJSON
// conforms to the component type's JSON Schema 2020-12 definition.
func (h *Handler) validatePluginComponentSettings(
	ctx context.Context,
	project string,
	pluginName string,
	componentType string,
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
	if plugin.Status.Phase != moonrakev1alpha1.PluginPhaseReady {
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

	ref := oci.RefWithDigest(plugin.Spec.Ref, plugin.Status.ResolvedDigest)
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
				rawSchema = ct.SettingsSchema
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
