package crd_test

import (
	"errors"
	"sync/atomic"
	"testing"
	"time"

	authorizationv1 "k8s.io/api/authorization/v1"
	rbacv1 "k8s.io/api/rbac/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	k8sfake "k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"
	"sigs.k8s.io/controller-runtime/pkg/client"

	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/packages/core/rbac"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
	"github.com/moonrakeproject/moonrake/state/crd"
	v1alpha1 "github.com/moonrakeproject/moonrake/state/crd/api/v1alpha1"
)

func TestAuthorizerCanAndCaching(t *testing.T) {
	t.Parallel()

	var sarCalls atomic.Int32
	cs := k8sfake.NewClientset()
	cs.PrependReactor("create", "subjectaccessreviews", func(action k8stesting.Action) (bool, runtime.Object, error) {
		sarCalls.Add(1)
		createAction := action.(k8stesting.CreateAction)
		sar := createAction.GetObject().(*authorizationv1.SubjectAccessReview).DeepCopy()
		ra := sar.Spec.ResourceAttributes
		// Allow deployer on acme-staging for instances/deploy, instances/scale, and plugin action.
		if sar.Spec.User == "alice" && ra != nil {
			if ra.Namespace == "acme-staging" && ra.Group == "moonrake.io" && ra.Resource == "instances" &&
				(ra.Subresource == "deploy" || ra.Subresource == "scale" || ra.Subresource == "plugin.postgres.backup" || ra.Verb == "list") {
				sar.Status.Allowed = true
			}
			if ra.Namespace == "moonrake" && ra.Resource == "configmaps" && ra.Name == "moonrake-settings" && ra.Verb == "get" {
				sar.Status.Allowed = true
			}
		}
		return true, sar, nil
	})

	discovery := newTestFakeClient(
		&v1alpha1.Environment{ObjectMeta: metav1.ObjectMeta{Namespace: "acme", Name: "staging"}},
	)
	az := crd.NewAuthorizer(crd.AuthorizerOptions{
		Clientset:         cs,
		Discovery:         discovery,
		OperatorNamespace: "moonrake",
		CacheTTL:          time.Minute,
	})

	// Missing identity -> ErrUnauthorized.
	if _, err := az.Can(t.Context(), driver.Permission{Action: rbac.ActionProjectsCreate}); !errors.Is(err, driver.ErrUnauthorized) {
		t.Fatalf("expected ErrUnauthorized without identity, got %v", err)
	}

	aliceCtx := spec.WithIdentity(t.Context(), spec.Identity{User: "alice", Groups: []string{"devs"}})
	envScope := driver.Scope{Level: driver.ScopeEnvironment, Project: "acme", Environment: "staging"}

	// Deploy subresource check + cache verification.
	ok, err := az.Can(aliceCtx, driver.Permission{Action: rbac.ActionInstancesDeploy, Scope: envScope, Resource: "api"})
	if err != nil || !ok {
		t.Fatalf("Can(instances.deploy) = %v, err=%v", ok, err)
	}
	callsAfterFirst := sarCalls.Load()
	ok, err = az.Can(aliceCtx, driver.Permission{Action: rbac.ActionInstancesDeploy, Scope: envScope, Resource: "api"})
	if err != nil || !ok {
		t.Fatalf("cached Can(instances.deploy) = %v, err=%v", ok, err)
	}
	if sarCalls.Load() != callsAfterFirst {
		t.Fatalf("expected cached SAR answer, calls went %d -> %d", callsAfterFirst, sarCalls.Load())
	}

	// Environment-only viewer can view parent project via fallback check on acme-staging!
	ok, err = az.Can(aliceCtx, driver.Permission{
		Action: rbac.ActionProjectsRead,
		Scope:  driver.Scope{Level: driver.ScopeProject, Project: "acme"},
	})
	if err != nil || !ok {
		t.Fatalf("Can(projects.read) env-only viewer fallback = %v, err=%v", ok, err)
	}

	// CanBatch preserves order across mixed allowed/denied permissions.
	batch, err := az.CanBatch(aliceCtx, []driver.Permission{
		{Action: rbac.ActionInstancesScale, Scope: envScope, Resource: "api"},
		{Action: rbac.ActionProjectsDelete, Scope: driver.Scope{Level: driver.ScopeProject, Project: "acme"}},
		{Action: rbac.PluginAction("postgres", "backup"), Scope: envScope, Resource: "db"},
		{Action: rbac.ActionSettingsRead, Scope: driver.Scope{Level: driver.ScopeCluster}},
	})
	if err != nil {
		t.Fatalf("CanBatch: %v", err)
	}
	want := []bool{true, false, true, true}
	for i := range want {
		if batch[i] != want[i] {
			t.Fatalf("CanBatch[%d] = %v, want %v (full=%v)", i, batch[i], want[i], batch)
		}
	}
}

