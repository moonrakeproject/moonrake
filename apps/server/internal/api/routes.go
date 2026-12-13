package api

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/moonrakeproject/moonrake/apps/server/internal/platform/apierr"
	"github.com/moonrakeproject/moonrake/apps/server/internal/platform/httpx"
	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/packages/core/rbac"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
)

// rule describes a semantic Moonrake permission a request needs.
type rule struct {
	action string
	// actionFunc computes a request-dependent action (e.g. plugin.<plugin>.<action>)
	// when action is not static.
	actionFunc func(*http.Request) string
	scope      driver.ScopeLevel
	// nameParam is the path parameter naming the target object, if any.
	nameParam string
}

// permission resolves the rule for a request.
func (rl rule) permission(r *http.Request) driver.Permission {
	act := rl.action
	if rl.actionFunc != nil {
		act = rl.actionFunc(r)
	}
	project, env := r.PathValue("project"), r.PathValue("env")
	if env == "" {
		env = r.URL.Query().Get("environment")
	}
	sc := driver.Scope{Level: rl.scope}
	switch rl.scope {
	case driver.ScopeProject:
		sc.Project = project
	case driver.ScopeEnvironment:
		sc.Project = project
		sc.Environment = env
	}
	var res string
	if rl.nameParam != "" {
		res = r.PathValue(rl.nameParam)
	}
	return driver.Permission{
		Action:   act,
		Scope:    sc,
		Resource: res,
	}
}

