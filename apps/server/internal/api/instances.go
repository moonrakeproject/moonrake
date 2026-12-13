package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"sort"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/moonrakeproject/moonrake/apps/server/internal/platform/apierr"
	"github.com/moonrakeproject/moonrake/apps/server/internal/platform/httpx"
	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/packages/core/rbac"
	"github.com/moonrakeproject/moonrake/packages/core/schema"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
)

// ComponentOutputResponse represents one output published by a plugin-backed
// Instance. Value is strictly omitted whenever Sensitive is true.
type ComponentOutputResponse struct {
	Value     string `json:"value,omitempty"`
	Sensitive bool   `json:"sensitive"`
}

type InstanceResponse struct {
	Name             string                             `json:"name"`
	Namespace        string                             `json:"namespace"`
	CreatedAt        time.Time                          `json:"createdAt"`
	LastActor        string                             `json:"lastActor,omitempty"`
	Provider         string                             `json:"provider,omitempty"`
	SchemaVersion    int32                              `json:"schemaVersion,omitempty"`
	Settings         json.RawMessage                    `json:"settings,omitempty"`
	ComponentOutputs map[string]ComponentOutputResponse `json:"componentOutputs,omitempty"`
	Spec             spec.InstanceSpec                  `json:"spec"`
	Status           spec.InstanceStatus                `json:"status"`
}

func sanitizeComponentOutputs(raw map[string]spec.OutputValue) (map[string]ComponentOutputResponse, map[string]spec.OutputValue) {
	if len(raw) == 0 {
		return nil, nil
	}
	resp := make(map[string]ComponentOutputResponse, len(raw))
	safeStatus := make(map[string]spec.OutputValue, len(raw))
	for k, v := range raw {
		if v.Sensitive {
			resp[k] = ComponentOutputResponse{Sensitive: true}
			safeStatus[k] = spec.OutputValue{Sensitive: true}
		} else {
			resp[k] = ComponentOutputResponse{Value: v.Value, Sensitive: false}
			safeStatus[k] = spec.OutputValue{Value: v.Value, Sensitive: false}
		}
	}
	return resp, safeStatus
}

func toInstanceResponse(inst spec.Instance) InstanceResponse {
	outputsResp, safeStatusOutputs := sanitizeComponentOutputs(inst.Status.ComponentOutputs)
	statusCopy := inst.Status
	if safeStatusOutputs != nil {
		statusCopy.ComponentOutputs = safeStatusOutputs
	}
	activeProvider := inst.Status.Provider
	if activeProvider == "" {
		activeProvider = inst.Spec.Provider
	}
	return InstanceResponse{
		Name:             inst.Name,
		Namespace:        envNamespaceName(inst.Project, inst.Environment),
		CreatedAt:        inst.CreatedAt,
		LastActor:        inst.Annotations[annotationLastActor],
		Provider:         activeProvider,
		SchemaVersion:    inst.Spec.SchemaVersion,
		Settings:         cloneRawJSON(inst.Spec.Settings),
		ComponentOutputs: outputsResp,
		Spec:             inst.Spec,
		Status:           statusCopy,
	}
}

func (h *Handler) loadInstance(r *http.Request, env string) (spec.Instance, error) {
	st, err := h.requireState()
	if err != nil {
		return spec.Instance{}, err
	}
	project := r.PathValue("project")
	if _, err := h.requireEnvironment(r.Context(), project, env); err != nil {
		return spec.Instance{}, err
	}
	inst, err := st.Instances().Get(r.Context(), project, env, r.PathValue("instance"))
	if err != nil {
		return spec.Instance{}, apierr.FromDriver(err)
	}
	return inst, nil
}

func (h *Handler) listInstances(w http.ResponseWriter, r *http.Request) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	project, env := r.PathValue("project"), r.PathValue("env")
	if _, err := h.requireEnvironment(r.Context(), project, env); err != nil {
		return err
	}
	list, err := st.Instances().List(r.Context(), project, env)
	if err != nil {
		return apierr.FromDriver(err)
	}
	out := make([]InstanceResponse, 0, len(list))
	for i := range list {
		out = append(out, toInstanceResponse(list[i]))
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	httpx.WriteJSON(w, http.StatusOK, out)
	return nil
}

func (h *Handler) getInstance(w http.ResponseWriter, r *http.Request) error {
	si, err := h.loadInstance(r, r.PathValue("env"))
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, toInstanceResponse(si))
	return nil
}

