package api

import (
	"net/http"
	"sort"
	"strings"
	"time"

	"github.com/moonrakeproject/moonrake/apps/server/internal/platform/apierr"
	"github.com/moonrakeproject/moonrake/apps/server/internal/platform/httpx"
	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/packages/core/rbac"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
)

type EnvironmentResponse struct {
	Name      string                 `json:"name"`
	Labels    map[string]string      `json:"labels,omitempty"`
	CreatedAt time.Time              `json:"createdAt"`
	Spec      spec.EnvironmentSpec   `json:"spec"`
	Status    spec.EnvironmentStatus `json:"status"`
}

func toEnvironmentResponse(e spec.Environment) EnvironmentResponse {
	return EnvironmentResponse{
		Name:      e.Name,
		Labels:    userLabels(e.Labels),
		CreatedAt: e.CreatedAt,
		Spec:      e.Spec,
		Status:    e.Status,
	}
}

// listEnvironments returns the project's Environments the identity may see.
func (h *Handler) listEnvironments(w http.ResponseWriter, r *http.Request) error {
	envs, err := h.visibleEnvironments(r.Context(), r.PathValue("project"))
	if err != nil {
		return err
	}
	out := make([]EnvironmentResponse, 0, len(envs))
	for i := range envs {
		out = append(out, toEnvironmentResponse(envs[i]))
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	httpx.WriteJSON(w, http.StatusOK, out)
	return nil
}

type createEnvironmentRequest struct {
	Name        string            `json:"name"`
	DisplayName string            `json:"displayName,omitempty"`
	Labels      map[string]string `json:"labels,omitempty"`
	Variables   []spec.EnvVar     `json:"variables,omitempty"`
}

func (h *Handler) createEnvironment(w http.ResponseWriter, r *http.Request) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	project := r.PathValue("project")
	if _, err := h.requireProject(r.Context(), project); err != nil {
		return err
	}
	var req createEnvironmentRequest
	if err := httpx.DecodeJSON(r, &req); err != nil {
		return err
	}
	var labels map[string]string
	if len(req.Labels) > 0 {
		// Setting environment labels can grant access to label-selected SecretStores,
		// so only cluster admins may set labels.
		if err := h.require(r.Context(), driver.Permission{
			Action: rbac.ActionSecretStoresManage,
			Scope:  driver.Scope{Level: driver.ScopeCluster},
		}); err != nil {
			return err
		}
		labels, err = mergeUserLabels(nil, req.Labels)
		if err != nil {
			return err
		}
	}
	name := strings.TrimSpace(strings.ToLower(req.Name))
	if name == "" {
		return apierr.BadRequest("name is required")
	}

	created, err := st.Environments().Create(r.Context(), spec.Environment{
		Name:    name,
		Project: project,
		Labels:  labels,
		Spec: spec.EnvironmentSpec{
			DisplayName: strings.TrimSpace(req.DisplayName),
			Variables:   req.Variables,
		},
	})
	if err != nil {
		return apierr.FromDriver(err)
	}
	httpx.WriteJSON(w, http.StatusCreated, toEnvironmentResponse(created))
	return nil
}

func (h *Handler) getEnvironment(w http.ResponseWriter, r *http.Request) error {
	env, err := h.requireEnvironment(r.Context(), r.PathValue("project"), r.PathValue("env"))
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, toEnvironmentResponse(env))
	return nil
}

type patchEnvironmentRequest struct {
	DisplayName *string            `json:"displayName,omitempty"`
	Labels      *map[string]string `json:"labels,omitempty"`
	Variables   *[]spec.EnvVar     `json:"variables,omitempty"`
}

func applyEnvironmentPatch(env spec.Environment, req patchEnvironmentRequest) spec.Environment {
	if req.DisplayName != nil {
		env.Spec.DisplayName = strings.TrimSpace(*req.DisplayName)
	}
	if req.Variables != nil {
		env.Spec.Variables = *req.Variables
	}
	return env
}

func (h *Handler) patchEnvironment(w http.ResponseWriter, r *http.Request) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	var req patchEnvironmentRequest
	if err := httpx.DecodeJSON(r, &req); err != nil {
		return err
	}
	if req.Labels != nil {
		// Editing environment labels can grant access to label-selected SecretStores,
		// so only cluster admins may mutate labels.
		if err := h.require(r.Context(), driver.Permission{
			Action: rbac.ActionSecretStoresManage,
			Scope:  driver.Scope{Level: driver.ScopeCluster},
		}); err != nil {
			return err
		}
	}
	env, err := h.requireEnvironment(r.Context(), r.PathValue("project"), r.PathValue("env"))
	if err != nil {
		return err
	}
	env = applyEnvironmentPatch(env, req)
	if req.Labels != nil {
		merged, err := mergeUserLabels(env.Labels, *req.Labels)
		if err != nil {
			return err
		}
		env.Labels = merged
	}
	updated, err := st.Environments().Update(r.Context(), env)
	if err != nil {
		return apierr.FromDriver(err)
	}
	httpx.WriteJSON(w, http.StatusOK, toEnvironmentResponse(updated))
	return nil
}

func (h *Handler) deleteEnvironment(w http.ResponseWriter, r *http.Request) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	env, err := h.requireEnvironment(r.Context(), r.PathValue("project"), r.PathValue("env"))
	if err != nil {
		return err
	}
	if err := st.Environments().Delete(r.Context(), env.Project, env.Name); err != nil {
		return apierr.FromDriver(err)
	}
	httpx.NoContent(w)
	return nil
}
