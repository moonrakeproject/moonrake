package crd

import (
	"errors"
	"testing"

	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/packages/core/rbac"
)

func TestScopeNamespace(t *testing.T) {
	t.Parallel()

	az := &Authorizer{operatorNS: "moonrake"}
	tests := []struct {
		name  string
		scope driver.Scope
		want  string
	}{
		{
			name:  "valid project",
			scope: driver.Scope{Level: driver.ScopeProject, Project: "acme"},
			want:  "acme",
		},
		{
			name:  "project missing name",
			scope: driver.Scope{Level: driver.ScopeProject},
			want:  "",
		},
		{
			name:  "valid environment",
			scope: driver.Scope{Level: driver.ScopeEnvironment, Project: "acme", Environment: "staging"},
			want:  "acme-staging",
		},
		{
			name:  "environment missing environment name",
			scope: driver.Scope{Level: driver.ScopeEnvironment, Project: "acme"},
			want:  "",
		},
		{
			name:  "environment missing project name",
			scope: driver.Scope{Level: driver.ScopeEnvironment, Environment: "staging"},
			want:  "",
		},
		{
			name:  "environment missing both",
			scope: driver.Scope{Level: driver.ScopeEnvironment},
			want:  "",
		},
		{
			name:  "cluster scope",
			scope: driver.Scope{Level: driver.ScopeCluster, Project: "acme"},
			want:  "",
		},
		{
			name:  "empty scope",
			scope: driver.Scope{},
			want:  "",
		},
		{
			name:  "unknown scope level",
			scope: driver.Scope{Level: driver.ScopeLevel("unknown"), Project: "acme", Environment: "staging"},
			want:  "",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := az.scopeNamespace(tc.scope); got != tc.want {
				t.Fatalf("scopeNamespace(%+v) = %q, want %q", tc.scope, got, tc.want)
			}
		})
	}
}

func TestPermissionToSARRejectsEmptyOperatorNamespace(t *testing.T) {
	t.Parallel()

	az := &Authorizer{} // empty operatorNS
	clusterScope := driver.Scope{Level: driver.ScopeCluster}

	actions := []string{
		rbac.ActionRegistriesRead,
		rbac.ActionRegistriesCreate,
		rbac.ActionRegistriesUpdate,
		rbac.ActionRegistriesDelete,
		rbac.ActionRegistriesWrite,
		rbac.ActionSettingsRead,
		rbac.ActionSettingsManage,
	}

	for _, act := range actions {
		t.Run(act, func(t *testing.T) {
			if _, err := az.permissionToSAR(driver.Permission{Action: act, Scope: clusterScope}); !errors.Is(err, driver.ErrInvalid) {
				t.Fatalf("permissionToSAR(%q) with empty operatorNS = %v, want ErrInvalid", act, err)
			}
		})
	}
}
