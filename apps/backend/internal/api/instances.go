package api

import (
	"encoding/json"
	"fmt"
	"net/http"
	"sort"
	"time"

	"github.com/google/uuid"
	apiextensionsv1 "k8s.io/apiextensions-apiserver/pkg/apis/apiextensions/v1"
	"sigs.k8s.io/controller-runtime/pkg/client"

	moonrakev1alpha1 "github.com/moonrakeproject/moonrake/apps/operator/api/v1alpha1"

	"github.com/moonrakeproject/moonrake/apps/backend/internal/authz"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/platform/apierr"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/platform/httpx"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/schema"
)

// ComponentOutputResponse represents one output published by a plugin-backed
// Instance. Value is strictly omitted whenever Sensitive is true.
type ComponentOutputResponse struct {
	Value     string `json:"value,omitempty"`
	Sensitive bool   `json:"sensitive"`
}

type InstanceResponse struct {
	Name             string                              `json:"name"`
	Namespace        string                              `json:"namespace"`
	CreatedAt        time.Time                           `json:"createdAt"`
	LastActor        string                              `json:"lastActor,omitempty"`
	SchemaVersion    int32                               `json:"schemaVersion,omitempty"`
	Settings         json.RawMessage                     `json:"settings,omitempty"`
	HelmRelease      *moonrakev1alpha1.HelmReleaseStatus `json:"helmRelease,omitempty"`
	ComponentOutputs map[string]ComponentOutputResponse  `json:"componentOutputs,omitempty"`
	Spec             moonrakev1alpha1.InstanceSpec       `json:"spec"`
	Status           moonrakev1alpha1.InstanceStatus     `json:"status"`
}

func sanitizeComponentOutputs(raw map[string]moonrakev1alpha1.OutputValue) (map[string]ComponentOutputResponse, map[string]moonrakev1alpha1.OutputValue) {
	if len(raw) == 0 {
		return nil, nil
	}
	resp := make(map[string]ComponentOutputResponse, len(raw))
	safeStatus := make(map[string]moonrakev1alpha1.OutputValue, len(raw))
	for k, v := range raw {
		if v.Sensitive {
			resp[k] = ComponentOutputResponse{Sensitive: true}
			safeStatus[k] = moonrakev1alpha1.OutputValue{Sensitive: true}
		} else {
			resp[k] = ComponentOutputResponse{Value: v.Value, Sensitive: false}
			safeStatus[k] = moonrakev1alpha1.OutputValue{Value: v.Value, Sensitive: false}
		}
	}
	return resp, safeStatus
}

func toInstanceResponse(inst *moonrakev1alpha1.Instance) InstanceResponse {
	outputsResp, safeStatusOutputs := sanitizeComponentOutputs(inst.Status.ComponentOutputs)
	statusCopy := inst.Status
	if safeStatusOutputs != nil {
		statusCopy.ComponentOutputs = safeStatusOutputs
	}
	return InstanceResponse{
		Name:             inst.Name,
		Namespace:        inst.Namespace,
		CreatedAt:        inst.CreationTimestamp.Time,
		LastActor:        inst.Annotations[moonrakev1alpha1.AnnotationLastActor],
		SchemaVersion:    inst.Spec.SchemaVersion,
		Settings:         cloneRawJSON(inst.Spec.Settings),
		HelmRelease:      inst.Status.HelmRelease,
		ComponentOutputs: outputsResp,
		Spec:             inst.Spec,
		Status:           statusCopy,
	}
}

// envNamespace returns the namespace of the request's environment after
// checking the environment exists in the project.
func (h *Handler) envNamespace(r *http.Request, env string) (string, error) {
	project := r.PathValue("project")
	if _, err := h.requireEnvironment(r.Context(), project, env); err != nil {
		return "", err
	}
	return moonrakev1alpha1.EnvironmentNamespace(project, env), nil
}

