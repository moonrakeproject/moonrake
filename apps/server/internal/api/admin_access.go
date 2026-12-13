package api

import (
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"slices"
	"sort"
	"strings"

	"github.com/moonrakeproject/moonrake/apps/server/internal/platform/apierr"
	"github.com/moonrakeproject/moonrake/apps/server/internal/platform/httpx"
	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/packages/core/rbac"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
)

var (
	dns1035LabelRegexp    = regexp.MustCompile(`^[a-z]([-a-z0-9]*[a-z0-9])?$`)
	dns1123SubdomainRegex = regexp.MustCompile(`^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$`)
)

// AccessSubject identifies a User or Group in an access binding.
type AccessSubject = spec.Subject

// ActionGrant identifies a single plugin action granted by an access binding.
type ActionGrant = spec.ActionGrant

// AccessBinding is the REST representation of a Moonrake role or action-grant binding.
type AccessBinding struct {
	Name           string          `json:"name"`
	Scope          string          `json:"scope"`
	Environment    string          `json:"environment,omitempty"`
	RoleKind       string          `json:"roleKind"`
	RoleName       string          `json:"roleName"`
	Action         *ActionGrant    `json:"action,omitempty"`
	Subjects       []AccessSubject `json:"subjects"`
	Propagated     bool            `json:"propagated"`
	PropagatedFrom string          `json:"propagatedFrom,omitempty"`
}

// ClusterAccessResponse is returned by GET /api/admin/access/cluster.
type ClusterAccessResponse struct {
	Bindings []AccessBinding `json:"bindings"`
}

// ProjectAccessResponse is returned by GET /api/projects/{project}/access.
type ProjectAccessResponse struct {
	ProjectBindings     []AccessBinding            `json:"projectBindings"`
	EnvironmentBindings map[string][]AccessBinding `json:"environmentBindings"`
}

type createClusterAccessRequest struct {
	RoleName string          `json:"roleName"`
	Subjects []AccessSubject `json:"subjects"`
	Name     string          `json:"name,omitempty"`
}

type createNamespacedAccessRequest struct {
	RoleName string          `json:"roleName,omitempty"`
	Action   *ActionGrant    `json:"action,omitempty"`
	Subjects []AccessSubject `json:"subjects"`
	Name     string          `json:"name,omitempty"`
}

func (h *Handler) requireAuthorizer() (driver.Authorizer, error) {
	if h.az == nil {
		return nil, apierr.Internal(errors.New("authorizer is not configured"))
	}
	return h.az, nil
}

func toAccessBinding(b spec.RoleBinding) AccessBinding {
	subjects := slices.Clone(b.Subjects)
	if subjects == nil {
		subjects = []AccessSubject{}
	}
	var act *ActionGrant
	if b.Action != nil {
		copied := *b.Action
		act = &copied
	}
	return AccessBinding{
		Name:           b.Name,
		Scope:          b.Scope,
		Environment:    b.Environment,
		RoleKind:       b.RoleKind,
		RoleName:       b.RoleName,
		Action:         act,
		Subjects:       subjects,
		Propagated:     b.Propagated,
		PropagatedFrom: b.PropagatedFrom,
	}
}