// The semantic permissions Moonrake checks across routes and capability queries.
var (
	createProjects = rule{action: rbac.ActionProjectsCreate, scope: driver.ScopeCluster}
	updateProject  = rule{action: rbac.ActionProjectsUpdate, scope: driver.ScopeProject, nameParam: "project"}
	deleteProject  = rule{action: rbac.ActionProjectsDelete, scope: driver.ScopeProject, nameParam: "project"}

	createEnvironments = rule{action: rbac.ActionEnvironmentsCreate, scope: driver.ScopeProject}
	updateEnvironment  = rule{action: rbac.ActionEnvironmentsUpdate, scope: driver.ScopeEnvironment, nameParam: "env"}
	deleteEnvironments = rule{action: rbac.ActionEnvironmentsDelete, scope: driver.ScopeProject, nameParam: "env"}

	listComponents   = rule{action: rbac.ActionComponentsRead, scope: driver.ScopeProject}
	createComponents = rule{action: rbac.ActionComponentsCreate, scope: driver.ScopeProject}
	patchComponents  = rule{action: rbac.ActionComponentsUpdate, scope: driver.ScopeProject, nameParam: "component"}
	deleteComponents = rule{action: rbac.ActionComponentsDelete, scope: driver.ScopeProject, nameParam: "component"}

	listInstances   = rule{action: rbac.ActionInstancesRead, scope: driver.ScopeEnvironment}
	watchInstances  = rule{action: rbac.ActionInstancesWatch, scope: driver.ScopeEnvironment}
	getInstance     = rule{action: rbac.ActionInstancesRead, scope: driver.ScopeEnvironment, nameParam: "instance"}
	patchInstances  = rule{action: rbac.ActionInstancesWrite, scope: driver.ScopeEnvironment, nameParam: "instance"}
	deployInstances = rule{action: rbac.ActionInstancesDeploy, scope: driver.ScopeEnvironment, nameParam: "instance"}
	scaleInstances  = rule{action: rbac.ActionInstancesScale, scope: driver.ScopeEnvironment, nameParam: "instance"}

	listEnvSecrets   = rule{action: rbac.ActionSecretsRead, scope: driver.ScopeEnvironment}
	createEnvSecrets = rule{action: rbac.ActionSecretsCreate, scope: driver.ScopeEnvironment}
	updateEnvSecrets = rule{action: rbac.ActionSecretsUpdate, scope: driver.ScopeEnvironment}
	deleteEnvSecrets = rule{action: rbac.ActionSecretsDelete, scope: driver.ScopeEnvironment}

	listClusterSecrets = rule{action: rbac.ActionSecretsRead, scope: driver.ScopeCluster}

	listProjSecrets   = rule{action: rbac.ActionSecretsRead, scope: driver.ScopeProject}
	createProjSecrets = rule{action: rbac.ActionSecretsCreate, scope: driver.ScopeProject}
	updateProjSecrets = rule{action: rbac.ActionSecretsUpdate, scope: driver.ScopeProject}
	deleteProjSecrets = rule{action: rbac.ActionSecretsDelete, scope: driver.ScopeProject}

	readChangeset  = rule{action: rbac.ActionChangesetsRead, scope: driver.ScopeEnvironment}
	watchChangeset = rule{action: rbac.ActionChangesetsWatch, scope: driver.ScopeEnvironment}
	writeChangeset = rule{action: rbac.ActionChangesetsWrite, scope: driver.ScopeEnvironment}

	listProjectSecrets   = rule{action: rbac.ActionRegistriesRead, scope: driver.ScopeProject}
	createProjectSecrets = rule{action: rbac.ActionRegistriesCreate, scope: driver.ScopeProject}
	updateProjectSecrets = rule{action: rbac.ActionRegistriesUpdate, scope: driver.ScopeProject}
	deleteProjectSecrets = rule{action: rbac.ActionRegistriesDelete, scope: driver.ScopeProject, nameParam: "name"}

	listSharedSecrets   = rule{action: rbac.ActionRegistriesRead, scope: driver.ScopeCluster}
	createSharedSecrets = rule{action: rbac.ActionRegistriesCreate, scope: driver.ScopeCluster}
	updateSharedSecrets = rule{action: rbac.ActionRegistriesUpdate, scope: driver.ScopeCluster}
	deleteSharedSecrets = rule{action: rbac.ActionRegistriesDelete, scope: driver.ScopeCluster, nameParam: "name"}

	readLogs    = rule{action: rbac.ActionLogsRead, scope: driver.ScopeEnvironment}
	listEvents  = rule{action: rbac.ActionEventsRead, scope: driver.ScopeEnvironment}
	watchEvents = rule{action: rbac.ActionEventsWatch, scope: driver.ScopeEnvironment}

	readAdminSettings   = rule{action: rbac.ActionSettingsRead, scope: driver.ScopeCluster}
	manageAdminSettings = rule{action: rbac.ActionSettingsManage, scope: driver.ScopeCluster}

	listClusterRoleBindings   = rule{action: rbac.ActionAccessRead, scope: driver.ScopeCluster}
	createClusterRoleBindings = rule{action: rbac.ActionAccessCreate, scope: driver.ScopeCluster}
	deleteClusterRoleBindings = rule{action: rbac.ActionAccessDelete, scope: driver.ScopeCluster, nameParam: "name"}

	listProjectRoleBindings   = rule{action: rbac.ActionAccessRead, scope: driver.ScopeProject}
	createProjectRoleBindings = rule{action: rbac.ActionAccessCreate, scope: driver.ScopeProject}
	deleteProjectRoleBindings = rule{action: rbac.ActionAccessDelete, scope: driver.ScopeProject, nameParam: "name"}

	createEnvRoleBindings = rule{action: rbac.ActionAccessCreate, scope: driver.ScopeEnvironment}
	deleteEnvRoleBindings = rule{action: rbac.ActionAccessDelete, scope: driver.ScopeEnvironment, nameParam: "name"}

	listPlugins   = rule{action: rbac.ActionPluginsRead, scope: driver.ScopeCluster}
	getPlugin     = rule{action: rbac.ActionPluginsRead, scope: driver.ScopeCluster, nameParam: "name"}
	createPlugins = rule{action: rbac.ActionPluginsCreate, scope: driver.ScopeCluster}
	patchPlugin   = rule{action: rbac.ActionPluginsUpdate, scope: driver.ScopeCluster, nameParam: "name"}
	deletePlugin  = rule{action: rbac.ActionPluginsDelete, scope: driver.ScopeCluster, nameParam: "name"}

	listSecretStores   = rule{action: rbac.ActionSecretStoresRead, scope: driver.ScopeCluster}
	getSecretStore     = rule{action: rbac.ActionSecretStoresRead, scope: driver.ScopeCluster, nameParam: "store"}
	createSecretStores = rule{action: rbac.ActionSecretStoresCreate, scope: driver.ScopeCluster}
	patchSecretStore   = rule{action: rbac.ActionSecretStoresUpdate, scope: driver.ScopeCluster, nameParam: "store"}
	deleteSecretStore  = rule{action: rbac.ActionSecretStoresDelete, scope: driver.ScopeCluster, nameParam: "store"}

	executePluginAction = rule{
		actionFunc: func(r *http.Request) string {
			return rbac.PluginAction(r.PathValue("plugin"), r.PathValue("action"))
		},
		scope:     driver.ScopeEnvironment,
		nameParam: "component",
	}
)