func (h *Handler) instance(r *http.Request, cl client.Reader, env string) (*moonrakev1alpha1.Instance, error) {
	ns, err := h.envNamespace(r, env)
	if err != nil {
		return nil, err
	}
	var inst moonrakev1alpha1.Instance
	if err := cl.Get(r.Context(), client.ObjectKey{Namespace: ns, Name: r.PathValue("instance")}, &inst); err != nil {
		return nil, apierr.FromUserKube(err)
	}
	return &inst, nil
}

func (h *Handler) listInstances(w http.ResponseWriter, r *http.Request) error {
	ns, err := h.envNamespace(r, r.PathValue("env"))
	if err != nil {
		return err
	}
	uc, err := h.userClient(r)
	if err != nil {
		return err
	}
	var list moonrakev1alpha1.InstanceList
	if err := uc.Client.List(r.Context(), &list, client.InNamespace(ns)); err != nil {
		return apierr.FromUserKube(err)
	}
	out := make([]InstanceResponse, 0, len(list.Items))
	for i := range list.Items {
		out = append(out, toInstanceResponse(&list.Items[i]))
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	httpx.WriteJSON(w, http.StatusOK, out)
	return nil
}

func (h *Handler) getInstance(w http.ResponseWriter, r *http.Request) error {
	uc, err := h.userClient(r)
	if err != nil {
		return err
	}
	si, err := h.instance(r, uc.Client, r.PathValue("env"))
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, toInstanceResponse(si))
	return nil
}

type patchInstanceRequest struct {
	Release        *moonrakev1alpha1.Release   `json:"release,omitempty"`
	Settings       *json.RawMessage            `json:"settings,omitempty"`
	ClearSettings  bool                        `json:"clearSettings,omitempty"`
	Replicas       *int32                      `json:"replicas,omitempty"`
	ClearReplicas  bool                        `json:"clearReplicas,omitempty"`
	Resources      *moonrakev1alpha1.Resources `json:"resources,omitempty"`
	ClearResources bool                        `json:"clearResources,omitempty"`
	Env            *[]moonrakev1alpha1.EnvVar  `json:"env,omitempty"`
	Domains        *[]string                   `json:"domains,omitempty"`
}

// checks returns what the patch needs: deploy for the release, scale for
// replicas, and patch for everything else.
func (req patchInstanceRequest) checks(r *http.Request, operatorNS string) []authz.Check {
	var checks []authz.Check
	if req.Release != nil {
		checks = append(checks, deployInstances.check(r, operatorNS))
	}
	if req.Replicas != nil || req.ClearReplicas {
		checks = append(checks, scaleInstances.check(r, operatorNS))
	}
	if req.Resources != nil || req.ClearResources || req.Env != nil || req.Domains != nil || req.Settings != nil || req.ClearSettings {
		checks = append(checks, patchInstances.check(r, operatorNS))
	}
	return checks
}

