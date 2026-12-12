package api

import (
	"context"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/moonrakeproject/moonrake/apps/backend/internal/authz"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/kube"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/platform/apierr"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/platform/httpx"
	k8serrors "k8s.io/apimachinery/pkg/api/errors"
	"sigs.k8s.io/controller-runtime/pkg/client"

	moonrakev1alpha1 "github.com/moonrakeproject/moonrake/apps/operator/api/v1alpha1"
)

const (
	groupMoonrake = "moonrake.io"
	groupCore     = ""
	groupRBAC     = "rbac.authorization.k8s.io"
)

// scope says which namespace a rule is checked in.
type scope int

const (
	// scopeCluster checks cluster-wide.
	scopeCluster scope = iota
	// scopeOperator checks in the operator's namespace.
	scopeOperator
	// scopeProject checks in the project's namespace.
	scopeProject
	// scopeEnv checks in the environment's namespace.
	scopeEnv
)

// rule is a Kubernetes RBAC permission a request needs.
type rule struct {
	verb        string
	group       string
	resource    string
	subresource string
	// subresourceFunc computes a request-dependent virtual subresource (e.g.
	// plugin.<plugin>.<action>) when subresource is not static.
	subresourceFunc func(*http.Request) string
	scope           scope
	// nameParam is the path parameter naming the object, if any.
	nameParam string
	// resourceName is a fixed singleton object name (e.g. "moonrake-settings").
	resourceName string
}

// check resolves the rule for a request.
func (rl rule) check(r *http.Request, operatorNS string) authz.Check {
	sub := rl.subresource
	if rl.subresourceFunc != nil {
		sub = rl.subresourceFunc(r)
	}
	c := authz.Check{Verb: rl.verb, Group: rl.group, Resource: rl.resource, Subresource: sub}
	project, env := r.PathValue("project"), r.PathValue("env")
	if env == "" {
		env = r.URL.Query().Get("environment")
	}
	switch rl.scope {
	case scopeOperator:
		c.Namespace = operatorNS
	case scopeProject:
		c.Namespace = project
	case scopeEnv:
		c.Namespace = moonrakev1alpha1.EnvironmentNamespace(project, env)
	}
	if rl.resourceName != "" {
		c.Name = rl.resourceName
	} else if rl.nameParam != "" {
		c.Name = r.PathValue(rl.nameParam)
	}
	return c
}