// route is one API endpoint and what it requires.
type route struct {
	pattern string
	handler func(http.ResponseWriter, *http.Request) error
	// rules must all be allowed.
	rules []rule
	// viewer requires read access to the project (list components in its
	// scope or list instances in one of its environments), or to the specific
	// environment when the route includes an {env} path parameter.
	viewer bool
	// allowProjectQueryViewer lets viewers of ?project=<name> access the route
	// when the query parameter is present instead of requiring cluster rules.
	allowProjectQueryViewer bool
	// allowPluginProjectViewer lets project-scoped viewers access plugin
	// schemas and UI bundles for plugins in scope of a project they can view.
	allowPluginProjectViewer bool
	// mutating routes are audit logged.
	mutating bool
	// pluginAction routes emit dedicated plugin_action audit entries on both
	// authorization denials and executions.
	pluginAction bool
}

// Routes returns every API endpoint. Each declares the permissions it needs,
// so authorization cannot be forgotten on a new endpoint.
func (h *Handler) Routes() []route {
	return []route{
		{pattern: "GET /api/projects", handler: h.listProjects},
		{pattern: "POST /api/projects", handler: h.createProject, rules: []rule{createProjects}, mutating: true},
		{pattern: "GET /api/projects/{project}", handler: h.getProject, viewer: true},
		{pattern: "PATCH /api/projects/{project}", handler: h.patchProject, rules: []rule{updateProject}, mutating: true},
		{pattern: "DELETE /api/projects/{project}", handler: h.deleteProject, rules: []rule{deleteProject}, mutating: true},
		{pattern: "GET /api/projects/{project}/capabilities", handler: h.projectCapabilities, viewer: true},

		{pattern: "GET /api/projects/{project}/environments", handler: h.listEnvironments, viewer: true},
		{pattern: "POST /api/projects/{project}/environments", handler: h.createEnvironment, rules: []rule{createEnvironments}, mutating: true},
		{pattern: "GET /api/projects/{project}/environments/{env}", handler: h.getEnvironment, viewer: true},
		{pattern: "PATCH /api/projects/{project}/environments/{env}", handler: h.patchEnvironment, rules: []rule{updateEnvironment}, mutating: true},
		{pattern: "DELETE /api/projects/{project}/environments/{env}", handler: h.deleteEnvironment, rules: []rule{deleteEnvironments}, mutating: true},

		{pattern: "GET /api/projects/{project}/components", handler: h.listComponents, viewer: true},
		{pattern: "POST /api/projects/{project}/components", handler: h.createComponent, rules: []rule{createComponents}, mutating: true},
		{pattern: "GET /api/projects/{project}/components/{component}", handler: h.getComponent, viewer: true},
		{pattern: "PATCH /api/projects/{project}/components/{component}", handler: h.patchComponent, rules: []rule{patchComponents}, mutating: true},
		{pattern: "DELETE /api/projects/{project}/components/{component}", handler: h.deleteComponent, rules: []rule{deleteComponents}, mutating: true},

		{pattern: "GET /api/projects/{project}/environments/{env}/instances", handler: h.listInstances, rules: []rule{listInstances}},
		{pattern: "GET /api/projects/{project}/environments/{env}/instances/{instance}", handler: h.getInstance, rules: []rule{getInstance}},
		// What patching needs depends on the fields changed; the handler checks.
		{pattern: "PATCH /api/projects/{project}/environments/{env}/instances/{instance}", handler: h.patchInstance, rules: []rule{getInstance}, mutating: true},
		{pattern: "POST /api/projects/{project}/environments/{env}/instances/{instance}/redeploy", handler: h.redeployInstance, rules: []rule{deployInstances}, mutating: true},
		// Promote also needs to read the source instance; the handler checks.
		{pattern: "POST /api/projects/{project}/environments/{env}/instances/{instance}/promote", handler: h.promoteInstance, rules: []rule{deployInstances}, mutating: true},

		{pattern: "GET /api/secrets/public-key", handler: h.getSecretPublicKey, rules: []rule{listClusterSecrets}, allowProjectQueryViewer: true},

		{pattern: "GET /api/secret-stores/providers", handler: h.listSecretStoreProviders, rules: []rule{listSecretStores}},
		{pattern: "POST /api/secret-stores/preview", handler: h.previewSecretStoreAccess, rules: []rule{listSecretStores}},
		{pattern: "GET /api/secret-stores", handler: h.listSecretStores, rules: []rule{listSecretStores}},
		{pattern: "POST /api/secret-stores", handler: h.createSecretStore, rules: []rule{createSecretStores}, mutating: true},
		{pattern: "GET /api/secret-stores/{store}", handler: h.getSecretStore, rules: []rule{getSecretStore}},
		{pattern: "PATCH /api/secret-stores/{store}", handler: h.patchSecretStore, rules: []rule{patchSecretStore}, mutating: true},
		{pattern: "DELETE /api/secret-stores/{store}", handler: h.deleteSecretStore, rules: []rule{deleteSecretStore}, mutating: true},
		{pattern: "GET /api/secret-stores/{store}/keys", handler: h.listSecretStoreKeys, rules: []rule{getSecretStore}},
		{pattern: "PUT /api/secret-stores/{store}/keys", handler: h.upsertSecretStoreKeys, rules: []rule{patchSecretStore}, mutating: true},
		{pattern: "DELETE /api/secret-stores/{store}/keys/{key}", handler: h.deleteSecretStoreKey, rules: []rule{patchSecretStore}, mutating: true},

		{pattern: "GET /api/projects/{project}/secrets", handler: h.listProjectSecrets, rules: []rule{listProjSecrets}},
		{pattern: "PUT /api/projects/{project}/secrets", handler: h.upsertProjectSecrets, rules: []rule{createProjSecrets, updateProjSecrets}, mutating: true},
		{pattern: "DELETE /api/projects/{project}/secrets/{key}", handler: h.deleteProjectSecretKey, rules: []rule{deleteProjSecrets}, mutating: true},

		{pattern: "GET /api/projects/{project}/environments/{env}/secrets", handler: h.listEnvSecrets, rules: []rule{listEnvSecrets}},
		{pattern: "GET /api/projects/{project}/environments/{env}/shared-secrets", handler: h.listSharedEnvSecrets, rules: []rule{listEnvSecrets}},
		{pattern: "PUT /api/projects/{project}/environments/{env}/secrets", handler: h.upsertEnvSecrets, rules: []rule{createEnvSecrets, updateEnvSecrets}, mutating: true},
		{pattern: "DELETE /api/projects/{project}/environments/{env}/secrets/{key}", handler: h.deleteEnvSecretKey, rules: []rule{deleteEnvSecrets}, mutating: true},

		{pattern: "GET /api/projects/{project}/environments/{env}/instances/{instance}/secrets", handler: h.listInstanceSecrets, rules: []rule{listEnvSecrets}},
		{pattern: "PUT /api/projects/{project}/environments/{env}/instances/{instance}/secrets", handler: h.upsertInstanceSecrets, rules: []rule{createEnvSecrets, updateEnvSecrets}, mutating: true},
		{pattern: "DELETE /api/projects/{project}/environments/{env}/instances/{instance}/secrets/{key}", handler: h.deleteInstanceSecretKey, rules: []rule{deleteEnvSecrets}, mutating: true},

		{pattern: "GET /api/projects/{project}/environments/{env}/changeset", handler: h.getEnvChangeset, rules: []rule{readChangeset}},
		// Staging a secret also requires secrets.write; the handler enforces it.
		{pattern: "PUT /api/projects/{project}/environments/{env}/changeset/changes/{kind}/{name}", handler: h.stageEnvChange, rules: []rule{writeChangeset}, mutating: true},
		{pattern: "DELETE /api/projects/{project}/environments/{env}/changeset/changes/{kind}/{name}", handler: h.discardEnvChange, rules: []rule{writeChangeset}, mutating: true},
		{pattern: "DELETE /api/projects/{project}/environments/{env}/changeset", handler: h.discardEnvChangeset, rules: []rule{writeChangeset}, mutating: true},
		// Deploying staged instance changes also requires matching instance permissions; the handler enforces them.
		{pattern: "POST /api/projects/{project}/environments/{env}/changeset/deploy", handler: h.deployEnvChangeset, rules: []rule{writeChangeset}, mutating: true},
		{pattern: "GET /api/sse/projects/{project}/environments/{env}/changeset", handler: h.streamEnvChangeset, rules: []rule{readChangeset, watchChangeset}},

		{pattern: "GET /api/projects/{project}/environments/{env}/components/{component}/logs", handler: h.tailComponentLogs, rules: []rule{readLogs}},
		{pattern: "GET /api/projects/{project}/environments/{env}/components/{component}/events", handler: h.listComponentEvents, rules: []rule{listEvents}},
		{pattern: "POST /api/projects/{project}/environments/{env}/components/{component}/actions/{plugin}/{action}", handler: h.invokePluginAction, rules: []rule{executePluginAction}, pluginAction: true},
		{pattern: "GET /api/sse/projects/{project}/environments/{env}/status", handler: h.streamEnvStatus, rules: []rule{listInstances, watchInstances}},
		{pattern: "GET /api/sse/projects/{project}/environments/{env}/components/{component}/events", handler: h.streamComponentEvents, rules: []rule{watchEvents}},

		{pattern: "GET /api/registries", handler: h.listSharedRegistries, rules: []rule{listSharedSecrets}},
		{pattern: "POST /api/registries", handler: h.upsertSharedRegistry, rules: []rule{createSharedSecrets, updateSharedSecrets}, mutating: true},
		{pattern: "DELETE /api/registries/{name}", handler: h.deleteSharedRegistry, rules: []rule{deleteSharedSecrets}, mutating: true},
		{pattern: "GET /api/projects/{project}/registries", handler: h.listProjectRegistries, rules: []rule{listProjectSecrets}},
		{pattern: "POST /api/projects/{project}/registries", handler: h.upsertProjectRegistry, rules: []rule{createProjectSecrets, updateProjectSecrets}, mutating: true},
		{pattern: "DELETE /api/projects/{project}/registries/{name}", handler: h.deleteProjectRegistry, rules: []rule{deleteProjectSecrets}, mutating: true},
		{pattern: "GET /api/projects/{project}/registries/available", handler: h.availableRegistries, viewer: true},

		{pattern: "GET /api/admin/settings", handler: h.getAdminSettings, rules: []rule{readAdminSettings}},
		{pattern: "POST /api/admin/settings/kube-auth/test", handler: h.testKubeAuth, rules: []rule{manageAdminSettings}},
		{pattern: "PUT /api/admin/settings/kube-auth", handler: h.updateKubeAuth, rules: []rule{manageAdminSettings}, mutating: true},

		{pattern: "GET /api/admin/access/cluster", handler: h.listClusterAccess, rules: []rule{listClusterRoleBindings}},
		{pattern: "POST /api/admin/access/cluster", handler: h.createClusterAccess, rules: []rule{createClusterRoleBindings}, mutating: true},
		{pattern: "DELETE /api/admin/access/cluster/{name}", handler: h.deleteClusterAccess, rules: []rule{deleteClusterRoleBindings}, mutating: true},

		{pattern: "GET /api/projects/{project}/access", handler: h.listProjectAccess, rules: []rule{listProjectRoleBindings}},
		{pattern: "POST /api/projects/{project}/access", handler: h.createProjectAccess, rules: []rule{createProjectRoleBindings}, mutating: true},
		{pattern: "DELETE /api/projects/{project}/access/{name}", handler: h.deleteProjectAccess, rules: []rule{deleteProjectRoleBindings}, mutating: true},

		{pattern: "POST /api/projects/{project}/environments/{env}/access", handler: h.createEnvAccess, rules: []rule{createEnvRoleBindings}, mutating: true},
		{pattern: "DELETE /api/projects/{project}/environments/{env}/access/{name}", handler: h.deleteEnvAccess, rules: []rule{deleteEnvRoleBindings}, mutating: true},

		{pattern: "GET /api/plugins", handler: h.listPlugins, rules: []rule{listPlugins}, allowProjectQueryViewer: true},
		{pattern: "POST /api/plugins/inspect", handler: h.inspectPlugin, rules: []rule{createPlugins}},
		{pattern: "POST /api/plugins", handler: h.createPlugin, rules: []rule{createPlugins}, mutating: true},
		{pattern: "GET /api/plugins/{name}", handler: h.getPlugin, rules: []rule{getPlugin}},
		{pattern: "PATCH /api/plugins/{name}", handler: h.patchPlugin, rules: []rule{patchPlugin}, mutating: true},
		{pattern: "DELETE /api/plugins/{name}", handler: h.deletePlugin, rules: []rule{deletePlugin}, mutating: true},
		{pattern: "GET /api/plugins/{name}/dependents", handler: h.getPluginDependents, rules: []rule{getPlugin}},
		{pattern: "GET /api/plugins/{name}/schemas/{componentType}", handler: h.getPluginSchema, rules: []rule{getPlugin}, allowPluginProjectViewer: true},
		{pattern: "GET /api/plugins/{name}/dev/ui/{path...}", handler: h.serveDevPluginUIAsset, rules: []rule{getPlugin}},
		{pattern: "GET /api/plugins/{name}/{digest}/ui/{path...}", handler: h.servePluginUIAsset, rules: []rule{getPlugin}, allowPluginProjectViewer: true},
		{pattern: "GET /api/dev/plugins/tunnel", handler: h.handleDevPluginTunnel, rules: []rule{createPlugins}},
	}
}