func toAccessBindings(list []spec.RoleBinding) []AccessBinding {
	out := make([]AccessBinding, 0, len(list))
	for i := range list {
		out = append(out, toAccessBinding(list[i]))
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}

func (h *Handler) listClusterAccess(w http.ResponseWriter, r *http.Request) error {
	az, err := h.requireAuthorizer()
	if err != nil {
		return err
	}
	bindings, err := az.ListBindings(r.Context(), driver.Scope{Level: driver.ScopeCluster})
	if err != nil {
		return apierr.FromDriver(err)
	}
	httpx.WriteJSON(w, http.StatusOK, ClusterAccessResponse{Bindings: toAccessBindings(bindings)})
	return nil
}

func (h *Handler) createClusterAccess(w http.ResponseWriter, r *http.Request) error {
	az, err := h.requireAuthorizer()
	if err != nil {
		return err
	}
	var req createClusterAccessRequest
	if err := httpx.DecodeJSON(r, &req); err != nil {
		return err
	}
	roleName, ok := normalizeAccessRoleName(req.RoleName)
	if !ok {
		return apierr.BadRequest("roleName must be one of moonrake-viewer, moonrake-deployer, moonrake-editor, moonrake-admin")
	}
	subjects, err := validateAccessSubjects(req.Subjects)
	if err != nil {
		return err
	}
	name, err := validateOptionalBindingName(req.Name)
	if err != nil {
		return err
	}
	created, err := az.CreateBinding(r.Context(), driver.Scope{Level: driver.ScopeCluster}, spec.RoleBinding{
		Name:     name,
		RoleName: roleName,
		Subjects: subjects,
	})
	if err != nil {
		return apierr.FromDriver(err)
	}
	httpx.WriteJSON(w, http.StatusCreated, toAccessBinding(created))
	return nil
}

func (h *Handler) deleteClusterAccess(w http.ResponseWriter, r *http.Request) error {
	az, err := h.requireAuthorizer()
	if err != nil {
		return err
	}
	if err := az.DeleteBinding(r.Context(), driver.Scope{Level: driver.ScopeCluster}, r.PathValue("name")); err != nil {
		return apierr.FromDriver(err)
	}
	httpx.NoContent(w)
	return nil
}

func (h *Handler) listProjectAccess(w http.ResponseWriter, r *http.Request) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	az, err := h.requireAuthorizer()
	if err != nil {
		return err
	}
	project := r.PathValue("project")
	if _, err := h.requireProject(r.Context(), project); err != nil {
		return err
	}

	projBindings, err := az.ListBindings(r.Context(), driver.Scope{Level: driver.ScopeProject, Project: project})
	if err != nil {
		return apierr.FromDriver(err)
	}

	envs, err := st.Environments().List(r.Context(), project)
	if err != nil {
		return apierr.FromDriver(err)
	}
	sort.Slice(envs, func(i, j int) bool { return envs[i].Name < envs[j].Name })

	envBindings := make(map[string][]AccessBinding, len(envs))
	for i := range envs {
		envName := envs[i].Name
		bindings, err := az.ListBindings(r.Context(), driver.Scope{
			Level:       driver.ScopeEnvironment,
			Project:     project,
			Environment: envName,
		})
		if err != nil {
			if errors.Is(err, driver.ErrForbidden) {
				continue
			}
			return apierr.FromDriver(err)
		}
		envBindings[envName] = toAccessBindings(bindings)
	}

	httpx.WriteJSON(w, http.StatusOK, ProjectAccessResponse{
		ProjectBindings:     toAccessBindings(projBindings),
		EnvironmentBindings: envBindings,
	})
	return nil
}

func (h *Handler) createProjectAccess(w http.ResponseWriter, r *http.Request) error {
	project := r.PathValue("project")
	if _, err := h.requireProject(r.Context(), project); err != nil {
		return err
	}
	return h.createScopedAccess(w, r, driver.Scope{Level: driver.ScopeProject, Project: project})
}

func (h *Handler) deleteProjectAccess(w http.ResponseWriter, r *http.Request) error {
	az, err := h.requireAuthorizer()
	if err != nil {
		return err
	}
	project := r.PathValue("project")
	if _, err := h.requireProject(r.Context(), project); err != nil {
		return err
	}
	if err := az.DeleteBinding(r.Context(), driver.Scope{Level: driver.ScopeProject, Project: project}, r.PathValue("name")); err != nil {
		return apierr.FromDriver(err)
	}
	httpx.NoContent(w)
	return nil
}

func (h *Handler) createEnvAccess(w http.ResponseWriter, r *http.Request) error {
	project, env := r.PathValue("project"), r.PathValue("env")
	if _, err := h.requireEnvironment(r.Context(), project, env); err != nil {
		return err
	}
	return h.createScopedAccess(w, r, driver.Scope{Level: driver.ScopeEnvironment, Project: project, Environment: env})
}

