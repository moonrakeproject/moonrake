package crd

import (
	"errors"
	"slices"
	"testing"

	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/packages/core/rbac"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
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

func TestSARCacheKey(t *testing.T) {
	t.Parallel()

	baseID := spec.Identity{User: "alice", Groups: []string{"devs", "ops"}}
	baseCheck := SARCheck{
		Verb:        "update",
		Group:       "moonrake.io",
		Resource:    "instances",
		Subresource: "deploy",
		Namespace:   "acme-prod",
		Name:        "web",
	}

	t.Run("empty vs single empty-string group", func(t *testing.T) {
		t.Parallel()

		nilGroups := sarCacheKey(spec.Identity{User: "alice", Groups: nil}, baseCheck)
		emptyGroups := sarCacheKey(spec.Identity{User: "alice", Groups: []string{}}, baseCheck)
		oneEmptyGroup := sarCacheKey(spec.Identity{User: "alice", Groups: []string{""}}, baseCheck)
		twoEmptyGroups := sarCacheKey(spec.Identity{User: "alice", Groups: []string{"", ""}}, baseCheck)

		if nilGroups != emptyGroups {
			t.Fatalf("nil groups and empty slice groups should hash identically: %q != %q", nilGroups, emptyGroups)
		}
		if emptyGroups == oneEmptyGroup {
			t.Fatalf("empty groups and single empty-string group must produce distinct keys, both got %q", emptyGroups)
		}
		if oneEmptyGroup != twoEmptyGroups {
			t.Fatalf("duplicate empty-string groups should deduplicate identically: %q != %q", oneEmptyGroup, twoEmptyGroups)
		}
	})

	t.Run("group normalization order and deduplication", func(t *testing.T) {
		t.Parallel()

		origGroups := []string{"b", "a", "a"}
		idDup := spec.Identity{User: "alice", Groups: origGroups}
		k1 := sarCacheKey(spec.Identity{User: "alice", Groups: []string{"a", "b"}}, baseCheck)
		k2 := sarCacheKey(spec.Identity{User: "alice", Groups: []string{"b", "a"}}, baseCheck)
		k3 := sarCacheKey(idDup, baseCheck)

		if k1 != k2 || k1 != k3 {
			t.Fatalf("expected identical keys for equivalent group sets, got %q, %q, %q", k1, k2, k3)
		}
		if !slices.Equal(origGroups, []string{"b", "a", "a"}) {
			t.Fatalf("sarCacheKey mutated caller's Groups slice: got %v", origGroups)
		}
	})

	t.Run("embedded NUL bytes and field boundaries", func(t *testing.T) {
		t.Parallel()

		pairs := []struct {
			name   string
			idA    spec.Identity
			checkA SARCheck
			idB    spec.Identity
			checkB SARCheck
		}{
			{
				name:   "user NUL vs group",
				idA:    spec.Identity{User: "a\x00b"},
				checkA: baseCheck,
				idB:    spec.Identity{User: "a", Groups: []string{"b"}},
				checkB: baseCheck,
			},
			{
				name:   "single group with NUL vs two groups",
				idA:    spec.Identity{User: "alice", Groups: []string{"a\x00b"}},
				checkA: baseCheck,
				idB:    spec.Identity{User: "alice", Groups: []string{"a", "b"}},
				checkB: baseCheck,
			},
			{
				name:   "group NUL vs verb",
				idA:    spec.Identity{User: "alice", Groups: []string{"devs\x00list"}},
				checkA: SARCheck{Group: "moonrake.io"},
				idB:    spec.Identity{User: "alice", Groups: []string{"devs"}},
				checkB: SARCheck{Verb: "list", Group: "moonrake.io"},
			},
			{
				name:   "verb NUL vs group",
				idA:    baseID,
				checkA: SARCheck{Verb: "get\x00moonrake.io", Group: ""},
				idB:    baseID,
				checkB: SARCheck{Verb: "get", Group: "moonrake.io"},
			},
			{
				name:   "group NUL vs resource",
				idA:    baseID,
				checkA: SARCheck{Group: "a\x00b", Resource: "c"},
				idB:    baseID,
				checkB: SARCheck{Group: "a", Resource: "b\x00c"},
			},
			{
				name:   "resource NUL vs subresource",
				idA:    baseID,
				checkA: SARCheck{Resource: "instances\x00deploy", Subresource: ""},
				idB:    baseID,
				checkB: SARCheck{Resource: "instances", Subresource: "deploy"},
			},
			{
				name:   "subresource NUL vs namespace",
				idA:    baseID,
				checkA: SARCheck{Subresource: "a\x00b", Namespace: "c"},
				idB:    baseID,
				checkB: SARCheck{Subresource: "a", Namespace: "b\x00c"},
			},
			{
				name:   "namespace NUL vs name",
				idA:    baseID,
				checkA: SARCheck{Namespace: "acme\x00web", Name: ""},
				idB:    baseID,
				checkB: SARCheck{Namespace: "acme", Name: "web"},
			},
			{
				name:   "adjacent string boundary without NUL",
				idA:    baseID,
				checkA: SARCheck{Namespace: "ab", Name: "c"},
				idB:    baseID,
				checkB: SARCheck{Namespace: "a", Name: "bc"},
			},
		}

		for _, tc := range pairs {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				kA := sarCacheKey(tc.idA, tc.checkA)
				kB := sarCacheKey(tc.idB, tc.checkB)
				if kA == kB {
					t.Fatalf("expected distinct cache keys for %s, both hashed to %q", tc.name, kA)
				}
			})
		}
	})

	t.Run("each identity and SARCheck field affects key distinctly", func(t *testing.T) {
		t.Parallel()

		variants := []struct {
			name  string
			id    spec.Identity
			check SARCheck
		}{
			{name: "base", id: baseID, check: baseCheck},
			{name: "user", id: spec.Identity{User: "bob", Groups: baseID.Groups}, check: baseCheck},
			{name: "groups", id: spec.Identity{User: baseID.User, Groups: []string{"devs"}}, check: baseCheck},
			{name: "verb", id: baseID, check: SARCheck{Verb: "get", Group: baseCheck.Group, Resource: baseCheck.Resource, Subresource: baseCheck.Subresource, Namespace: baseCheck.Namespace, Name: baseCheck.Name}},
			{name: "group", id: baseID, check: SARCheck{Verb: baseCheck.Verb, Group: "", Resource: baseCheck.Resource, Subresource: baseCheck.Subresource, Namespace: baseCheck.Namespace, Name: baseCheck.Name}},
			{name: "resource", id: baseID, check: SARCheck{Verb: baseCheck.Verb, Group: baseCheck.Group, Resource: "components", Subresource: baseCheck.Subresource, Namespace: baseCheck.Namespace, Name: baseCheck.Name}},
			{name: "subresource", id: baseID, check: SARCheck{Verb: baseCheck.Verb, Group: baseCheck.Group, Resource: baseCheck.Resource, Subresource: "scale", Namespace: baseCheck.Namespace, Name: baseCheck.Name}},
			{name: "namespace", id: baseID, check: SARCheck{Verb: baseCheck.Verb, Group: baseCheck.Group, Resource: baseCheck.Resource, Subresource: baseCheck.Subresource, Namespace: "acme-staging", Name: baseCheck.Name}},
			{name: "name", id: baseID, check: SARCheck{Verb: baseCheck.Verb, Group: baseCheck.Group, Resource: baseCheck.Resource, Subresource: baseCheck.Subresource, Namespace: baseCheck.Namespace, Name: "api"}},
		}

		seen := make(map[string]string, len(variants))
		for _, v := range variants {
			k := sarCacheKey(v.id, v.check)
			if prev, exists := seen[k]; exists {
				t.Fatalf("variant %q collided with %q: key %q", v.name, prev, k)
			}
			seen[k] = v.name
		}
	})
}