type patchInstanceRequest struct {
	Release        *spec.Release    `json:"release,omitempty"`
	Provider       *string          `json:"provider,omitempty"`
	Settings       *json.RawMessage `json:"settings,omitempty"`
	ClearSettings  bool             `json:"clearSettings,omitempty"`
	Replicas       *int32           `json:"replicas,omitempty"`
	ClearReplicas  bool             `json:"clearReplicas,omitempty"`
	Resources      *spec.Resources  `json:"resources,omitempty"`
	ClearResources bool             `json:"clearResources,omitempty"`
	Env            *[]spec.EnvVar   `json:"env,omitempty"`
	Domains        *[]string        `json:"domains,omitempty"`
}

// permissionsFor returns what the patch needs for a target instance: deploy for
// the release, scale for replicas, and write for everything else.
func (req patchInstanceRequest) permissionsFor(project, env, instance string) []driver.Permission {
	envScope := driver.Scope{Level: driver.ScopeEnvironment, Project: project, Environment: env}
	var perms []driver.Permission
	if req.Release != nil {
		perms = append(perms, driver.Permission{Action: rbac.ActionInstancesDeploy, Scope: envScope, Resource: instance})
	}
	if req.Replicas != nil || req.ClearReplicas {
		perms = append(perms, driver.Permission{Action: rbac.ActionInstancesScale, Scope: envScope, Resource: instance})
	}
	if req.Provider != nil || req.Resources != nil || req.ClearResources || req.Env != nil || req.Domains != nil || req.Settings != nil || req.ClearSettings {
		perms = append(perms, driver.Permission{Action: rbac.ActionInstancesWrite, Scope: envScope, Resource: instance})
	}
	return perms
}

// permissions returns what the patch needs: deploy for the release, scale for
// replicas, and write for everything else.
func (req patchInstanceRequest) permissions(r *http.Request) []driver.Permission {
	return req.permissionsFor(r.PathValue("project"), r.PathValue("env"), r.PathValue("instance"))
}

func effectiveInstanceProvider(inst spec.Instance, comp spec.Component) string {
	return firstNonEmpty(
		strings.TrimSpace(inst.Status.Provider),
		strings.TrimSpace(inst.Spec.Provider),
		strings.TrimSpace(comp.Spec.Provider),
	)
}

func (h *Handler) applyInstancePatch(
	ctx context.Context,
	project string,
	si spec.Instance,
	req patchInstanceRequest,
	id spec.Identity,
) (spec.Instance, error) {
	var (
		comp       spec.Component
		compLoaded bool
	)
	loadComponent := func() (spec.Component, error) {
		if compLoaded {
			return comp, nil
		}
		c, err := h.requireComponent(ctx, project, si.Name)
		if err != nil {
			return spec.Component{}, err
		}
		comp = c
		compLoaded = true
		return comp, nil
	}

	if req.Release != nil {
		rel := *req.Release
		si.Spec.Release = &rel
	}
	if req.Provider != nil {
		want := strings.TrimSpace(*req.Provider)
		if si.Status.Provider != "" && want != si.Status.Provider {
			return spec.Instance{}, apierr.BadRequest(fmt.Sprintf("provider is locked to %q after provisioning and cannot be changed to %q", si.Status.Provider, want))
		}
		if want != "" {
			c, err := loadComponent()
			if err != nil {
				return spec.Instance{}, err
			}
			if c.Spec.Plugin == "" || c.Spec.ComponentType == "" {
				return spec.Instance{}, apierr.BadRequest("provider can only be set on plugin-backed components")
			}
			if err := h.validatePluginComponentProvider(ctx, c.Spec.Plugin, c.Spec.ComponentType, want); err != nil {
				return spec.Instance{}, err
			}
		}
		si.Spec.Provider = want
	}
	if req.ClearSettings {
		si.Spec.Settings = nil
	} else if req.Settings != nil {
		c, err := loadComponent()
		if err != nil {
			return spec.Instance{}, err
		}
		if c.Spec.Plugin == "" || c.Spec.ComponentType == "" {
			return spec.Instance{}, apierr.BadRequest("settings can only be updated on plugin-backed components")
		}
		normalizedOverride, err := schema.NormalizeObject(*req.Settings)
		if err != nil {
			return spec.Instance{}, apierr.BadRequest("invalid settings: " + err.Error())
		}
		mergedSettings, err := schema.DeepMergeObjects(c.Spec.Settings, normalizedOverride)
		if err != nil {
			return spec.Instance{}, apierr.BadRequest("invalid settings: " + err.Error())
		}
		provider := effectiveInstanceProvider(si, c)
		schemaVersion, err := h.validatePluginComponentSettings(ctx, project, c.Spec.Plugin, c.Spec.ComponentType, provider, mergedSettings)
		if err != nil {
			return spec.Instance{}, err
		}
		si.Spec.Settings = normalizedOverride
		if schemaVersion > 0 {
			si.Spec.SchemaVersion = schemaVersion
		}
	}
	if req.ClearReplicas {
		si.Spec.Replicas = nil
	} else if req.Replicas != nil {
		si.Spec.Replicas = req.Replicas
	}
	if req.ClearResources {
		si.Spec.Resources = nil
	} else if req.Resources != nil {
		si.Spec.Resources = req.Resources
	}
	if req.Env != nil {
		si.Spec.Env = *req.Env
	}
	if req.Domains != nil {
		si.Spec.Domains = *req.Domains
	}
	setLastActor(&si, id)
	return si, nil
}

