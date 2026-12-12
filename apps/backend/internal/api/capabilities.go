package api

import (
	"context"
	"encoding/json"
	"net/http"
	"sync"

	moonrakev1alpha1 "github.com/moonrakeproject/moonrake/apps/operator/api/v1alpha1"

	"github.com/moonrakeproject/moonrake/apps/backend/internal/authz"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/platform/apierr"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/platform/httpx"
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
		"plugins.list":          listPlugins,
		"plugins.manage":        createPlugins,
		"admin.settings.read":   readAdminSettings,
		"admin.settings.manage": manageAdminSettings,
		"admin.access.read":     listClusterRoleBindings,
		"admin.access.manage":   createClusterRoleBindings,
	}
	projectCapabilities = map[string]rule{
		"project.update":      updateProject,
		"project.delete":      deleteProject,
		"environments.create": createEnvironments,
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
		"logs.read":          readLogs,
	}
)

// GlobalCapabilities reports what id may do outside any project.
func (h *Handler) GlobalCapabilities(ctx context.Context, id authz.Identity) (map[string]bool, error) {
	r, _ := http.NewRequestWithContext(ctx, http.MethodGet, "/", nil)
	return h.evaluate(r, id, globalCapabilities)
}

// projectCapabilities reports what the identity may do in a project and, with
// ?environment=<name>, in one of its environments (including in-scope plugin
// actions).
func (h *Handler) projectCapabilities(w http.ResponseWriter, r *http.Request) error {
	id := identity(r.Context())
	caps, err := h.evaluate(r, id, projectCapabilities)
	if err != nil {
		return err
	}
	resp := CapabilitiesResponse{Capabilities: caps}
	if env := r.URL.Query().Get("environment"); env != "" {
		envCaps, err := h.evaluate(r, id, environmentCapabilities)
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
// execute permission on instances/plugin.<plugin>.<action> in
// <project>-<env> concurrently via SAR.
func (h *Handler) evaluatePluginActions(ctx context.Context, id authz.Identity, project, env string) (map[string]bool, error) {
	if h.discovery == nil {
		return nil, nil
	}
	var list moonrakev1alpha1.PluginList
	if err := h.discovery.List(ctx, &list); err != nil {
		return nil, apierr.FromKube(err)
	}

	type actionCheck struct {
		key      string
		check    authz.Check
		fallback *authz.Check
	}
	envNS := moonrakev1alpha1.EnvironmentNamespace(project, env)
	var checks []actionCheck
	installedPlugins := make(map[string]struct{}, len(list.Items))
	for i := range list.Items {
		installedPlugins[list.Items[i].Name] = struct{}{}
	}
	devPlugins := make(map[string]struct{})
	for _, devSess := range h.devTunnels.listForUser(id.User) {
		devPlugins[devSess.pluginName] = struct{}{}
		_, installed := installedPlugins[devSess.pluginName]
		for _, a := range devSess.summaries.Actions {
			if a.ID == "" {
				continue
			}
			var fallback *authz.Check
			if !installed {
				fb := devPluginActionRoleCheck(a.Role, envNS)
				fallback = &fb
			}
			checks = append(checks, actionCheck{
				key: devSess.pluginName + "." + a.ID,
				check: authz.Check{
					Verb:        "execute",
					Group:       groupMoonrake,
					Resource:    "instances",
					Subresource: pluginActionSubresource(devSess.pluginName, a.ID),
					Namespace:   envNS,
				},
				fallback: fallback,
			})
		}
	}
	for i := range list.Items {
		p := &list.Items[i]
		if _, overridden := devPlugins[p.Name]; overridden {
			continue
		}
		if !pluginAllowsProject(p.Spec.Scope, project) {
			continue
		}
		if p.Spec.Enabled != nil && !*p.Spec.Enabled {
			continue
		}
		if p.Status.Phase == moonrakev1alpha1.PluginPhaseRemoving || p.Status.Phase == moonrakev1alpha1.PluginPhaseIncompatible {
			continue
		}
		for _, a := range p.Status.Actions {
			if a.ID == "" {
				continue
			}
			checks = append(checks, actionCheck{
				key: p.Name + "." + a.ID,
				check: authz.Check{
					Verb:        "execute",
					Group:       groupMoonrake,
					Resource:    "instances",
					Subresource: pluginActionSubresource(p.Name, a.ID),
					Namespace:   envNS,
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
			ok, err := h.az.Allowed(ctx, id, ac.check)
			if err == nil && !ok && ac.fallback != nil {
				ok, err = h.az.Allowed(ctx, id, *ac.fallback)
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

// evaluate answers every rule at once; each is its own SubjectAccessReview.
func (h *Handler) evaluate(r *http.Request, id authz.Identity, rules map[string]rule) (map[string]bool, error) {
	var (
		mu       sync.Mutex
		wg       sync.WaitGroup
		firstErr error
	)
	out := make(map[string]bool, len(rules))
	for name, rl := range rules {
		c := rl.check(r, h.operatorNS)
		// Ask about the kind of object, not one path-parameterized object,
		// while preserving fixed singleton resourceNames (e.g. moonrake-settings).
		if rl.resourceName == "" {
			c.Name = ""
		}
		wg.Go(func() {
			ok, err := h.az.Allowed(r.Context(), id, c)
			mu.Lock()
			defer mu.Unlock()
			if err != nil && firstErr == nil {
				firstErr = err
			}
			out[name] = ok
		})
	}
	wg.Wait()
	if firstErr != nil {
		return nil, wrapAuthz(firstErr)
	}
	return out, nil
}
