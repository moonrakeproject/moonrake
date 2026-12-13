package api

import (
	"errors"
	"net/http"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/moonrakeproject/moonrake/apps/server/internal/platform/apierr"
	"github.com/moonrakeproject/moonrake/apps/server/internal/platform/httpx"
	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
)

type RegistryResponse struct {
	Name     string `json:"name"`
	Server   string `json:"server"`
	Username string `json:"username"`
	// Projects that may use a shared registry; empty means all.
	Projects  []string  `json:"projects,omitempty"`
	CreatedAt time.Time `json:"createdAt"`
}

// AvailableRegistry is a registry a project's Components can pull with.
type AvailableRegistry struct {
	Name   string             `json:"name"`
	Scope  spec.RegistryScope `json:"scope"`
	Server string             `json:"server"`
}

type upsertRegistryRequest struct {
	Name     string   `json:"name"`
	Server   string   `json:"server"`
	Username string   `json:"username"`
	Password string   `json:"password"`
	Projects []string `json:"projects,omitempty"`
}

func (h *Handler) listSharedRegistries(w http.ResponseWriter, r *http.Request) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	regs, err := st.Registries().ListCluster(r.Context())
	if err != nil {
		return apierr.FromDriver(err)
	}
	writeRegistryList(w, regs)
	return nil
}

func (h *Handler) upsertSharedRegistry(w http.ResponseWriter, r *http.Request) error {
	return h.upsertRegistry(w, r, "", true)
}

func (h *Handler) deleteSharedRegistry(w http.ResponseWriter, r *http.Request) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	if err := st.Registries().DeleteCluster(r.Context(), r.PathValue("name")); err != nil {
		return apierr.FromDriver(err)
	}
	httpx.NoContent(w)
	return nil
}

func (h *Handler) listProjectRegistries(w http.ResponseWriter, r *http.Request) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	regs, err := st.Registries().ListProject(r.Context(), r.PathValue("project"))
	if err != nil {
		return apierr.FromDriver(err)
	}
	writeRegistryList(w, regs)
	return nil
}

func (h *Handler) upsertProjectRegistry(w http.ResponseWriter, r *http.Request) error {
	project := r.PathValue("project")
	if _, err := h.requireProject(r.Context(), project); err != nil {
		return err
	}
	return h.upsertRegistry(w, r, project, false)
}

func (h *Handler) deleteProjectRegistry(w http.ResponseWriter, r *http.Request) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	if err := st.Registries().DeleteProject(r.Context(), r.PathValue("project"), r.PathValue("name")); err != nil {
		return apierr.FromDriver(err)
	}
	httpx.NoContent(w)
	return nil
}

func writeRegistryList(w http.ResponseWriter, regs []spec.Registry) {
	out := make([]RegistryResponse, 0, len(regs))
	for i := range regs {
		out = append(out, toRegistryResponse(regs[i]))
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	httpx.WriteJSON(w, http.StatusOK, out)
}

// availableRegistries lists the registries a project's Components may use,
// without credentials: the project's own (when the user may list project
// registries) and the shared ones it is allowed.
func (h *Handler) availableRegistries(w http.ResponseWriter, r *http.Request) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	if h.az == nil {
		return apierr.Internal(errors.New("authorizer is not configured"))
	}
	project := r.PathValue("project")
	out := []AvailableRegistry{}

	canListOwn, err := h.az.Can(r.Context(), listProjectSecrets.permission(r))
	if err != nil {
		return wrapAuthz(err)
	}
	if canListOwn {
		own, err := st.Registries().ListProject(r.Context(), project)
		if err != nil {
			return apierr.FromDriver(err)
		}
		sort.Slice(own, func(i, j int) bool { return own[i].Name < own[j].Name })
		for i := range own {
			out = append(out, AvailableRegistry{Name: own[i].Name, Scope: spec.RegistryScopeProject, Server: own[i].Server})
		}
	}

	// Shared registry names/servers are read via platform discovery context
	// so project viewers and editors can see allowed shared registries without
	// needing cluster-wide secret access.
	shared, err := st.Registries().ListCluster(spec.WithoutIdentity(r.Context()))
	if err != nil {
		return apierr.FromDriver(err)
	}
	sort.Slice(shared, func(i, j int) bool { return shared[i].Name < shared[j].Name })
	for i := range shared {
		if !registryAllowsProject(shared[i], project) {
			continue
		}
		out = append(out, AvailableRegistry{Name: shared[i].Name, Scope: spec.RegistryScopeCluster, Server: shared[i].Server})
	}
	httpx.WriteJSON(w, http.StatusOK, out)
	return nil
}

func (h *Handler) upsertRegistry(w http.ResponseWriter, r *http.Request, project string, shared bool) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	var req upsertRegistryRequest
	if err := httpx.DecodeJSON(r, &req); err != nil {
		return err
	}
	name := strings.TrimSpace(strings.ToLower(req.Name))
	server := strings.TrimSpace(req.Server)
	username := strings.TrimSpace(req.Username)
	if name == "" || server == "" || username == "" || req.Password == "" {
		return apierr.BadRequest("name, server, username, and password are required")
	}
	if !shared && len(req.Projects) > 0 {
		return apierr.BadRequest("projects applies to shared registries only")
	}

	reg := spec.Registry{
		Name:            name,
		Server:          server,
		Username:        username,
		Password:        req.Password,
		AllowedProjects: slices.Clone(req.Projects),
	}

	existed := false
	var saved spec.Registry
	if shared {
		reg.Scope = spec.RegistryScopeCluster
		if _, err := st.Registries().GetCluster(r.Context(), name); err == nil {
			existed = true
		} else if !errors.Is(err, driver.ErrNotFound) {
			return apierr.FromDriver(err)
		}
		saved, err = st.Registries().UpsertCluster(r.Context(), reg)
	} else {
		reg.Scope = spec.RegistryScopeProject
		reg.Project = project
		if _, err := st.Registries().GetProject(r.Context(), project, name); err == nil {
			existed = true
		} else if !errors.Is(err, driver.ErrNotFound) {
			return apierr.FromDriver(err)
		}
		saved, err = st.Registries().UpsertProject(r.Context(), project, reg)
	}
	if err != nil {
		return apierr.FromDriver(err)
	}

	status := http.StatusCreated
	if existed {
		status = http.StatusOK
	}
	httpx.WriteJSON(w, status, toRegistryResponse(saved))
	return nil
}

func toRegistryResponse(r spec.Registry) RegistryResponse {
	return RegistryResponse{
		Name:      r.Name,
		Server:    r.Server,
		Username:  r.Username,
		Projects:  slices.Clone(r.AllowedProjects),
		CreatedAt: r.CreatedAt,
	}
}

func registryAllowsProject(r spec.Registry, project string) bool {
	if len(r.AllowedProjects) == 0 {
		return true
	}
	return slices.Contains(r.AllowedProjects, project)
}