// Register mounts every route, each behind require (the session check),
// authorization and, for mutations, the audit log. Internal plugin platform
// callback routes are mounted separately without user session middleware and
// authenticate strictly via HMAC-SHA256 signed bearer tokens.
func (h *Handler) Register(mux *http.ServeMux, require func(http.Handler) http.Handler) {
	for _, rt := range h.Routes() {
		mux.Handle(rt.pattern, require(h.serve(rt)))
	}
	h.registerPlatformCallbackRoutes(mux)
}

func (h *Handler) serve(rt route) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		id, ok := spec.IdentityFromContext(r.Context())
		if !ok {
			httpx.WriteError(w, r, apierr.Unauthorized("log in to continue"))
			return
		}
		if err := h.authorize(r, rt, id); err != nil {
			if rt.pluginAction {
				h.auditPluginAction(r, id, apierr.FromDriver(err).Status, time.Since(start))
			} else {
				h.audit(r, rt, id, err)
			}
			httpx.WriteError(w, r, err)
			return
		}
		err := rt.handler(w, r)
		if err != nil {
			httpx.WriteError(w, r, err)
		}
		if rt.mutating {
			h.audit(r, rt, id, err)
		}
	})
}

func (h *Handler) authorize(r *http.Request, rt route, id spec.Identity) error {
	if rt.allowProjectQueryViewer {
		if project := strings.TrimSpace(r.URL.Query().Get("project")); project != "" {
			ok, err := h.canViewProject(r.Context(), project)
			if err != nil {
				return err
			}
			if ok {
				return nil
			}
			for _, rl := range rt.rules {
				if err := h.require(r.Context(), rl.permission(r)); err != nil {
					return apierr.NotFound(fmt.Sprintf("project %q not found", project))
				}
			}
			return nil
		}
	}
	if rt.allowPluginProjectViewer {
		if project := strings.TrimSpace(r.URL.Query().Get("project")); project != "" {
			ok, err := h.canViewProject(r.Context(), project)
			if err != nil {
				return err
			}
			if ok {
				allowed, err := h.pluginInProjectScope(r.Context(), id, r.PathValue("name"), project)
				if err != nil {
					return err
				}
				if allowed {
					return nil
				}
			} else {
				for _, rl := range rt.rules {
					if err := h.require(r.Context(), rl.permission(r)); err != nil {
						return apierr.NotFound(fmt.Sprintf("project %q not found", project))
					}
				}
				return nil
			}
		}
	}
	for _, rl := range rt.rules {
		if err := h.require(r.Context(), rl.permission(r)); err != nil {
			if rt.allowPluginProjectViewer && strings.TrimSpace(r.URL.Query().Get("project")) == "" {
				ok, viewErr := h.canViewPluginInAnyProject(r.Context(), id, r.PathValue("name"))
				if viewErr != nil {
					return viewErr
				}
				if ok {
					return nil
				}
			}
			if rt.pluginAction {
				ok, devErr := h.canExecuteDevOnlyPluginAction(r, id)
				if devErr != nil {
					return devErr
				}
				if ok {
					return nil
				}
			}
			return err
		}
	}
	if rt.viewer {
		project := r.PathValue("project")
		if env := r.PathValue("env"); env != "" {
			ok, err := h.canViewEnvironment(r.Context(), project, env)
			if err != nil {
				return err
			}
			if !ok {
				return apierr.NotFound(fmt.Sprintf("environment %q not found in project %q", env, project))
			}
		} else {
			ok, err := h.canViewProject(r.Context(), project)
			if err != nil {
				return err
			}
			if !ok {
				return apierr.NotFound(fmt.Sprintf("project %q not found", project))
			}
		}
	}
	return nil
}