// The permissions Moonrake checks. The chart's moonrake-viewer, moonrake-deployer,
// moonrake-editor and moonrake-admin ClusterRoles grant them.
var (
	createProjects = rule{verb: "create", group: groupMoonrake, resource: "projects", scope: scopeCluster}
	updateProject  = rule{verb: "update", group: groupMoonrake, resource: "projects", scope: scopeProject, nameParam: "project"}
	deleteProject  = rule{verb: "delete", group: groupMoonrake, resource: "projects", scope: scopeProject, nameParam: "project"}

	createEnvironments = rule{verb: "create", group: groupMoonrake, resource: "environments", scope: scopeProject}
	updateEnvironment  = rule{verb: "update", group: groupMoonrake, resource: "environments", scope: scopeEnv, nameParam: "env"}
	deleteEnvironments = rule{verb: "delete", group: groupMoonrake, resource: "environments", scope: scopeProject, nameParam: "env"}

	listComponents   = rule{verb: "list", group: groupMoonrake, resource: "components", scope: scopeProject}
	createComponents = rule{verb: "create", group: groupMoonrake, resource: "components", scope: scopeProject}
	patchComponents  = rule{verb: "patch", group: groupMoonrake, resource: "components", scope: scopeProject, nameParam: "component"}
	deleteComponents = rule{verb: "delete", group: groupMoonrake, resource: "components", scope: scopeProject, nameParam: "component"}

	listInstances  = rule{verb: "list", group: groupMoonrake, resource: "instances", scope: scopeEnv}
	watchInstances = rule{verb: "watch", group: groupMoonrake, resource: "instances", scope: scopeEnv}
	getInstance    = rule{verb: "get", group: groupMoonrake, resource: "instances", scope: scopeEnv, nameParam: "instance"}
	patchInstances = rule{verb: "update", group: groupMoonrake, resource: "instances", scope: scopeEnv, nameParam: "instance"}
	// deployInstances and scaleInstances are virtual subresources: Kubernetes
	// does not serve them, but RBAC rules can grant them, which lets the
	// deployer role deploy and scale without editing anything else.
	deployInstances = rule{verb: "update", group: groupMoonrake, resource: "instances", subresource: "deploy", scope: scopeEnv, nameParam: "instance"}
	scaleInstances  = rule{verb: "update", group: groupMoonrake, resource: "instances", subresource: "scale", scope: scopeEnv, nameParam: "instance"}

	listEnvSecrets   = rule{verb: "list", group: groupCore, resource: "secrets", scope: scopeEnv}
	createEnvSecrets = rule{verb: "create", group: groupCore, resource: "secrets", scope: scopeEnv}
	updateEnvSecrets = rule{verb: "update", group: groupCore, resource: "secrets", scope: scopeEnv, nameParam: "name"}
	deleteEnvSecrets = rule{verb: "delete", group: groupCore, resource: "secrets", scope: scopeEnv, nameParam: "name"}

	listProjectSecrets   = rule{verb: "list", group: groupCore, resource: "secrets", scope: scopeProject}
	createProjectSecrets = rule{verb: "create", group: groupCore, resource: "secrets", scope: scopeProject}
	updateProjectSecrets = rule{verb: "update", group: groupCore, resource: "secrets", scope: scopeProject}
	deleteProjectSecrets = rule{verb: "delete", group: groupCore, resource: "secrets", scope: scopeProject, nameParam: "name"}

	listSharedSecrets   = rule{verb: "list", group: groupCore, resource: "secrets", scope: scopeOperator}
	createSharedSecrets = rule{verb: "create", group: groupCore, resource: "secrets", scope: scopeOperator}
	updateSharedSecrets = rule{verb: "update", group: groupCore, resource: "secrets", scope: scopeOperator}
	deleteSharedSecrets = rule{verb: "delete", group: groupCore, resource: "secrets", scope: scopeOperator, nameParam: "name"}

	readLogs    = rule{verb: "get", group: groupCore, resource: "pods", subresource: "log", scope: scopeEnv}
	listEvents  = rule{verb: "list", group: groupCore, resource: "events", scope: scopeEnv}
	watchEvents = rule{verb: "watch", group: groupCore, resource: "events", scope: scopeEnv}

	readAdminSettings   = rule{verb: "get", group: groupCore, resource: "configmaps", scope: scopeOperator, resourceName: kube.SettingsConfigMapName}
	manageAdminSettings = rule{verb: "update", group: groupCore, resource: "configmaps", scope: scopeOperator, resourceName: kube.SettingsConfigMapName}

	listClusterRoleBindings   = rule{verb: "list", group: groupRBAC, resource: "clusterrolebindings", scope: scopeCluster}
	createClusterRoleBindings = rule{verb: "create", group: groupRBAC, resource: "clusterrolebindings", scope: scopeCluster}
	deleteClusterRoleBindings = rule{verb: "delete", group: groupRBAC, resource: "clusterrolebindings", scope: scopeCluster, nameParam: "name"}

	listProjectRoleBindings   = rule{verb: "list", group: groupRBAC, resource: "rolebindings", scope: scopeProject}
	createProjectRoleBindings = rule{verb: "create", group: groupRBAC, resource: "rolebindings", scope: scopeProject}
	deleteProjectRoleBindings = rule{verb: "delete", group: groupRBAC, resource: "rolebindings", scope: scopeProject, nameParam: "name"}

	createEnvRoleBindings = rule{verb: "create", group: groupRBAC, resource: "rolebindings", scope: scopeEnv}
	deleteEnvRoleBindings = rule{verb: "delete", group: groupRBAC, resource: "rolebindings", scope: scopeEnv, nameParam: "name"}

	listPlugins   = rule{verb: "list", group: groupMoonrake, resource: "plugins", scope: scopeCluster}
	getPlugin     = rule{verb: "get", group: groupMoonrake, resource: "plugins", scope: scopeCluster, nameParam: "name"}
	createPlugins = rule{verb: "create", group: groupMoonrake, resource: "plugins", scope: scopeCluster}
	patchPlugin   = rule{verb: "patch", group: groupMoonrake, resource: "plugins", scope: scopeCluster, nameParam: "name"}
	deletePlugin  = rule{verb: "delete", group: groupMoonrake, resource: "plugins", scope: scopeCluster, nameParam: "name"}

	// executePluginAction authorizes virtual subresource
	// instances/plugin.<plugin>.<action> (verb execute) in <project>-<env>.
	executePluginAction = rule{
		verb:     "execute",
		group:    groupMoonrake,
		resource: "instances",
		subresourceFunc: func(r *http.Request) string {
			return pluginActionSubresource(r.PathValue("plugin"), r.PathValue("action"))
		},
		scope:     scopeEnv,
		nameParam: "component",
	}
)

