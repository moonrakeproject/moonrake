package controller

import (
	"context"
	"slices"
	"testing"

	rbacv1 "k8s.io/api/rbac/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	utilruntime "k8s.io/apimachinery/pkg/util/runtime"
	clientgoscheme "k8s.io/client-go/kubernetes/scheme"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"

	v1alpha1 "github.com/moonrakeproject/moonrake/state/crd/api/v1alpha1"
)

type recordingRoleBindingClient struct {
	client.Client
	reverseRoleBindings bool
	updateCount         int
}

func (c *recordingRoleBindingClient) List(ctx context.Context, list client.ObjectList, opts ...client.ListOption) error {
	if err := c.Client.List(ctx, list, opts...); err != nil {
		return err
	}
	if c.reverseRoleBindings {
		if rbList, ok := list.(*rbacv1.RoleBindingList); ok {
			slices.Reverse(rbList.Items)
		}
	}
	return nil
}

func (c *recordingRoleBindingClient) Update(ctx context.Context, obj client.Object, opts ...client.UpdateOption) error {
	c.updateCount++
	return c.Client.Update(ctx, obj, opts...)
}

func newEnvEditorGrantTestClient(t *testing.T, objs ...client.Object) *recordingRoleBindingClient {
	t.Helper()
	scheme := runtime.NewScheme()
	utilruntime.Must(clientgoscheme.AddToScheme(scheme))
	utilruntime.Must(v1alpha1.AddToScheme(scheme))
	return &recordingRoleBindingClient{
		Client: fake.NewClientBuilder().WithScheme(scheme).WithObjects(objs...).Build(),
	}
}