// require returns a Forbidden error unless the identity in ctx may perform every perm.
func (h *Handler) require(ctx context.Context, perms ...driver.Permission) error {
	if h.az == nil {
		return apierr.Internal(errors.New("authorizer is not configured"))
	}
	for _, p := range perms {
		ok, err := h.az.Can(ctx, p)
		if err != nil {
			return wrapAuthz(err)
		}
		if !ok {
			return apierr.Forbidden("you need permission to " + formatPermission(p))
		}
	}
	return nil
}

func formatPermission(p driver.Permission) string {
	switch p.Scope.Level {
	case driver.ScopeProject:
		return fmt.Sprintf("%s in project %s", p.Action, p.Scope.Project)
	case driver.ScopeEnvironment:
		return fmt.Sprintf("%s in %s/%s", p.Action, p.Scope.Project, p.Scope.Environment)
	default:
		return p.Action
	}
}

func (h *Handler) audit(r *http.Request, rt route, id spec.Identity, err error) {
	status := http.StatusOK
	if err != nil {
		status = apierr.FromDriver(err).Status
	}
	project := r.PathValue("project")
	env := r.PathValue("env")
	name := firstNonEmpty(r.PathValue("component"), r.PathValue("instance"), r.PathValue("store"), r.PathValue("name"))
	slog.InfoContext(r.Context(), "audit",
		"actor", id.User,
		"method", id.Method,
		"route", rt.pattern,
		"project", project,
		"environment", env,
		"name", name,
		"status", status,
	)
	if h.auditSink != nil {
		h.auditSink.Record(r.Context(), driver.AuditEvent{
			Type:        "api",
			Actor:       id.User,
			Method:      id.Method,
			Route:       rt.pattern,
			Project:     project,
			Environment: env,
			Resource:    name,
			Status:      status,
			Timestamp:   time.Now().UTC(),
		})
	}
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if v != "" {
			return v
		}
	}
	return ""
}

