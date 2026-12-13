package api

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"sync"

	"github.com/moonrakeproject/moonrake/apps/server/internal/platform/apierr"
	"github.com/moonrakeproject/moonrake/apps/server/internal/platform/httpx"
	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/packages/core/rbac"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
)

// CapabilitiesResponse is returned by GET /api/projects/{project}/capabilities.
// Core capabilities serialize as top-level boolean keys, and plugin action
// booleans appear under "actions" when ?environment=<env> is supplied and at
// least one in-scope plugin declares actions.
type CapabilitiesResponse struct {
	Capabilities map[string]bool `json:"-"`
	Actions      map[string]bool `json:"actions,omitempty"`
}

// MarshalJSON flattens Capabilities at the top level while preserving
// "actions" as a nested map when non-empty.
func (c CapabilitiesResponse) MarshalJSON() ([]byte, error) {
	out := make(map[string]any, len(c.Capabilities)+1)
	for k, v := range c.Capabilities {
		out[k] = v
	}
	if len(c.Actions) > 0 {
		out["actions"] = c.Actions
	}
	return json.Marshal(out)
}

// UnmarshalJSON decodes top-level capability booleans and the optional
// "actions" map.
func (c *CapabilitiesResponse) UnmarshalJSON(data []byte) error {
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	c.Capabilities = make(map[string]bool, len(raw))
	c.Actions = nil
	for k, v := range raw {
		if k == "actions" {
			var actions map[string]bool
			if err := json.Unmarshal(v, &actions); err != nil {
				return err
			}
			c.Actions = actions
			continue
		}
		var allowed bool
		if err := json.Unmarshal(v, &allowed); err != nil {
			return err
		}
		c.Capabilities[k] = allowed
	}
	return nil
}

// The UI hides or disables actions the identity cannot do. These tables map
// the actions it asks about to the same rules the routes enforce, so the two
// cannot drift apart. The routes stay the authority.
var (
	globalCapabilities = map[string]rule{
		"projects.create":       createProjects,
		"registries.manage":     createSharedSecrets,
		"secretStores.list":     listSecretStores,
		"secretStores.manage":   createSecretStores,
		"plugins.list":          listPlugins,
		"plugins.manage":        createPlugins,
		"admin.settings.read":   readAdminSettings,
		"admin.settings.manage": manageAdminSettings,
		"admin.access.read":     listClusterRoleBindings,
		"admin.access.manage":   createClusterRoleBindings,
	}
	projectCapabilities = map[string]rule{
		"project.update":         updateProject,
		"project.delete":         deleteProject,
		"project.secrets.list":   listProjSecrets,
		"project.secrets.manage": createProjSecrets,
		"environments.create":    createEnvironments,
		"environments.delete": deleteEnvironments,
		"components.create":   createComponents,
		"components.update":   patchComponents,
		"components.delete":   deleteComponents,
		"registries.manage":   createProjectSecrets,
		"access.read":         listProjectRoleBindings,
		"access.manage":       createProjectRoleBindings,
	}
	environmentCapabilities = map[string]rule{
		"environment.update": updateEnvironment,
		"instances.deploy":   deployInstances,
		"instances.scale":    scaleInstances,
		"instances.update":   patchInstances,
		"secrets.list":       listEnvSecrets,
		"secrets.manage":     createEnvSecrets,
		"changesets.read":    readChangeset,
		"changesets.write":   writeChangeset,
		"logs.read":          readLogs,
	}
)

// GlobalCapabilities reports what id may do outside any project.
func (h *Handler) GlobalCapabilities(ctx context.Context, id spec.Identity) (map[string]bool, error) {
	ctx = spec.WithIdentity(ctx, id)
	r, _ := http.NewRequestWithContext(ctx, http.MethodGet, "/", nil)
	return h.evaluate(r, globalCapabilities)
}

// projectCapabilities reports what the identity may do in a project and, with
// ?environment=<name>, in one of its environments (including in-scope plugin
// actions).
func (h *Handler) projectCapabilities(w http.ResponseWriter, r *http.Request) error {
	id := identity(r.Context())
	caps, err := h.evaluate(r, projectCapabilities)
	if err != nil {
		return err
	}
	resp := CapabilitiesResponse{Capabilities: caps}
	if env := r.URL.Query().Get("environment"); env != "" {
		envCaps, err := h.evaluate(r, environmentCapabilities)
		if err != nil {
			return err
		}
		for k, v := range envCaps {
			resp.Capabilities[k] = v
		}
		actions, err := h.evaluatePluginActions(r.Context(), id, r.PathValue("project"), env)
		if err != nil {
			return err
		}
		if len(actions) > 0 {
			resp.Actions = actions
		}
	}
	httpx.WriteJSON(w, http.StatusOK, resp)
	return nil
}