// route is one API endpoint and what it requires.
type route struct {
	pattern string
	handler func(http.ResponseWriter, *http.Request) error
	// rules must all be allowed.
	rules []rule
	// viewer requires read access to the project: list components in its
	// namespace or list instances in one of its environments.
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

		{pattern: "GET /api/projects/{project}/environments/{env}/secrets", handler: h.listEnvSecrets, rules: []rule{listEnvSecrets}},
		{pattern: "PUT /api/projects/{project}/environments/{env}/secrets/{name}", handler: h.upsertEnvSecret, rules: []rule{createEnvSecrets, updateEnvSecrets}, mutating: true},
		{pattern: "DELETE /api/projects/{project}/environments/{env}/secrets/{name}", handler: h.deleteEnvSecret, rules: []rule{deleteEnvSecrets}, mutating: true},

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
		id, ok := authz.FromContext(r.Context())
		if !ok {
			httpx.WriteError(w, r, apierr.Unauthorized("log in to continue"))
			return
		}
		if err := h.authorize(r, rt, id); err != nil {
			if rt.pluginAction {
				h.auditPluginAction(r, id, apierr.FromKube(err).Status, time.Since(start))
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

func (h *Handler) authorize(r *http.Request, rt route, id authz.Identity) error {
	if rt.allowProjectQueryViewer {
		if project := strings.TrimSpace(r.URL.Query().Get("project")); project != "" {
			ok, err := h.canViewProject(r.Context(), id, project)
			if err != nil {
				return err
			}
			if ok {
				return nil
			}
			for _, rl := range rt.rules {
				if err := h.require(r.Context(), id, rl.check(r, h.operatorNS)); err != nil {
					return apierr.NotFound(fmt.Sprintf("project %q not found", project))
				}
			}
			return nil
		}
	}
	if rt.allowPluginProjectViewer {
		if project := strings.TrimSpace(r.URL.Query().Get("project")); project != "" {
			ok, err := h.canViewProject(r.Context(), id, project)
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
					if err := h.require(r.Context(), id, rl.check(r, h.operatorNS)); err != nil {
						return apierr.NotFound(fmt.Sprintf("project %q not found", project))
					}
				}
				return nil
			}
		}
	}
	for _, rl := range rt.rules {
		if err := h.require(r.Context(), id, rl.check(r, h.operatorNS)); err != nil {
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
		ok, err := h.canViewProject(r.Context(), id, project)
		if err != nil {
			return err
		}
		if !ok {
			return apierr.NotFound(fmt.Sprintf("project %q not found", project))
		}
	}
	return nil
}

// require returns a Forbidden error unless id may do every check.
func (h *Handler) require(ctx context.Context, id authz.Identity, checks ...authz.Check) error {
	for _, c := range checks {
		ok, err := h.az.Allowed(ctx, id, c)
		if err != nil {
			return apierr.Internal(err)
		}
		if !ok {
			return apierr.Forbidden("you need permission to " + c.String())
		}
	}
	return nil
}

func (h *Handler) audit(r *http.Request, rt route, id authz.Identity, err error) {
	status := http.StatusOK
	if err != nil {
		status = apierr.FromKube(err).Status
	}
	slog.InfoContext(r.Context(), "audit",
		"actor", id.User,
		"method", id.Method,
		"route", rt.pattern,
		"project", r.PathValue("project"),
		"environment", r.PathValue("env"),
		"name", firstNonEmpty(r.PathValue("component"), r.PathValue("instance"), r.PathValue("name")),
		"status", status,
	)
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if v != "" {
			return v
		}
	}
	return ""
}

func (h *Handler) pluginInProjectScope(ctx context.Context, id authz.Identity, pluginName, project string) (bool, error) {
	if h.devTunnels != nil && h.devTunnels.get(id.User, pluginName) != nil {
		return true, nil
	}
	if h.discovery == nil || pluginName == "" {
		return false, nil
	}
	var plugin moonrakev1alpha1.Plugin
	if err := h.discovery.Get(ctx, client.ObjectKey{Name: pluginName}, &plugin); err != nil {
		if k8serrors.IsNotFound(err) {
			// Let the handler return 404 plugin not found for project viewers.
			return true, nil
		}
		return false, apierr.FromKube(err)
	}
	return pluginAllowsProject(plugin.Spec.Scope, project), nil
}

func (h *Handler) canViewPluginInAnyProject(ctx context.Context, id authz.Identity, pluginName string) (bool, error) {
	if h.devTunnels != nil && h.devTunnels.get(id.User, pluginName) != nil {
		return true, nil
	}
	if h.discovery == nil || pluginName == "" {
		return false, nil
	}
	var plugin moonrakev1alpha1.Plugin
	if err := h.discovery.Get(ctx, client.ObjectKey{Name: pluginName}, &plugin); err != nil {
		if k8serrors.IsNotFound(err) {
			return false, nil
		}
		return false, apierr.FromKube(err)
	}
	if plugin.Spec.Scope.Type == moonrakev1alpha1.PluginScopeProjects {
		for _, proj := range plugin.Spec.Scope.Projects {
			ok, err := h.canViewProject(ctx, id, proj)
			if err != nil {
				return false, err
			}
			if ok {
				return true, nil
			}
		}
		return false, nil
	}
	var projects moonrakev1alpha1.ProjectList
	if err := h.discovery.List(ctx, &projects); err != nil {
		return false, apierr.FromKube(err)
	}
	for i := range projects.Items {
		ok, err := h.canViewProject(ctx, id, projects.Items[i].Name)
		if err != nil {
			return false, err
		}
		if ok {
			return true, nil
		}
	}
	return false, nil
}

func devPluginActionRoleCheck(role moonrakev1alpha1.PluginActionRole, envNS string) authz.Check {
	switch role {
	case moonrakev1alpha1.PluginActionRoleAdmin:
		return authz.Check{Verb: "create", Group: groupRBAC, Resource: "rolebindings", Namespace: envNS}
	case moonrakev1alpha1.PluginActionRoleEditor:
		return authz.Check{Verb: "update", Group: groupMoonrake, Resource: "instances", Namespace: envNS}
	case moonrakev1alpha1.PluginActionRoleDeployer:
		return authz.Check{Verb: "update", Group: groupMoonrake, Resource: "instances", Subresource: "deploy", Namespace: envNS}
	default:
		return authz.Check{Verb: "list", Group: groupMoonrake, Resource: "instances", Namespace: envNS}
	}
}

// canExecuteDevOnlyPluginAction allows the authenticated owner of an active
// dev-only plugin tunnel (no Plugin CR installed in-cluster yet) to invoke
// actions when they have the corresponding environment access, instead of
// failing SAR on a non-existent generated ClusterRole.
func (h *Handler) canExecuteDevOnlyPluginAction(r *http.Request, id authz.Identity) (bool, error) {
	if h.devTunnels == nil || h.discovery == nil {
		return false, nil
	}
	pluginName := r.PathValue("plugin")
	actionName := r.PathValue("action")
	devSess := h.devTunnels.get(id.User, pluginName)
	if devSess == nil {
		return false, nil
	}
	var existing moonrakev1alpha1.Plugin
	if err := h.discovery.Get(r.Context(), client.ObjectKey{Name: pluginName}, &existing); err == nil {
		return false, nil
	} else if !k8serrors.IsNotFound(err) {
		return false, apierr.FromKube(err)
	}
	actionDef, ok := findPluginAction(devSess.summaries.Actions, actionName)
	if !ok {
		return false, nil
	}
	envNS := moonrakev1alpha1.EnvironmentNamespace(r.PathValue("project"), r.PathValue("env"))
	allowed, err := h.az.Allowed(r.Context(), id, devPluginActionRoleCheck(actionDef.Role, envNS))
	if err != nil {
		return false, wrapAuthz(err)
	}
	return allowed, nil
}