func (h *Handler) pluginInProjectScope(ctx context.Context, id spec.Identity, pluginName, project string) (bool, error) {
	if h.devTunnels != nil && h.devTunnels.get(id.User, pluginName) != nil {
		return true, nil
	}
	if h.state == nil || pluginName == "" {
		return false, nil
	}
	plugin, err := h.state.Plugins().Get(ctx, pluginName)
	if err != nil {
		if errors.Is(err, driver.ErrNotFound) {
			// Let the handler return 404 plugin not found for project viewers.
			return true, nil
		}
		return false, apierr.FromDriver(err)
	}
	return pluginAllowsProject(plugin.Spec.Scope, project), nil
}

func (h *Handler) canViewPluginInAnyProject(ctx context.Context, id spec.Identity, pluginName string) (bool, error) {
	if h.devTunnels != nil && h.devTunnels.get(id.User, pluginName) != nil {
		return true, nil
	}
	if h.state == nil || pluginName == "" {
		return false, nil
	}
	plugin, err := h.state.Plugins().Get(ctx, pluginName)
	if err != nil {
		if errors.Is(err, driver.ErrNotFound) {
			return false, nil
		}
		return false, apierr.FromDriver(err)
	}
	if plugin.Spec.Scope.Type == spec.PluginScopeProjects {
		for _, proj := range plugin.Spec.Scope.Projects {
			ok, err := h.canViewProject(ctx, proj)
			if err != nil {
				return false, err
			}
			if ok {
				return true, nil
			}
		}
		return false, nil
	}
	projects, err := h.state.Projects().List(ctx)
	if err != nil {
		return false, apierr.FromDriver(err)
	}
	for i := range projects {
		ok, err := h.canViewProject(ctx, projects[i].Name)
		if err != nil {
			return false, err
		}
		if ok {
			return true, nil
		}
	}
	return false, nil
}