// evaluatePluginActions lists in-scope installed Plugins for project and checks
// execute permission on each declared action in <project>/<env>.
func (h *Handler) evaluatePluginActions(ctx context.Context, id spec.Identity, project, env string) (map[string]bool, error) {
	if h.state == nil {
		return nil, nil
	}
	if h.az == nil {
		return nil, apierr.Internal(errors.New("authorizer is not configured"))
	}
	plugins, err := h.state.Plugins().List(ctx)
	if err != nil {
		return nil, apierr.FromDriver(err)
	}

	type actionCheck struct {
		key      string
		perm     driver.Permission
		fallback *driver.Permission
	}
	envScope := driver.Scope{Level: driver.ScopeEnvironment, Project: project, Environment: env}
	var checks []actionCheck
	installedPlugins := make(map[string]struct{}, len(plugins))
	for i := range plugins {
		installedPlugins[plugins[i].Name] = struct{}{}
	}
	devPlugins := make(map[string]struct{})
	for _, devSess := range h.devTunnels.listForUser(id.User) {
		devPlugins[devSess.pluginName] = struct{}{}
		_, installed := installedPlugins[devSess.pluginName]
		for _, a := range devSess.summaries.Actions {
			if a.ID == "" {
				continue
			}
			var fallback *driver.Permission
			if !installed {
				fb := devPluginActionRolePerm(a.Role, project, env)
				fallback = &fb
			}
			checks = append(checks, actionCheck{
				key: devSess.pluginName + "." + a.ID,
				perm: driver.Permission{
					Action: rbac.PluginAction(devSess.pluginName, a.ID),
					Scope:  envScope,
				},
				fallback: fallback,
			})
		}
	}
	for i := range plugins {
		p := &plugins[i]
		if _, overridden := devPlugins[p.Name]; overridden {
			continue
		}
		if !pluginAllowsProject(p.Spec.Scope, project) {
			continue
		}
		if p.Spec.Enabled != nil && !*p.Spec.Enabled {
			continue
		}
		if p.Status.Phase == spec.PluginPhaseRemoving || p.Status.Phase == spec.PluginPhaseIncompatible {
			continue
		}
		for _, a := range p.Status.Actions {
			if a.ID == "" {
				continue
			}
			checks = append(checks, actionCheck{
				key: p.Name + "." + a.ID,
				perm: driver.Permission{
					Action: rbac.PluginAction(p.Name, a.ID),
					Scope:  envScope,
				},
			})
		}
	}
	if len(checks) == 0 {
		return nil, nil
	}

	var (
		mu       sync.Mutex
		wg       sync.WaitGroup
		firstErr error
	)
	sem := make(chan struct{}, 16)
	out := make(map[string]bool, len(checks))
	for _, ac := range checks {
		sem <- struct{}{}
		wg.Go(func() {
			defer func() { <-sem }()
			ok, err := h.az.Can(ctx, ac.perm)
			if err == nil && !ok && ac.fallback != nil {
				ok, err = h.az.Can(ctx, *ac.fallback)
			}
			mu.Lock()
			defer mu.Unlock()
			if err != nil && firstErr == nil {
				firstErr = err
			}
			out[ac.key] = ok
		})
	}
	wg.Wait()
	if firstErr != nil {
		return nil, wrapAuthz(firstErr)
	}
	return out, nil
}

// evaluate answers every rule at once via the configured Authorizer.
func (h *Handler) evaluate(r *http.Request, rules map[string]rule) (map[string]bool, error) {
	if h.az == nil {
		return nil, apierr.Internal(errors.New("authorizer is not configured"))
	}
	keys := make([]string, 0, len(rules))
	perms := make([]driver.Permission, 0, len(rules))
	for name, rl := range rules {
		p := rl.permission(r)
		// Ask about the kind of object, not one path-parameterized object.
		p.Resource = ""
		keys = append(keys, name)
		perms = append(perms, p)
	}
	allowed, err := h.az.CanBatch(r.Context(), perms)
	if err != nil {
		return nil, wrapAuthz(err)
	}
	out := make(map[string]bool, len(keys))
	for i, name := range keys {
		out[name] = allowed[i]
	}
	return out, nil
}