func TestAuthorizerRoleBindings(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	cl := newTestFakeClient(
		// Non-Moonrake ClusterRoleBinding should be ignored in List and rejected on Delete.
		&rbacv1.ClusterRoleBinding{
			ObjectMeta: metav1.ObjectMeta{Name: "system-other"},
			RoleRef:    rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "ClusterRole", Name: "cluster-admin"},
		},
		// Propagated RoleBinding in environment must not be deletable directly.
		&rbacv1.RoleBinding{
			ObjectMeta: metav1.ObjectMeta{
				Name:      "propagated-viewer",
				Namespace: "acme-staging",
				Labels:    map[string]string{v1alpha1.LabelPropagated: "true"},
				Annotations: map[string]string{
					v1alpha1.AnnotationPropagatedFrom: "acme/project-viewer",
				},
			},
			RoleRef:  rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "ClusterRole", Name: v1alpha1.RoleViewer},
			Subjects: []rbacv1.Subject{{Kind: "User", Name: "bob", APIGroup: rbacv1.GroupName}},
		},
	)

	az := crd.NewAuthorizer(crd.AuthorizerOptions{
		Clientset: k8sfake.NewClientset(),
		Discovery: cl,
	})

	// Cluster scope create/list/delete (accepts short role name "editor" -> "moonrake-editor").
	clusterScope := driver.Scope{Level: driver.ScopeCluster}
	created, err := az.CreateBinding(ctx, clusterScope, spec.RoleBinding{
		Name:     "cluster-editors",
		RoleName: "editor",
		Subjects: []spec.Subject{{Kind: "Group", Name: "platform-team"}},
	})
	if err != nil {
		t.Fatalf("CreateBinding cluster: %v", err)
	}
	if created.RoleName != v1alpha1.RoleEditor {
		t.Fatalf("RoleName = %q, want %q", created.RoleName, v1alpha1.RoleEditor)
	}
	clusterList, err := az.ListBindings(ctx, clusterScope)
	if err != nil || len(clusterList) != 1 || clusterList[0].Name != "cluster-editors" {
		t.Fatalf("ListBindings cluster = %+v, err=%v", clusterList, err)
	}
	if err := az.DeleteBinding(ctx, clusterScope, "system-other"); !errors.Is(err, driver.ErrInvalid) {
		t.Fatalf("expected ErrInvalid deleting non-Moonrake CRB, got %v", err)
	}
	if err := az.DeleteBinding(ctx, clusterScope, "cluster-editors"); err != nil {
		t.Fatalf("DeleteBinding cluster: %v", err)
	}

	// Reject system: subject.
	if _, err := az.CreateBinding(ctx, clusterScope, spec.RoleBinding{
		RoleName: "admin",
		Subjects: []spec.Subject{{Kind: "Group", Name: "system:masters"}},
	}); !errors.Is(err, driver.ErrInvalid) {
		t.Fatalf("expected ErrInvalid for system:masters subject, got %v", err)
	}

	// Project scope: action grant creates both Role and RoleBinding, and deletes both!
	projScope := driver.Scope{Level: driver.ScopeProject, Project: "acme"}
	grant, err := az.CreateBinding(ctx, projScope, spec.RoleBinding{
		Name:     "pg-backup-grant",
		Action:   &spec.ActionGrant{Plugin: "postgres", Action: "backup"},
		Subjects: []spec.Subject{{Kind: "User", Name: "alice"}},
	})
	if err != nil {
		t.Fatalf("CreateBinding action grant: %v", err)
	}
	if grant.RoleKind != "Role" || grant.Action == nil || grant.Action.Plugin != "postgres" || grant.Action.Action != "backup" {
		t.Fatalf("unexpected action grant binding: %+v", grant)
	}
	projList, err := az.ListBindings(ctx, projScope)
	if err != nil || len(projList) != 1 || projList[0].Action == nil || projList[0].Action.Action != "backup" {
		t.Fatalf("ListBindings project = %+v, err=%v", projList, err)
	}
	if err := az.DeleteBinding(ctx, projScope, "pg-backup-grant"); err != nil {
		t.Fatalf("DeleteBinding action grant: %v", err)
	}
	// Verify backing Role was also deleted.
	var backingRole rbacv1.Role
	if err := cl.Get(ctx, client.ObjectKey{Namespace: "acme", Name: "pg-backup-grant"}, &backingRole); err == nil {
		t.Fatal("expected backing action-grant Role to be deleted")
	}

	// Environment scope: propagated binding appears in List, but Delete is rejected!
	envScope := driver.Scope{Level: driver.ScopeEnvironment, Project: "acme", Environment: "staging"}
	envList, err := az.ListBindings(ctx, envScope)
	if err != nil || len(envList) != 1 || !envList[0].Propagated || envList[0].PropagatedFrom != "acme/project-viewer" {
		t.Fatalf("ListBindings env = %+v, err=%v", envList, err)
	}
	if err := az.DeleteBinding(ctx, envScope, "propagated-viewer"); !errors.Is(err, driver.ErrInvalid) {
		t.Fatalf("expected ErrInvalid deleting propagated binding, got %v", err)
	}
}