func TestSyncEnvEditorGrantsDeterministicSubjects(t *testing.T) {
	t.Parallel()

	envNS := "proj-staging"
	makeFixtures := func() []client.Object {
		return []client.Object{
			&rbacv1.RoleBinding{
				ObjectMeta: metav1.ObjectMeta{Namespace: envNS, Name: "rb-editors"},
				Subjects: []rbacv1.Subject{
					{Kind: rbacv1.UserKind, APIGroup: rbacv1.GroupName, Name: "oidc:zoe@example.com"},
					{Kind: rbacv1.ServiceAccountKind, Namespace: "ops", Name: "deploy"},
					{Kind: rbacv1.UserKind, APIGroup: rbacv1.GroupName, Name: "oidc:alice@example.com"},
					{Kind: rbacv1.GroupKind, APIGroup: rbacv1.GroupName, Name: "platform-team"},
				},
				RoleRef: rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "ClusterRole", Name: "moonrake-editor"},
			},
			&rbacv1.RoleBinding{
				ObjectMeta: metav1.ObjectMeta{Namespace: envNS, Name: "rb-admins"},
				Subjects: []rbacv1.Subject{
					// Duplicate of alice from rb-editors.
					{Kind: rbacv1.UserKind, APIGroup: rbacv1.GroupName, Name: "oidc:alice@example.com"},
					{Kind: rbacv1.ServiceAccountKind, Namespace: "ci", Name: "deploy"},
					{Kind: rbacv1.UserKind, APIGroup: rbacv1.GroupName, Name: "oidc:bob@example.com"},
					{Kind: rbacv1.UserKind, APIGroup: "custom.example.com", Name: "oidc:bob@example.com"},
				},
				RoleRef: rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "ClusterRole", Name: "moonrake-admin"},
			},
			// Non-editor/admin binding should be ignored.
			&rbacv1.RoleBinding{
				ObjectMeta: metav1.ObjectMeta{Namespace: envNS, Name: "rb-viewer"},
				Subjects:   []rbacv1.Subject{{Kind: rbacv1.UserKind, APIGroup: rbacv1.GroupName, Name: "oidc:viewer@example.com"}},
				RoleRef:    rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "ClusterRole", Name: "moonrake-viewer"},
			},
			// Managed binding should be ignored.
			&rbacv1.RoleBinding{
				ObjectMeta: metav1.ObjectMeta{
					Namespace: envNS,
					Name:      "rb-managed",
					Labels:    map[string]string{v1alpha1.LabelManagedBy: v1alpha1.ManagedByValue},
				},
				Subjects: []rbacv1.Subject{{Kind: rbacv1.UserKind, APIGroup: rbacv1.GroupName, Name: "oidc:managed@example.com"}},
				RoleRef:  rbacv1.RoleRef{APIGroup: rbacv1.GroupName, Kind: "ClusterRole", Name: "moonrake-admin"},
			},
		}
	}

	wantSubjects := []rbacv1.Subject{
		{Kind: rbacv1.GroupKind, APIGroup: rbacv1.GroupName, Name: "platform-team"},
		{Kind: rbacv1.ServiceAccountKind, Namespace: "ci", Name: "deploy"},
		{Kind: rbacv1.ServiceAccountKind, Namespace: "ops", Name: "deploy"},
		{Kind: rbacv1.UserKind, APIGroup: rbacv1.GroupName, Name: "oidc:alice@example.com"},
		{Kind: rbacv1.UserKind, APIGroup: "custom.example.com", Name: "oidc:bob@example.com"},
		{Kind: rbacv1.UserKind, APIGroup: rbacv1.GroupName, Name: "oidc:bob@example.com"},
		{Kind: rbacv1.UserKind, APIGroup: rbacv1.GroupName, Name: "oidc:zoe@example.com"},
	}

	envNameByNS := map[string]string{envNS: "staging"}
	grantKey := client.ObjectKey{Namespace: "proj", Name: envEditorGrantPrefix + "staging"}

	t.Run("same subject order regardless of initial list order", func(t *testing.T) {
		t.Parallel()
		for _, reverse := range []bool{false, true} {
			c := newEnvEditorGrantTestClient(t, makeFixtures()...)
			c.reverseRoleBindings = reverse
			r := &AccessReconciler{Client: c}

			if err := r.syncEnvEditorGrants(t.Context(), "proj", "proj", envNameByNS); err != nil {
				t.Fatalf("syncEnvEditorGrants(reverse=%v): %v", reverse, err)
			}

			var got rbacv1.RoleBinding
			if err := c.Get(t.Context(), grantKey, &got); err != nil {
				t.Fatalf("get grant binding(reverse=%v): %v", reverse, err)
			}
			if !slices.Equal(got.Subjects, wantSubjects) {
				t.Fatalf("reverse=%v: got subjects %+v, want %+v", reverse, got.Subjects, wantSubjects)
			}
		}
	})

	t.Run("second reconcile with flipped list order does not update binding", func(t *testing.T) {
		t.Parallel()
		c := newEnvEditorGrantTestClient(t, makeFixtures()...)
		r := &AccessReconciler{Client: c}

		if err := r.syncEnvEditorGrants(t.Context(), "proj", "proj", envNameByNS); err != nil {
			t.Fatalf("first syncEnvEditorGrants: %v", err)
		}

		var first rbacv1.RoleBinding
		if err := c.Get(t.Context(), grantKey, &first); err != nil {
			t.Fatalf("get grant binding after first sync: %v", err)
		}
		if first.ResourceVersion == "" {
			t.Fatal("expected non-empty ResourceVersion after create")
		}
		if !slices.Equal(first.Subjects, wantSubjects) {
			t.Fatalf("first sync subjects = %+v, want %+v", first.Subjects, wantSubjects)
		}

		// Flip RoleBinding list order to simulate non-deterministic informer cache iteration.
		c.reverseRoleBindings = true
		if err := r.syncEnvEditorGrants(t.Context(), "proj", "proj", envNameByNS); err != nil {
			t.Fatalf("second syncEnvEditorGrants: %v", err)
		}

		var second rbacv1.RoleBinding
		if err := c.Get(t.Context(), grantKey, &second); err != nil {
			t.Fatalf("get grant binding after second sync: %v", err)
		}
		if second.ResourceVersion != first.ResourceVersion {
			t.Fatalf("ResourceVersion changed across idempotent reconcile: %s -> %s", first.ResourceVersion, second.ResourceVersion)
		}
		if c.updateCount != 0 {
			t.Fatalf("expected 0 updates on second reconcile, got %d", c.updateCount)
		}
		if !slices.Equal(second.Subjects, wantSubjects) {
			t.Fatalf("second sync subjects = %+v, want %+v", second.Subjects, wantSubjects)
		}
	})
}
