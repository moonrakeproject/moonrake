// Package rbac defines Moonrake's canonical 4-role permission matrix
// (viewer, deployer, editor, admin) and semantic permission actions.
package rbac

import (
	"strings"

	"github.com/moonrakeproject/moonrake/packages/core/spec"
)

// Role identifies one of the 4 built-in Moonrake access roles.
type Role string

// Canonical built-in roles in ascending order of privilege.
const (
	RoleViewer   Role = "viewer"
	RoleDeployer Role = "deployer"
	RoleEditor   Role = "editor"
	RoleAdmin    Role = "admin"
)

// Roles lists the 4 built-in Moonrake roles in ascending privilege order.
var Roles = []Role{RoleViewer, RoleDeployer, RoleEditor, RoleAdmin}

// Canonical semantic permission actions checked across Moonrake API routes.
const (
	// Viewer permissions (read-only access).
	ActionProjectsRead     = "projects.read"
	ActionEnvironmentsRead = "environments.read"
	ActionComponentsRead   = "components.read"
	ActionInstancesRead    = "instances.read"
	ActionInstancesWatch   = "instances.watch"
	ActionPluginsRead      = "plugins.read"
	ActionTasksRead        = "tasks.read"
	ActionChangesetsRead   = "changesets.read"
	ActionChangesetsWatch  = "changesets.watch"
	ActionLogsRead         = "logs.read"
	ActionEventsRead       = "events.read"
	ActionEventsWatch      = "events.watch"

	// Deployer permissions (inherits viewer).
	ActionInstancesDeploy = "instances.deploy"
	ActionInstancesScale  = "instances.scale"

	// Editor permissions (inherits deployer).
	ActionProjectsUpdate     = "projects.update"
	ActionEnvironmentsWrite  = "environments.write"
	ActionEnvironmentsCreate = "environments.create"
	ActionEnvironmentsUpdate = "environments.update"
	ActionEnvironmentsDelete = "environments.delete"
	ActionComponentsWrite    = "components.write"
	ActionComponentsCreate   = "components.create"
	ActionComponentsUpdate   = "components.update"
	ActionComponentsDelete   = "components.delete"
	ActionInstancesWrite     = "instances.write"
	ActionTasksWrite         = "tasks.write"
	ActionChangesetsWrite    = "changesets.write"
	ActionSecretsRead        = "secrets.read"
	ActionSecretsWrite       = "secrets.write"
	ActionSecretsCreate      = "secrets.create"
	ActionSecretsUpdate      = "secrets.update"
	ActionSecretsDelete      = "secrets.delete"
	ActionRegistriesRead     = "registries.read"
	ActionRegistriesWrite    = "registries.write"
	ActionRegistriesCreate   = "registries.create"
	ActionRegistriesUpdate   = "registries.update"
	ActionRegistriesDelete   = "registries.delete"

	// Admin permissions (inherits editor).
	ActionProjectsCreate = "projects.create"
	ActionProjectsDelete = "projects.delete"
	ActionPluginsManage  = "plugins.manage"
	ActionPluginsCreate  = "plugins.create"
	ActionPluginsUpdate  = "plugins.update"
	ActionPluginsDelete  = "plugins.delete"
	ActionAccessRead     = "access.read"
	ActionAccessManage   = "access.manage"
	ActionAccessCreate   = "access.create"
	ActionAccessDelete       = "access.delete"
	ActionSettingsRead       = "settings.read"
	ActionSettingsManage     = "settings.manage"
	ActionSecretStoresRead   = "secretstores.read"
	ActionSecretStoresCreate = "secretstores.create"
	ActionSecretStoresUpdate = "secretstores.update"
	ActionSecretStoresDelete = "secretstores.delete"
	ActionSecretStoresManage = "secretstores.manage"
)

const pluginActionPrefix = "plugin."

var roleRank = map[Role]int{
	RoleViewer:   1,
	RoleDeployer: 2,
	RoleEditor:   3,
	RoleAdmin:    4,
}

