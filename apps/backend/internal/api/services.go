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

type ServiceResponse struct {
	Name          string                         `json:"name"`
	CreatedAt     time.Time                      `json:"createdAt"`
	Position      *Position                      `json:"position,omitempty"`
	Plugin        string                         `json:"plugin,omitempty"`
	ServiceType   string                         `json:"serviceType,omitempty"`
	SchemaVersion int32                          `json:"schemaVersion,omitempty"`
	Settings      json.RawMessage                `json:"settings,omitempty"`
	Spec          moonrakev1alpha1.ServiceSpec   `json:"spec"`
	Status        moonrakev1alpha1.ServiceStatus `json:"status"`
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

func toServiceResponse(s *moonrakev1alpha1.Service) ServiceResponse {
	return ServiceResponse{
		Name:          s.Name,
		CreatedAt:     s.CreationTimestamp.Time,
		Position:      parsePosition(s.Annotations),
		Plugin:        s.Spec.Plugin,
		ServiceType:   s.Spec.ServiceType,
		SchemaVersion: s.Spec.SchemaVersion,
		Settings:      cloneRawJSON(s.Spec.Settings),
		Spec:          s.Spec,
		Status:        s.Status,
	}
}

func (h *Handler) listServices(w http.ResponseWriter, r *http.Request) error {
	var list moonrakev1alpha1.ServiceList
	if err := h.discovery.List(r.Context(), &list, client.InNamespace(r.PathValue("project"))); err != nil {
		return apierr.FromKube(err)
	}
	out := make([]ServiceResponse, 0, len(list.Items))
	for i := range list.Items {
		out = append(out, toServiceResponse(&list.Items[i]))
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	httpx.WriteJSON(w, http.StatusOK, out)
	return nil
}

type createServiceRequest struct {
	Name        string                        `json:"name"`
	DisplayName string                        `json:"displayName,omitempty"`
	Position    *Position                     `json:"position,omitempty"`
	Plugin      string                        `json:"plugin,omitempty"`
	ServiceType string                        `json:"serviceType,omitempty"`
	Type        string                        `json:"type,omitempty"`
	Settings    json.RawMessage               `json:"settings,omitempty"`
	Source      *moonrakev1alpha1.Source      `json:"source,omitempty"`
	Port        int32                         `json:"port,omitempty"`
	HealthCheck *moonrakev1alpha1.HealthCheck `json:"healthCheck,omitempty"`
	Replicas    *int32                        `json:"replicas,omitempty"`
	Resources   *moonrakev1alpha1.Resources   `json:"resources,omitempty"`
	Env         []moonrakev1alpha1.EnvVar     `json:"env,omitempty"`
}

func (h *Handler) createService(w http.ResponseWriter, r *http.Request) error {
	project := r.PathValue("project")
	if _, err := h.requireProject(r.Context(), project); err != nil {
		return err
	}
	var req createServiceRequest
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
	serviceType := strings.TrimSpace(firstNonEmpty(req.ServiceType, req.Type))
	isPluginService := pluginName != "" || serviceType != ""

	var svc *moonrakev1alpha1.Service
	if isPluginService {
		if pluginName == "" || serviceType == "" {
			return apierr.BadRequest("plugin and serviceType must both be provided")
		}
		if req.Source != nil || req.Port != 0 {
			return apierr.BadRequest("plugin and serviceType cannot be combined with source or port")
		}

		normalizedSettings, err := schema.NormalizeObject(req.Settings)
		if err != nil {
			return apierr.BadRequest("invalid settings: " + err.Error())
		}
		schemaVersion, err := h.validatePluginServiceSettings(r.Context(), project, pluginName, serviceType, normalizedSettings)
		if err != nil {
			return err
		}

		spec := moonrakev1alpha1.ServiceSpec{
			DisplayName:   strings.TrimSpace(req.DisplayName),
			Plugin:        pluginName,
			ServiceType:   serviceType,
			SchemaVersion: schemaVersion,
			Settings:      &apiextensionsv1.JSON{Raw: normalizedSettings},
			HealthCheck:   req.HealthCheck,
			Replicas:      req.Replicas,
			Resources:     req.Resources,
			Env:           req.Env,
		}
		svc = &moonrakev1alpha1.Service{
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
		svc = &moonrakev1alpha1.Service{
			ObjectMeta: metav1.ObjectMeta{
				Name:        name,
				Namespace:   project,
				Annotations: annotations,
			},
			Spec: moonrakev1alpha1.ServiceSpec{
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
	if err := uc.Client.Create(r.Context(), svc); err != nil {
		return apierr.FromUserKube(err)
	}
	httpx.WriteJSON(w, http.StatusCreated, toServiceResponse(svc))
	return nil
}

func (h *Handler) getService(w http.ResponseWriter, r *http.Request) error {
	svc, err := h.requireService(r.Context(), r.PathValue("project"), r.PathValue("service"))
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, toServiceResponse(svc))
	return nil
}

type patchServiceRequest struct {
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

func (h *Handler) patchService(w http.ResponseWriter, r *http.Request) error {
	var req patchServiceRequest
	if err := httpx.DecodeJSON(r, &req); err != nil {
		return err
	}
	project := r.PathValue("project")
	svc, err := h.requireService(r.Context(), project, r.PathValue("service"))
	if err != nil {
		return err
	}
	base := svc.DeepCopy()

	if req.DisplayName != nil {
		svc.Spec.DisplayName = strings.TrimSpace(*req.DisplayName)
	}
	if req.Position != nil {
		if svc.Annotations == nil {
			svc.Annotations = map[string]string{}
		}
		svc.Annotations[annotationUIPosition] = formatPosition(*req.Position)
	}
	if req.Settings != nil {
		if svc.Spec.Plugin == "" || svc.Spec.ServiceType == "" {
			return apierr.BadRequest("settings can only be updated on plugin-backed services")
		}
		normalizedSettings, err := schema.NormalizeObject(*req.Settings)
		if err != nil {
			return apierr.BadRequest("invalid settings: " + err.Error())
		}
		schemaVersion, err := h.validatePluginServiceSettings(r.Context(), project, svc.Spec.Plugin, svc.Spec.ServiceType, normalizedSettings)
		if err != nil {
			return err
		}
		svc.Spec.Settings = &apiextensionsv1.JSON{Raw: normalizedSettings}
		if schemaVersion > 0 {
			svc.Spec.SchemaVersion = schemaVersion
		}
	}
	if req.Source != nil {
		src := *req.Source
		if src.Type == "" {
			src.Type = moonrakev1alpha1.SourceGitHub
		}
		svc.Spec.Source = src
	}
	if req.Port != nil {
		svc.Spec.Port = *req.Port
	}
	if req.ClearHealthCheck {
		svc.Spec.HealthCheck = nil
	} else if req.HealthCheck != nil {
		svc.Spec.HealthCheck = req.HealthCheck
	}
	if req.Replicas != nil {
		svc.Spec.Replicas = req.Replicas
	}
	if req.ClearResources {
		svc.Spec.Resources = nil
	} else if req.Resources != nil {
		svc.Spec.Resources = req.Resources
	}
	if req.Env != nil {
		svc.Spec.Env = *req.Env
	}

	uc, err := h.userClient(r)
	if err != nil {
		return err
	}
	if err := uc.Client.Patch(r.Context(), svc, client.MergeFromWithOptions(base, client.MergeFromWithOptimisticLock{})); err != nil {
		return apierr.FromUserKube(err)
	}
	httpx.WriteJSON(w, http.StatusOK, toServiceResponse(svc))
	return nil
}

func (h *Handler) deleteService(w http.ResponseWriter, r *http.Request) error {
	svc, err := h.requireService(r.Context(), r.PathValue("project"), r.PathValue("service"))
	if err != nil {
		return err
	}
	uc, err := h.userClient(r)
	if err != nil {
		return err
	}
	if err := uc.Client.Delete(r.Context(), svc); err != nil {
		return apierr.FromUserKube(err)
	}
	httpx.NoContent(w)
	return nil
}

// validatePluginServiceSettings verifies that plugin exists, is enabled and
// Ready, is scoped to project, declares serviceType, and that settingsJSON
// conforms to the service type's JSON Schema 2020-12 definition.
func (h *Handler) validatePluginServiceSettings(
	ctx context.Context,
	project string,
	pluginName string,
	serviceType string,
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
	for _, st := range plugin.Status.ServiceTypes {
		if st.ID == serviceType {
			foundSummary = true
			schemaVersion = st.SchemaVersion
			break
		}
	}
	if !foundSummary {
		return 0, apierr.BadRequest(fmt.Sprintf("service type %q is not declared on plugin %q", serviceType, pluginName))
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
		for _, st := range assets.Manifest.ServiceTypes {
			if st.ID == serviceType {
				foundSchema = true
				rawSchema = st.SettingsSchema
				if schemaVersion == 0 {
					schemaVersion = st.SchemaVersion
				}
				break
			}
		}
	}
	if !foundSchema {
		return 0, apierr.BadRequest(fmt.Sprintf("service type %q schema not found in plugin %q", serviceType, pluginName))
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
