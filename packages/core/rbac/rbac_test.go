package rbac_test

import (
	"testing"

	"github.com/moonrakeproject/moonrake/packages/core/rbac"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
)

func TestRoleAllowsMatrix(t *testing.T) {
	t.Parallel()

	viewerActions := []string{
		rbac.ActionProjectsRead,
		rbac.ActionEnvironmentsRead,
		rbac.ActionComponentsRead,
		rbac.ActionInstancesRead,
		rbac.ActionPluginsRead,
		rbac.ActionTasksRead,
		rbac.ActionChangesetsRead,
		rbac.ActionChangesetsWatch,
		rbac.ActionLogsRead,
		rbac.ActionEventsRead,
	}
	deployerActions := []string{
		rbac.ActionInstancesDeploy,
		rbac.ActionInstancesScale,
	}
	editorActions := []string{
		rbac.ActionProjectsUpdate,
		rbac.ActionEnvironmentsWrite,
		rbac.ActionComponentsWrite,
		rbac.ActionInstancesWrite,
		rbac.ActionTasksWrite,
		rbac.ActionChangesetsWrite,
		rbac.ActionSecretsRead,
		rbac.ActionSecretsWrite,
		rbac.ActionRegistriesRead,
		rbac.ActionRegistriesWrite,
	}
	adminActions := []string{
		rbac.ActionProjectsCreate,
		rbac.ActionProjectsDelete,
		rbac.ActionPluginsManage,
		rbac.ActionAccessRead,
		rbac.ActionAccessManage,
		rbac.ActionSettingsRead,
		rbac.ActionSettingsManage,
	}

	assertAllowed := func(role rbac.Role, actions []string, want bool) {
		t.Helper()
		for _, act := range actions {
			if got := rbac.RoleAllows(role, act); got != want {
				t.Errorf("RoleAllows(%q, %q) = %v, want %v", role, act, got, want)
			}
		}
	}

	// Viewer: only viewer actions.
	assertAllowed(rbac.RoleViewer, viewerActions, true)
	assertAllowed(rbac.RoleViewer, deployerActions, false)
	assertAllowed(rbac.RoleViewer, editorActions, false)
	assertAllowed(rbac.RoleViewer, adminActions, false)

	// Deployer: viewer + deployer.
	assertAllowed(rbac.RoleDeployer, viewerActions, true)
	assertAllowed(rbac.RoleDeployer, deployerActions, true)
	assertAllowed(rbac.RoleDeployer, editorActions, false)
	assertAllowed(rbac.RoleDeployer, adminActions, false)

	// Editor: viewer + deployer + editor.
	assertAllowed(rbac.RoleEditor, viewerActions, true)
	assertAllowed(rbac.RoleEditor, deployerActions, true)
	assertAllowed(rbac.RoleEditor, editorActions, true)
	assertAllowed(rbac.RoleEditor, adminActions, false)

	// Admin: everything.
	assertAllowed(rbac.RoleAdmin, viewerActions, true)
	assertAllowed(rbac.RoleAdmin, deployerActions, true)
	assertAllowed(rbac.RoleAdmin, editorActions, true)
	assertAllowed(rbac.RoleAdmin, adminActions, true)
}

func TestRoleAllowsUnknownAndPluginActions(t *testing.T) {
	t.Parallel()

	if rbac.RoleAllows("unknown", rbac.ActionProjectsRead) {
		t.Fatal("unknown role should never be allowed")
	}
	if rbac.RoleAllows(rbac.RoleAdmin, "") {
		t.Fatal("empty action should never be allowed")
	}
	if rbac.RoleAllows(rbac.RoleAdmin, "unknown.action") {
		t.Fatal("unknown action should not be allowed")
	}

	act := rbac.PluginAction("postgres", "backup")
	if act != "plugin.postgres.backup" {
		t.Fatalf("PluginAction = %q, want plugin.postgres.backup", act)
	}
	if !rbac.IsPluginAction(act) {
		t.Fatalf("IsPluginAction(%q) = false, want true", act)
	}
	for _, invalid := range []string{"plugin.", "plugin.pg", "plugin.pg.", "plugin..backup", "plugin.a.b.c", "other.pg.backup"} {
		if rbac.IsPluginAction(invalid) {
			t.Errorf("IsPluginAction(%q) = true, want false", invalid)
		}
	}

	if !rbac.RoleAllows(rbac.RoleAdmin, act) {
		t.Fatal("admin should allow any well-formed plugin action")
	}
	for _, r := range []rbac.Role{rbac.RoleViewer, rbac.RoleDeployer, rbac.RoleEditor} {
		if rbac.RoleAllows(r, act) {
			t.Errorf("role %q should not implicitly allow arbitrary plugin action %q", r, act)
		}
	}

	if !rbac.RoleAllowsPluginAction(rbac.RoleEditor, spec.PluginActionRoleDeployer) {
		t.Fatal("editor should satisfy deployer plugin action requirement")
	}
	if rbac.RoleAllowsPluginAction(rbac.RoleDeployer, spec.PluginActionRoleEditor) {
		t.Fatal("deployer should not satisfy editor plugin action requirement")
	}
	if !rbac.RoleAllowsPluginAction(rbac.RoleViewer, "") {
		t.Fatal("viewer should satisfy empty (default viewer) plugin action requirement")
	}
}

func TestParseRoleAndIsValidRole(t *testing.T) {
	t.Parallel()

	for _, want := range rbac.Roles {
		if !rbac.IsValidRole(want) {
			t.Errorf("IsValidRole(%q) = false, want true", want)
		}
		got, ok := rbac.ParseRole(" " + string(want) + " ")
		if !ok || got != want {
			t.Errorf("ParseRole(%q) = (%q, %v), want (%q, true)", want, got, ok, want)
		}
	}

	if _, ok := rbac.ParseRole("superuser"); ok {
		t.Fatal("ParseRole accepted invalid role")
	}
}
