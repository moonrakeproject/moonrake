package api

import (
	"errors"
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

type ProjectResponse struct {
	Name      string             `json:"name"`
	Labels    map[string]string  `json:"labels,omitempty"`
	CreatedAt time.Time          `json:"createdAt"`
	Spec      spec.ProjectSpec   `json:"spec"`
	Status    spec.ProjectStatus `json:"status"`
}

func toProjectResponse(p spec.Project) ProjectResponse {
	return ProjectResponse{
		Name:      p.Name,
		Labels:    userLabels(p.Labels),
		CreatedAt: p.CreatedAt,
		Spec:      p.Spec,
		Status:    p.Status,
	}
}

// listProjects returns the projects the identity may see.
func (h *Handler) listProjects(w http.ResponseWriter, r *http.Request) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	list, err := st.Projects().List(r.Context())
	if err != nil {
		return apierr.FromDriver(err)
	}
	visible, err := parallelFilter(list, func(p spec.Project) (bool, error) {
		return h.canViewProject(r.Context(), p.Name)
	})
	if err != nil {
		return err
	}
	out := make([]ProjectResponse, 0, len(visible))
	for i := range visible {
		out = append(out, toProjectResponse(visible[i]))
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	httpx.WriteJSON(w, http.StatusOK, out)
	return nil
}

type createProjectRequest struct {
	Name                     string            `json:"name"`
	DisplayName              string            `json:"displayName,omitempty"`
	Labels                   map[string]string `json:"labels,omitempty"`
	Variables                []spec.EnvVar     `json:"variables,omitempty"`
	CreateDefaultEnvironment *bool             `json:"createDefaultEnvironment,omitempty"`
}

func (h *Handler) createProject(w http.ResponseWriter, r *http.Request) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	var req createProjectRequest
	if err := httpx.DecodeJSON(r, &req); err != nil {
		return err
	}
	name := strings.TrimSpace(strings.ToLower(req.Name))
	if name == "" {
		return apierr.BadRequest("name is required")
	}
	var labels map[string]string
	if len(req.Labels) > 0 {
		labels, err = mergeUserLabels(nil, req.Labels)
		if err != nil {
			return err
		}
	}

	created, err := st.Projects().Create(r.Context(), spec.Project{
		Name:   name,
		Labels: labels,
		Spec: spec.ProjectSpec{
			DisplayName: strings.TrimSpace(req.DisplayName),
			Variables:   req.Variables,
		},
	})
	if err != nil {
		return apierr.FromDriver(err)
	}

	if req.CreateDefaultEnvironment == nil || *req.CreateDefaultEnvironment {
		_, envErr := st.Environments().Create(r.Context(), spec.Environment{
			Name:    "production",
			Project: name,
			Spec:    spec.EnvironmentSpec{DisplayName: "Production"},
		})
		if envErr != nil && !errors.Is(envErr, driver.ErrAlreadyExists) {
			return apierr.FromDriver(envErr)
		}
	}

	httpx.WriteJSON(w, http.StatusCreated, toProjectResponse(created))
	return nil
}

func (h *Handler) getProject(w http.ResponseWriter, r *http.Request) error {
	proj, err := h.requireProject(r.Context(), r.PathValue("project"))
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, toProjectResponse(proj))
	return nil
}

type patchProjectRequest struct {
	DisplayName *string            `json:"displayName,omitempty"`
	Labels      *map[string]string `json:"labels,omitempty"`
	Variables   *[]spec.EnvVar     `json:"variables,omitempty"`
}

func (h *Handler) patchProject(w http.ResponseWriter, r *http.Request) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	var req patchProjectRequest
	if err := httpx.DecodeJSON(r, &req); err != nil {
		return err
	}
	// Editing project labels can grant access to label-selected SecretStores,
	// so only cluster admins may mutate labels.
	if req.Labels != nil {
		if err := h.require(r.Context(), driver.Permission{
			Action: rbac.ActionSecretStoresManage,
			Scope:  driver.Scope{Level: driver.ScopeCluster},
		}); err != nil {
			return err
		}
	}
	proj, err := h.requireProject(r.Context(), r.PathValue("project"))
	if err != nil {
		return err
	}
	if req.DisplayName != nil {
		proj.Spec.DisplayName = strings.TrimSpace(*req.DisplayName)
	}
	if req.Labels != nil {
		merged, err := mergeUserLabels(proj.Labels, *req.Labels)
		if err != nil {
			return err
		}
		proj.Labels = merged
	}
	if req.Variables != nil {
		proj.Spec.Variables = *req.Variables
	}
	updated, err := st.Projects().Update(r.Context(), proj)
	if err != nil {
		return apierr.FromDriver(err)
	}
	httpx.WriteJSON(w, http.StatusOK, toProjectResponse(updated))
	return nil
}

func (h *Handler) deleteProject(w http.ResponseWriter, r *http.Request) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	proj, err := h.requireProject(r.Context(), r.PathValue("project"))
	if err != nil {
		return err
	}
	if err := st.Projects().Delete(r.Context(), proj.Name); err != nil {
		return apierr.FromDriver(err)
	}
	httpx.NoContent(w)
	return nil
}