func (h *Handler) patchInstance(w http.ResponseWriter, r *http.Request) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	var req patchInstanceRequest
	if err := httpx.DecodeJSON(r, &req); err != nil {
		return err
	}
	if err := h.require(r.Context(), req.permissions(r)...); err != nil {
		return err
	}
	si, err := h.loadInstance(r, r.PathValue("env"))
	if err != nil {
		return err
	}
	si, err = h.applyInstancePatch(r.Context(), r.PathValue("project"), si, req, identity(r.Context()))
	if err != nil {
		return err
	}

	updated, err := st.Instances().Update(r.Context(), si)
	if err != nil {
		return apierr.FromDriver(err)
	}
	httpx.WriteJSON(w, http.StatusOK, toInstanceResponse(updated))
	return nil
}

// redeployInstance stamps moonrake.io/resolve-requested with a fresh UUID so the
// reconciler resolves the tracked tag again and rolls out any new digest.
func (h *Handler) redeployInstance(w http.ResponseWriter, r *http.Request) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	reqID := uuid.NewString()
	id := identity(r.Context())
	var updated spec.Instance
	for attempt := range 3 {
		si, err := h.loadInstance(r, r.PathValue("env"))
		if err != nil {
			return err
		}
		si.Annotations = maps.Clone(si.Annotations)
		if si.Annotations == nil {
			si.Annotations = map[string]string{}
		}
		si.Annotations[annotationResolveRequested] = reqID
		setLastActor(&si, id)

		updated, err = st.Instances().Update(r.Context(), si)
		if err == nil {
			break
		}
		if !errors.Is(err, driver.ErrConflict) || attempt == 2 {
			return apierr.FromDriver(err)
		}
	}
	httpx.WriteJSON(w, http.StatusOK, toInstanceResponse(updated))
	return nil
}

type promoteInstanceRequest struct {
	FromEnvironment string `json:"fromEnvironment"`
}

// promoteInstance pins the target environment's Instance to the exact
// digest running in fromEnvironment.
func (h *Handler) promoteInstance(w http.ResponseWriter, r *http.Request) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	var req promoteInstanceRequest
	if err := httpx.DecodeJSON(r, &req); err != nil {
		return err
	}
	if req.FromEnvironment == "" {
		return apierr.BadRequest("fromEnvironment is required")
	}
	project, instanceName := r.PathValue("project"), r.PathValue("instance")
	if err := h.require(r.Context(), driver.Permission{
		Action:   rbac.ActionInstancesRead,
		Scope:    driver.Scope{Level: driver.ScopeEnvironment, Project: project, Environment: req.FromEnvironment},
		Resource: instanceName,
	}); err != nil {
		return err
	}

	src, err := h.loadInstance(r, req.FromEnvironment)
	if err != nil {
		return err
	}
	if src.Status.Digest == "" {
		return apierr.Conflict(fmt.Sprintf("component %q in %q has no resolved digest to promote", instanceName, req.FromEnvironment))
	}

	id := identity(r.Context())
	if h.deployGate != nil {
		if err := h.deployGate.CheckPromote(r.Context(), id, driver.PromoteCheckRequest{
			Project:         project,
			FromEnvironment: req.FromEnvironment,
			ToEnvironment:   r.PathValue("env"),
			Instance:        instanceName,
			Digest:          src.Status.Digest,
		}); err != nil {
			return apierr.FromDriver(err)
		}
	}
	var updated spec.Instance
	for attempt := range 3 {
		dst, err := h.loadInstance(r, r.PathValue("env"))
		if err != nil {
			return err
		}
		dst.Spec.Release = &spec.Release{
			Type:   spec.ReleasePin,
			Config: &spec.ReleaseConfig{Digest: src.Status.Digest},
		}
		setLastActor(&dst, id)
		updated, err = st.Instances().Update(r.Context(), dst)
		if err == nil {
			break
		}
		if !errors.Is(err, driver.ErrConflict) || attempt == 2 {
			return apierr.FromDriver(err)
		}
	}
	httpx.WriteJSON(w, http.StatusOK, toInstanceResponse(updated))
	return nil
}

func setLastActor(inst *spec.Instance, id spec.Identity) {
	inst.Annotations = maps.Clone(inst.Annotations)
	if inst.Annotations == nil {
		inst.Annotations = map[string]string{}
	}
	inst.Annotations[annotationLastActor] = id.User
}