// actionMinRole maps every canonical action to the lowest role that grants it.
// Because built-in roles are strictly hierarchical (viewer < deployer < editor < admin),
// a role grants an action iff its rank is >= actionMinRole[action].
var actionMinRole = map[string]Role{
	ActionProjectsRead:     RoleViewer,
	ActionEnvironmentsRead: RoleViewer,
	ActionComponentsRead:   RoleViewer,
	ActionInstancesRead:    RoleViewer,
	ActionInstancesWatch:   RoleViewer,
	ActionPluginsRead:      RoleViewer,
	ActionTasksRead:        RoleViewer,
	ActionChangesetsRead:   RoleViewer,
	ActionChangesetsWatch:  RoleViewer,
	ActionLogsRead:         RoleViewer,
	ActionEventsRead:       RoleViewer,
	ActionEventsWatch:      RoleViewer,

	ActionInstancesDeploy: RoleDeployer,
	ActionInstancesScale:  RoleDeployer,

	ActionProjectsUpdate:     RoleEditor,
	ActionEnvironmentsWrite:  RoleEditor,
	ActionEnvironmentsCreate: RoleEditor,
	ActionEnvironmentsUpdate: RoleEditor,
	ActionEnvironmentsDelete: RoleEditor,
	ActionComponentsWrite:    RoleEditor,
	ActionComponentsCreate:   RoleEditor,
	ActionComponentsUpdate:   RoleEditor,
	ActionComponentsDelete:   RoleEditor,
	ActionInstancesWrite:     RoleEditor,
	ActionTasksWrite:         RoleEditor,
	ActionChangesetsWrite:    RoleEditor,
	ActionSecretsRead:        RoleEditor,
	ActionSecretsWrite:       RoleEditor,
	ActionSecretsCreate:      RoleEditor,
	ActionSecretsUpdate:      RoleEditor,
	ActionSecretsDelete:      RoleEditor,
	ActionRegistriesRead:     RoleEditor,
	ActionRegistriesWrite:    RoleEditor,
	ActionRegistriesCreate:   RoleEditor,
	ActionRegistriesUpdate:   RoleEditor,
	ActionRegistriesDelete:   RoleEditor,

	ActionProjectsCreate: RoleAdmin,
	ActionProjectsDelete: RoleAdmin,
	ActionPluginsManage:  RoleAdmin,
	ActionPluginsCreate:  RoleAdmin,
	ActionPluginsUpdate:  RoleAdmin,
	ActionPluginsDelete:  RoleAdmin,
	ActionAccessRead:     RoleAdmin,
	ActionAccessManage:   RoleAdmin,
	ActionAccessCreate:   RoleAdmin,
	ActionAccessDelete:   RoleAdmin,
	ActionSettingsRead:       RoleAdmin,
	ActionSettingsManage:     RoleAdmin,
	ActionSecretStoresRead:   RoleAdmin,
	ActionSecretStoresCreate: RoleAdmin,
	ActionSecretStoresUpdate: RoleAdmin,
	ActionSecretStoresDelete: RoleAdmin,
	ActionSecretStoresManage: RoleAdmin,
}

// IsValidRole reports whether role is one of the 4 canonical Moonrake roles.
func IsValidRole(role Role) bool {
	_, ok := roleRank[role]
	return ok
}

// ParseRole parses a canonical role name ("viewer", "deployer", "editor", "admin").
func ParseRole(raw string) (Role, bool) {
	r := Role(strings.TrimSpace(strings.ToLower(raw)))
	if !IsValidRole(r) {
		return "", false
	}
	return r, true
}

// RoleAtLeast reports whether have is a valid role with privilege >= need.
func RoleAtLeast(have, need Role) bool {
	haveRank, okHave := roleRank[have]
	needRank, okNeed := roleRank[need]
	return okHave && okNeed && haveRank >= needRank
}

// PluginAction formats the canonical permission action name for a plugin action
// ("plugin.<plugin>.<action>").
func PluginAction(plugin, action string) string {
	return pluginActionPrefix + plugin + "." + action
}

// IsPluginAction reports whether action is a well-formed "plugin.<plugin>.<action>"
// permission string.
func IsPluginAction(action string) bool {
	rest, ok := strings.CutPrefix(action, pluginActionPrefix)
	if !ok {
		return false
	}
	plugin, act, hasDot := strings.Cut(rest, ".")
	return hasDot && plugin != "" && act != "" && !strings.Contains(act, ".")
}

// RoleAllows reports whether a built-in Moonrake role grants action.
// Built-in roles are cumulative (viewer < deployer < editor < admin).
// Admin automatically allows any well-formed plugin.<plugin>.<action>; for
// lower roles, plugin actions are evaluated against the action's declared
// minimum role via RoleAllowsPluginAction or explicit action grants.
func RoleAllows(role Role, action string) bool {
	if !IsValidRole(role) || action == "" {
		return false
	}
	if minRole, ok := actionMinRole[action]; ok {
		return RoleAtLeast(role, minRole)
	}
	if IsPluginAction(action) {
		return role == RoleAdmin
	}
	return false
}

// RoleAllowsPluginAction reports whether a subject with role satisfies a plugin
// action's declared minimum role. An empty minRole defaults to viewer.
func RoleAllowsPluginAction(have Role, minRole spec.PluginActionRole) bool {
	if minRole == "" {
		return RoleAtLeast(have, RoleViewer)
	}
	return RoleAtLeast(have, Role(minRole))
}