func devPluginActionRolePerm(role spec.PluginActionRole, project, env string) driver.Permission {
	envScope := driver.Scope{Level: driver.ScopeEnvironment, Project: project, Environment: env}
	switch role {
	case spec.PluginActionRoleAdmin:
		return driver.Permission{Action: rbac.ActionAccessCreate, Scope: envScope}
	case spec.PluginActionRoleEditor:
		return driver.Permission{Action: rbac.ActionInstancesWrite, Scope: envScope}
	case spec.PluginActionRoleDeployer:
		return driver.Permission{Action: rbac.ActionInstancesDeploy, Scope: envScope}
	default:
		return driver.Permission{Action: rbac.ActionInstancesRead, Scope: envScope}
	}
}

// canExecuteDevOnlyPluginAction allows the authenticated owner of an active
// dev-only plugin tunnel (no installed Plugin yet) to invoke actions when they
// have the corresponding environment access.
func (h *Handler) canExecuteDevOnlyPluginAction(r *http.Request, id spec.Identity) (bool, error) {
	if h.devTunnels == nil || h.state == nil || h.az == nil {
		return false, nil
	}
	pluginName := r.PathValue("plugin")
	actionName := r.PathValue("action")
	devSess := h.devTunnels.get(id.User, pluginName)
	if devSess == nil {
		return false, nil
	}
	if _, err := h.state.Plugins().Get(r.Context(), pluginName); err == nil {
		return false, nil
	} else if !errors.Is(err, driver.ErrNotFound) {
		return false, apierr.FromDriver(err)
	}
	actionDef, ok := findPluginAction(devSess.summaries.Actions, actionName)
	if !ok {
		return false, nil
	}
	allowed, err := h.az.Can(r.Context(), devPluginActionRolePerm(actionDef.Role, r.PathValue("project"), r.PathValue("env")))
	if err != nil {
		return false, wrapAuthz(err)
	}
	return allowed, nil
}
