package api

import (
	"context"
	"net/http"
	"sync"

	"github.com/moonrakeproject/moonrake/apps/backend/internal/authz"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/platform/httpx"
)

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
		"services.create":     createServices,
		"services.update":     patchServices,
		"services.delete":     deleteServices,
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
// ?environment=<name>, in one of its environments.
func (h *Handler) projectCapabilities(w http.ResponseWriter, r *http.Request) error {
	caps, err := h.evaluate(r, identity(r.Context()), projectCapabilities)
	if err != nil {
		return err
	}
	if r.URL.Query().Get("environment") != "" {
		envCaps, err := h.evaluate(r, identity(r.Context()), environmentCapabilities)
		if err != nil {
			return err
		}
		for k, v := range envCaps {
			caps[k] = v
		}
	}
	httpx.WriteJSON(w, http.StatusOK, caps)
	return nil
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