func TestAuthorizerChangesetSARs(t *testing.T) {
	t.Parallel()

	var recorded []authorizationv1.ResourceAttributes
	cs := k8sfake.NewClientset()
	cs.PrependReactor("create", "subjectaccessreviews", func(action k8stesting.Action) (bool, runtime.Object, error) {
		createAction := action.(k8stesting.CreateAction)
		sar := createAction.GetObject().(*authorizationv1.SubjectAccessReview).DeepCopy()
		ra := sar.Spec.ResourceAttributes
		if ra != nil {
			recorded = append(recorded, *ra)
			if ra.Group == "moonrake.io" && ra.Resource == "changesets" && ra.Namespace == "acme-staging" {
				switch sar.Spec.User {
				case "viewer":
					sar.Status.Allowed = ra.Verb == "list" || ra.Verb == "get" || ra.Verb == "watch"
				case "editor":
					sar.Status.Allowed = ra.Verb == "list" || ra.Verb == "get" || ra.Verb == "watch" || ra.Verb == "update"
				}
			}
		}
		return true, sar, nil
	})

	az := crd.NewAuthorizer(crd.AuthorizerOptions{
		Clientset:         cs,
		Discovery:         newTestFakeClient(),
		OperatorNamespace: "moonrake",
	})

	envScope := driver.Scope{Level: driver.ScopeEnvironment, Project: "acme", Environment: "staging"}
	viewerCtx := spec.WithIdentity(t.Context(), spec.Identity{User: "viewer"})
	editorCtx := spec.WithIdentity(t.Context(), spec.Identity{User: "editor"})

	checks := []struct {
		name     string
		ctx      func() (bool, error)
		wantOK   bool
		wantVerb string
		wantName string
	}{
		{
			name: "viewer list changesets",
			ctx: func() (bool, error) {
				return az.Can(viewerCtx, driver.Permission{Action: rbac.ActionChangesetsRead, Scope: envScope})
			},
			wantOK:   true,
			wantVerb: "list",
		},
		{
			name: "viewer get pending changeset",
			ctx: func() (bool, error) {
				return az.Can(viewerCtx, driver.Permission{Action: rbac.ActionChangesetsRead, Scope: envScope, Resource: "pending"})
			},
			wantOK:   true,
			wantVerb: "get",
			wantName: "pending",
		},
		{
			name: "viewer watch changesets",
			ctx: func() (bool, error) {
				return az.Can(viewerCtx, driver.Permission{Action: rbac.ActionChangesetsWatch, Scope: envScope})
			},
			wantOK:   true,
			wantVerb: "watch",
		},
		{
			name: "viewer write changesets denied",
			ctx: func() (bool, error) {
				return az.Can(viewerCtx, driver.Permission{Action: rbac.ActionChangesetsWrite, Scope: envScope, Resource: "pending"})
			},
			wantOK:   false,
			wantVerb: "update",
			wantName: "pending",
		},
		{
			name: "editor write changesets allowed",
			ctx: func() (bool, error) {
				return az.Can(editorCtx, driver.Permission{Action: rbac.ActionChangesetsWrite, Scope: envScope, Resource: "pending"})
			},
			wantOK:   true,
			wantVerb: "update",
			wantName: "pending",
		},
	}

	for i, tc := range checks {
		ok, err := tc.ctx()
		if err != nil {
			t.Fatalf("%s: err=%v", tc.name, err)
		}
		if ok != tc.wantOK {
			t.Fatalf("%s: allowed=%v, want %v", tc.name, ok, tc.wantOK)
		}
		got := recorded[i]
		if got.Group != "moonrake.io" || got.Resource != "changesets" || got.Namespace != "acme-staging" || got.Verb != tc.wantVerb || got.Name != tc.wantName {
			t.Fatalf("%s: SAR ResourceAttributes = %+v, want group=moonrake.io resource=changesets ns=acme-staging verb=%q name=%q",
				tc.name, got, tc.wantVerb, tc.wantName)
		}
	}
}