func (h *Handler) deleteEnvAccess(w http.ResponseWriter, r *http.Request) error {
	az, err := h.requireAuthorizer()
	if err != nil {
		return err
	}
	project, env := r.PathValue("project"), r.PathValue("env")
	if _, err := h.requireEnvironment(r.Context(), project, env); err != nil {
		return err
	}
	if err := az.DeleteBinding(r.Context(), driver.Scope{Level: driver.ScopeEnvironment, Project: project, Environment: env}, r.PathValue("name")); err != nil {
		return apierr.FromDriver(err)
	}
	httpx.NoContent(w)
	return nil
}

func (h *Handler) createScopedAccess(w http.ResponseWriter, r *http.Request, scope driver.Scope) error {
	az, err := h.requireAuthorizer()
	if err != nil {
		return err
	}
	var req createNamespacedAccessRequest
	if err := httpx.DecodeJSON(r, &req); err != nil {
		return err
	}
	rawRole := strings.TrimSpace(req.RoleName)
	hasRole := rawRole != ""
	hasAction := req.Action != nil
	if hasRole == hasAction {
		return apierr.BadRequest("exactly one of roleName or action must be specified")
	}
	subjects, err := validateAccessSubjects(req.Subjects)
	if err != nil {
		return err
	}
	name, err := validateOptionalBindingName(req.Name)
	if err != nil {
		return err
	}

	binding := spec.RoleBinding{
		Name:     name,
		Subjects: subjects,
	}
	if hasRole {
		roleName, ok := normalizeAccessRoleName(rawRole)
		if !ok {
			return apierr.BadRequest("roleName must be one of moonrake-viewer, moonrake-deployer, moonrake-editor, moonrake-admin")
		}
		binding.RoleName = roleName
	} else {
		plugin := strings.TrimSpace(req.Action.Plugin)
		action := strings.TrimSpace(req.Action.Action)
		if !isDNS1035Label(plugin) {
			return apierr.BadRequest("invalid action plugin name")
		}
		if !isDNS1035Label(action) {
			return apierr.BadRequest("invalid action name")
		}
		binding.Action = &spec.ActionGrant{Plugin: plugin, Action: action}
	}

	created, err := az.CreateBinding(r.Context(), scope, binding)
	if err != nil {
		return apierr.FromDriver(err)
	}
	httpx.WriteJSON(w, http.StatusCreated, toAccessBinding(created))
	return nil
}

func normalizeAccessRoleName(raw string) (string, bool) {
	name := strings.TrimSpace(strings.ToLower(raw))
	if r, ok := rbac.ParseRole(strings.TrimPrefix(name, "moonrake-")); ok {
		if name == string(r) || name == "moonrake-"+string(r) {
			return "moonrake-" + string(r), true
		}
	}
	return "", false
}

func validateAccessSubjects(subjects []AccessSubject) ([]AccessSubject, error) {
	if len(subjects) == 0 {
		return nil, apierr.BadRequest("subjects must contain at least one entry")
	}
	out := make([]AccessSubject, 0, len(subjects))
	for _, s := range subjects {
		if s.Kind != "User" && s.Kind != "Group" {
			return nil, apierr.BadRequest(fmt.Sprintf("subject kind must be \"User\" or \"Group\", got %q", s.Kind))
		}
		name := strings.TrimSpace(s.Name)
		if name == "" {
			return nil, apierr.BadRequest("subject name must not be empty")
		}
		if strings.HasPrefix(strings.ToLower(name), "system:") {
			return nil, apierr.BadRequest(fmt.Sprintf("subject name %q cannot use reserved system: prefix", name))
		}
		out = append(out, AccessSubject{Kind: s.Kind, Name: name})
	}
	return out, nil
}

func validateOptionalBindingName(raw string) (string, error) {
	name := strings.TrimSpace(raw)
	if name == "" {
		return "", nil
	}
	if len(name) > 253 || !dns1123SubdomainRegex.MatchString(name) {
		return "", apierr.BadRequest("invalid binding name")
	}
	return name, nil
}

func isDNS1035Label(s string) bool {
	return len(s) > 0 && len(s) <= 63 && dns1035LabelRegexp.MatchString(s)
}