func (h *Handler) patchInstance(w http.ResponseWriter, r *http.Request) error {
	var req patchInstanceRequest
	if err := httpx.DecodeJSON(r, &req); err != nil {
		return err
	}
	id := identity(r.Context())
	if err := h.require(r.Context(), id, req.checks(r, h.operatorNS)...); err != nil {
		return err
	}
	uc, err := h.userClient(r)
	if err != nil {
		return err
	}
	si, err := h.instance(r, uc.Client, r.PathValue("env"))
	if err != nil {
		return err
	}
	base := si.DeepCopy()

	if req.Release != nil {
		si.Spec.Release = *req.Release
	}
	if req.ClearSettings {
		si.Spec.Settings = nil
	} else if req.Settings != nil {
		project := r.PathValue("project")
		comp, err := h.requireComponent(r.Context(), project, r.PathValue("instance"))
		if err != nil {
			return err
		}
		if comp.Spec.Plugin == "" || comp.Spec.ComponentType == "" {
			return apierr.BadRequest("settings can only be updated on plugin-backed components")
		}
		normalizedOverride, err := schema.NormalizeObject(*req.Settings)
		if err != nil {
			return apierr.BadRequest("invalid settings: " + err.Error())
		}
		var baseSettings []byte
		if comp.Spec.Settings != nil {
			baseSettings = comp.Spec.Settings.Raw
		}
		mergedSettings, err := schema.DeepMergeObjects(baseSettings, normalizedOverride)
		if err != nil {
			return apierr.BadRequest("invalid settings: " + err.Error())
		}
		schemaVersion, err := h.validatePluginComponentSettings(r.Context(), project, comp.Spec.Plugin, comp.Spec.ComponentType, mergedSettings)
		if err != nil {
			return err
		}
		si.Spec.Settings = &apiextensionsv1.JSON{Raw: normalizedOverride}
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
	setLastActor(si, id)

	if err := uc.Client.Patch(r.Context(), si, client.MergeFromWithOptions(base, client.MergeFromWithOptimisticLock{})); err != nil {
		return apierr.FromUserKube(err)
	}
	httpx.WriteJSON(w, http.StatusOK, toInstanceResponse(si))
	return nil
}

// redeployInstance stamps moonrake.io/resolve-requested with a fresh UUID so the
// operator resolves the tracked tag again and rolls out any new digest.
func (h *Handler) redeployInstance(w http.ResponseWriter, r *http.Request) error {
	uc, err := h.userClient(r)
	if err != nil {
		return err
	}
	si, err := h.instance(r, uc.Client, r.PathValue("env"))
	if err != nil {
		return err
	}
	base := si.DeepCopy()
	if si.Annotations == nil {
		si.Annotations = map[string]string{}
	}
	si.Annotations[moonrakev1alpha1.AnnotationResolveRequested] = uuid.NewString()
	setLastActor(si, identity(r.Context()))

	if err := uc.Client.Patch(r.Context(), si, client.MergeFrom(base)); err != nil {
		return apierr.FromUserKube(err)
	}
	httpx.WriteJSON(w, http.StatusOK, toInstanceResponse(si))
	return nil
}

type promoteInstanceRequest struct {
	FromEnvironment string `json:"fromEnvironment"`
}

// promoteInstance pins the target environment's Instance to the exact
// digest running in fromEnvironment.
func (h *Handler) promoteInstance(w http.ResponseWriter, r *http.Request) error {
	var req promoteInstanceRequest
	if err := httpx.DecodeJSON(r, &req); err != nil {
		return err
	}
	if req.FromEnvironment == "" {
		return apierr.BadRequest("fromEnvironment is required")
	}
	project, instanceName := r.PathValue("project"), r.PathValue("instance")
	id := identity(r.Context())
	if err := h.require(r.Context(), id, authz.Check{
		Verb: "get", Group: groupMoonrake, Resource: "instances",
		Namespace: moonrakev1alpha1.EnvironmentNamespace(project, req.FromEnvironment), Name: instanceName,
	}); err != nil {
		return err
	}

	uc, err := h.userClient(r)
	if err != nil {
		return err
	}

	src, err := h.instance(r, uc.Client, req.FromEnvironment)
	if err != nil {
		return err
	}
	if src.Status.Digest == "" {
		return apierr.Conflict(fmt.Sprintf("component %q in %q has no resolved digest to promote", instanceName, req.FromEnvironment))
	}
	dst, err := h.instance(r, uc.Client, r.PathValue("env"))
	if err != nil {
		return err
	}
	base := dst.DeepCopy()
	dst.Spec.Release = moonrakev1alpha1.Release{
		Type:   moonrakev1alpha1.ReleasePin,
		Config: &moonrakev1alpha1.ReleaseConfig{Digest: src.Status.Digest},
	}
	setLastActor(dst, id)
	if err := uc.Client.Patch(r.Context(), dst, client.MergeFromWithOptions(base, client.MergeFromWithOptimisticLock{})); err != nil {
		return apierr.FromUserKube(err)
	}
	httpx.WriteJSON(w, http.StatusOK, toInstanceResponse(dst))
	return nil
}

func setLastActor(inst *moonrakev1alpha1.Instance, id authz.Identity) {
	if inst.Annotations == nil {
		inst.Annotations = map[string]string{}
	}
	inst.Annotations[moonrakev1alpha1.AnnotationLastActor] = id.User
}