func TestAuthorizerProjectClusterScopedSARs(t *testing.T) {
	t.Parallel()

	var recorded []authorizationv1.ResourceAttributes
	cs := k8sfake.NewClientset()
	cs.PrependReactor("create", "subjectaccessreviews", func(action k8stesting.Action) (bool, runtime.Object, error) {
		createAction := action.(k8stesting.CreateAction)
		sar := createAction.GetObject().(*authorizationv1.SubjectAccessReview).DeepCopy()
		ra := sar.Spec.ResourceAttributes
		if ra != nil {
			recorded = append(recorded, *ra)
			if ra.Group == "moonrake.io" && ra.Resource == "projects" {
				switch sar.Spec.User {
				case "namespaced-editor":
					// Simulates a user who only holds a namespaced RoleBinding in "acme".
					sar.Status.Allowed = ra.Namespace == "acme" && (ra.Verb == "update" || ra.Verb == "delete")
				case "cluster-admin":
					// Simulates a user with cluster-scoped RBAC on projects.
					sar.Status.Allowed = ra.Namespace == "" && (ra.Verb == "update" || ra.Verb == "delete")
				}
			}
		}
		return true, sar, nil
	})

	az := crd.NewAuthorizer(crd.AuthorizerOptions{
		Clientset:         cs,
		Discovery:         newTestFakeClient(),
		OperatorNamespace: "moonrake",
	})

	projScope := driver.Scope{Level: driver.ScopeProject, Project: "acme"}
	clusterScope := driver.Scope{Level: driver.ScopeCluster}
	namespacedCtx := spec.WithIdentity(t.Context(), spec.Identity{User: "namespaced-editor"})
	clusterCtx := spec.WithIdentity(t.Context(), spec.Identity{User: "cluster-admin"})

	checks := []struct {
		name     string
		call     func() (bool, error)
		wantOK   bool
		wantVerb string
		wantName string
	}{
		{
			name: "update project with explicit resource denied for namespaced binding",
			call: func() (bool, error) {
				return az.Can(namespacedCtx, driver.Permission{Action: rbac.ActionProjectsUpdate, Scope: projScope, Resource: "acme"})
			},
			wantOK:   false,
			wantVerb: "update",
			wantName: "acme",
		},
		{
			name: "update project falls back to scope project when resource is empty",
			call: func() (bool, error) {
				return az.Can(clusterCtx, driver.Permission{Action: rbac.ActionProjectsUpdate, Scope: projScope})
			},
			wantOK:   true,
			wantVerb: "update",
			wantName: "acme",
		},
		{
			name: "update project prefers resource over scope project",
			call: func() (bool, error) {
				return az.Can(clusterCtx, driver.Permission{Action: rbac.ActionProjectsUpdate, Scope: projScope, Resource: "other"})
			},
			wantOK:   true,
			wantVerb: "update",
			wantName: "other",
		},
		{
			name: "update project at cluster scope leaves name empty",
			call: func() (bool, error) {
				return az.Can(clusterCtx, driver.Permission{Action: rbac.ActionProjectsUpdate, Scope: clusterScope})
			},
			wantOK:   true,
			wantVerb: "update",
			wantName: "",
		},
		{
			name: "delete project with explicit resource denied for namespaced binding",
			call: func() (bool, error) {
				return az.Can(namespacedCtx, driver.Permission{Action: rbac.ActionProjectsDelete, Scope: projScope, Resource: "acme"})
			},
			wantOK:   false,
			wantVerb: "delete",
			wantName: "acme",
		},
		{
			name: "delete project falls back to scope project when resource is empty",
			call: func() (bool, error) {
				return az.Can(clusterCtx, driver.Permission{Action: rbac.ActionProjectsDelete, Scope: projScope})
			},
			wantOK:   true,
			wantVerb: "delete",
			wantName: "acme",
		},
		{
			name: "delete project prefers resource over scope project",
			call: func() (bool, error) {
				return az.Can(clusterCtx, driver.Permission{Action: rbac.ActionProjectsDelete, Scope: projScope, Resource: "other"})
			},
			wantOK:   true,
			wantVerb: "delete",
			wantName: "other",
		},
		{
			name: "delete project at cluster scope leaves name empty",
			call: func() (bool, error) {
				return az.Can(clusterCtx, driver.Permission{Action: rbac.ActionProjectsDelete, Scope: clusterScope})
			},
			wantOK:   true,
			wantVerb: "delete",
			wantName: "",
		},
	}

	for i, tc := range checks {
		ok, err := tc.call()
		if err != nil {
			t.Fatalf("%s: err=%v", tc.name, err)
		}
		if ok != tc.wantOK {
			t.Fatalf("%s: allowed=%v, want %v", tc.name, ok, tc.wantOK)
		}
		got := recorded[i]
		if got.Group != "moonrake.io" || got.Resource != "projects" || got.Namespace != "" || got.Verb != tc.wantVerb || got.Name != tc.wantName {
			t.Fatalf("%s: SAR ResourceAttributes = %+v, want group=moonrake.io resource=projects ns=\"\" verb=%q name=%q",
				tc.name, got, tc.wantVerb, tc.wantName)
		}
	}
}
