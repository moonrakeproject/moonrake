package crd_test

import (
	"context"
	"encoding/json"
	"errors"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	k8serrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/types"
	k8sfake "k8s.io/client-go/kubernetes/fake"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/client/interceptor"

	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
	"github.com/moonrakeproject/moonrake/state/crd"
	v1alpha1 "github.com/moonrakeproject/moonrake/state/crd/api/v1alpha1"
)

func TestChangesetStoreCRUDAndSecrets(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	// Wrap fake client so newly created Changesets receive a deterministic UID
	// (matching real apiserver behavior for OwnerReferences).
	baseClient := newTestFakeClient()
	cl := interceptor.NewClient(baseClient, interceptor.Funcs{
		Create: func(ctx context.Context, c client.WithWatch, obj client.Object, opts ...client.CreateOption) error {
			if cs, ok := obj.(*v1alpha1.Changeset); ok && cs.UID == "" {
				cs.UID = types.UID("cs-uid-12345")
			}
			return c.Create(ctx, obj, opts...)
		},
	})
	store := crd.NewStore(crd.Options{
		Discovery:         cl,
		Clientset:         k8sfake.NewClientset(),
		OperatorNamespace: "moonrake",
	})

	// Missing changeset returns ErrNotFound; missing companion secret returns empty map.
	if _, err := store.Changesets().Get(ctx, "acme", "staging"); !errors.Is(err, driver.ErrNotFound) {
		t.Fatalf("Get missing = %v, want ErrNotFound", err)
	}
	staged, err := store.Changesets().GetStagedSecrets(ctx, "acme", "staging")
	if err != nil || len(staged) != 0 {
		t.Fatalf("GetStagedSecrets missing = %v, err=%v; want empty map", staged, err)
	}

	// Create pending Changeset with a staged component change and companion Secret.
	now := time.Now().UTC().Truncate(time.Second)
	created, err := store.Changesets().Upsert(ctx, spec.Changeset{
		Name:        "ignored-name", // must be forced to "pending"
		Project:     "acme",
		Environment: "staging",
		Changes: []spec.StagedChange{
			{
				Kind:      spec.StagedKindComponent,
				Name:      "api",
				Operation: spec.StagedChangeCreate,
				Patch:     json.RawMessage(`{"port":8080}`),
				Actor:     "alice",
				UpdatedAt: now,
			},
			{
				Kind:      spec.StagedKindSecret,
				Name:      "API_KEY",
				Operation: spec.StagedChangeCreate,
				SecretRef: v1alpha1.ChangesetSealedSecretsConfigMap,
				Actor:     "alice",
				UpdatedAt: now,
			},
		},
	}, map[string]string{
		"env:API_KEY":      "v1:k1:ct-1",
		"instance:api:TOK": "v1:k1:ct-2",
	})
	if err != nil {
		t.Fatalf("Upsert create: %v", err)
	}
	if created.Name != v1alpha1.ChangesetPendingName || created.ResourceVersion == "" || len(created.Changes) != 2 {
		t.Fatalf("unexpected created changeset: %+v", created)
	}

	// Verify companion sealed ConfigMap labels and OwnerReference.
	var compCM corev1.ConfigMap
	if err := cl.Get(ctx, client.ObjectKey{Namespace: "acme-staging", Name: v1alpha1.ChangesetSealedSecretsConfigMap}, &compCM); err != nil {
		t.Fatalf("get companion configmap: %v", err)
	}
	if compCM.Labels[crd.LabelSecretType] != v1alpha1.SecretTypeChangeset {
		t.Fatalf("companion configmap labels = %+v, want %s=%s", compCM.Labels, crd.LabelSecretType, v1alpha1.SecretTypeChangeset)
	}
	if len(compCM.OwnerReferences) != 1 {
		t.Fatalf("expected 1 OwnerReference, got %+v", compCM.OwnerReferences)
	}
	ref := compCM.OwnerReferences[0]
	if ref.APIVersion != v1alpha1.GroupVersion.String() ||
		ref.Kind != "Changeset" ||
		ref.Name != v1alpha1.ChangesetPendingName ||
		ref.UID != types.UID("cs-uid-12345") ||
		ref.Controller == nil || !*ref.Controller ||
		ref.BlockOwnerDeletion == nil || !*ref.BlockOwnerDeletion {
		t.Fatalf("unexpected OwnerReference: %+v", ref)
	}

	// Companion ConfigMap must not leak into live Secrets.ListKeys.
	listedKeys, err := store.Secrets().ListKeys(ctx, driver.EnvSecretScope("acme", "staging"))
	if err != nil {
		t.Fatalf("Secrets.ListKeys: %v", err)
	}
	if len(listedKeys) != 0 {
		t.Fatalf("companion configmap leaked into Secrets.ListKeys: %+v", listedKeys)
	}

	// GetStagedSecrets reads companion sealed ConfigMap contents.
	staged, err = store.Changesets().GetStagedSecrets(ctx, "acme", "staging")
	if err != nil {
		t.Fatalf("GetStagedSecrets: %v", err)
	}
	if staged["env:API_KEY"] != "v1:k1:ct-1" || staged["instance:api:TOK"] != "v1:k1:ct-2" {
		t.Fatalf("unexpected staged secrets: %+v", staged)
	}

	// Upsert with stagedSecrets == nil leaves existing companion Secret untouched.
	updated, err := store.Changesets().Upsert(ctx, spec.Changeset{
		Project:         "acme",
		Environment:     "staging",
		ResourceVersion: created.ResourceVersion,
		Changes: []spec.StagedChange{
			{
				Kind:      spec.StagedKindComponent,
				Name:      "api",
				Operation: spec.StagedChangeUpdate,
				Patch:     json.RawMessage(`{"port":9090}`),
				Actor:     "bob",
				UpdatedAt: now.Add(time.Second),
			},
		},
	}, nil)
	if err != nil {
		t.Fatalf("Upsert with nil stagedSecrets: %v", err)
	}
	if updated.ResourceVersion == created.ResourceVersion {
		t.Fatalf("expected ResourceVersion to advance on update, stayed %q", updated.ResourceVersion)
	}
	stagedAfterNil, err := store.Changesets().GetStagedSecrets(ctx, "acme", "staging")
	if err != nil || stagedAfterNil["env:API_KEY"] != "v1:k1:ct-1" || stagedAfterNil["instance:api:TOK"] != "v1:k1:ct-2" {
		t.Fatalf("nil stagedSecrets modified companion configmap: %+v, err=%v", stagedAfterNil, err)
	}

	// Optimistic concurrency: stale ResourceVersion must return ErrConflict.
	if _, err := store.Changesets().Upsert(ctx, spec.Changeset{
		Project:         "acme",
		Environment:     "staging",
		ResourceVersion: created.ResourceVersion, // stale!
		Changes:         updated.Changes,
	}, nil); !errors.Is(err, driver.ErrConflict) {
		t.Fatalf("stale RV Upsert = %v, want ErrConflict", err)
	}

	// Syncing stagedSecrets with fewer keys removes omitted keys.
	updated2, err := store.Changesets().Upsert(ctx, spec.Changeset{
		Project:         "acme",
		Environment:     "staging",
		ResourceVersion: updated.ResourceVersion,
		Changes:         updated.Changes,
	}, map[string]string{
		"env:API_KEY": "v1:k1:ct-3",
	})
	if err != nil {
		t.Fatalf("Upsert sync subset secrets: %v", err)
	}
	stagedSubset, err := store.Changesets().GetStagedSecrets(ctx, "acme", "staging")
	if err != nil || len(stagedSubset) != 1 || stagedSubset["env:API_KEY"] != "v1:k1:ct-3" {
		t.Fatalf("expected only env:API_KEY after sync, got %+v, err=%v", stagedSubset, err)
	}

	// Syncing stagedSecrets with empty map deletes the companion ConfigMap.
	updated3, err := store.Changesets().Upsert(ctx, spec.Changeset{
		Project:         "acme",
		Environment:     "staging",
		ResourceVersion: updated2.ResourceVersion,
		Changes:         updated2.Changes,
	}, map[string]string{})
	if err != nil {
		t.Fatalf("Upsert empty stagedSecrets: %v", err)
	}
	if err := cl.Get(ctx, client.ObjectKey{Namespace: "acme-staging", Name: v1alpha1.ChangesetSealedSecretsConfigMap}, &compCM); !k8serrors.IsNotFound(err) {
		t.Fatalf("expected companion configmap to be deleted, got err=%v", err)
	}

	// Re-create companion configmap then test Delete removes both ConfigMap and Changeset.
	if _, err := store.Changesets().Upsert(ctx, spec.Changeset{
		Project:         "acme",
		Environment:     "staging",
		ResourceVersion: updated3.ResourceVersion,
		Changes:         updated3.Changes,
	}, map[string]string{
		"env:K": "v1:k1:ct-4",
	}); err != nil {
		t.Fatalf("Upsert recreate secret: %v", err)
	}
	if err := store.Changesets().Delete(ctx, "acme", "staging"); err != nil {
		t.Fatalf("Delete: %v", err)
	}
	if _, err := store.Changesets().Get(ctx, "acme", "staging"); !errors.Is(err, driver.ErrNotFound) {
		t.Fatalf("Get after Delete = %v, want ErrNotFound", err)
	}
	if err := cl.Get(ctx, client.ObjectKey{Namespace: "acme-staging", Name: v1alpha1.ChangesetSealedSecretsConfigMap}, &compCM); !k8serrors.IsNotFound(err) {
		t.Fatalf("expected companion configmap deleted by Delete, got err=%v", err)
	}
	if err := store.Changesets().Delete(ctx, "acme", "staging"); !errors.Is(err, driver.ErrNotFound) {
		t.Fatalf("second Delete = %v, want ErrNotFound", err)
	}
	// Stale ResourceVersion after deletion must return ErrConflict.
	if _, err := store.Changesets().Upsert(ctx, spec.Changeset{
		Project:         "acme",
		Environment:     "staging",
		ResourceVersion: updated3.ResourceVersion,
	}, nil); !errors.Is(err, driver.ErrConflict) {
		t.Fatalf("Upsert with stale RV after delete = %v, want ErrConflict", err)
	}
}

func TestChangesetStoreWatchAndUserClientRouting(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	saClient := newTestFakeClient()
	userClient := newTestFakeClient()
	var userCalls int
	users := crd.UserClientFunc(func(_ context.Context, id spec.Identity) (*crd.UserClient, error) {
		userCalls++
		if id.User == "blocked" {
			return nil, crd.ErrTokenForwardingRequiresSSO
		}
		return &crd.UserClient{Client: userClient}, nil
	})

	store := crd.NewStore(crd.Options{
		Discovery: saClient,
		Users:     users,
	})

	aliceCtx := spec.WithIdentity(ctx, spec.Identity{User: "alice", Groups: []string{"devs"}, Method: "oidc"})
	watchCtx, cancel := context.WithCancel(aliceCtx)
	defer cancel()

	ch, err := store.Changesets().Watch(watchCtx, "acme", "staging")
	if err != nil {
		t.Fatalf("Watch: %v", err)
	}

	created, err := store.Changesets().Upsert(aliceCtx, spec.Changeset{
		Project:     "acme",
		Environment: "staging",
		Changes: []spec.StagedChange{{
			Kind:      spec.StagedKindEnvironment,
			Name:      "staging",
			Operation: spec.StagedChangeUpdate,
			Patch:     json.RawMessage(`{"variables":[]}`),
			Actor:     "alice",
		}},
	}, map[string]string{"env:K": "v1:k1:ct"})
	if err != nil {
		t.Fatalf("Upsert: %v", err)
	}

	expectEvent := func(wantType driver.WatchEventType) spec.Changeset {
		t.Helper()
		select {
		case ev := <-ch:
			if ev.Type != wantType {
				t.Fatalf("watch event type = %q, want %q", ev.Type, wantType)
			}
			return ev.Object
		case <-time.After(2 * time.Second):
			t.Fatalf("timed out waiting for watch event %q", wantType)
			return spec.Changeset{}
		}
	}

	added := expectEvent(driver.WatchAdded)
	if added.Name != v1alpha1.ChangesetPendingName || len(added.Changes) != 1 {
		t.Fatalf("unexpected ADDED object: %+v", added)
	}

	// Verify Get & GetStagedSecrets route through userClient (nothing on saClient).
	if got, err := store.Changesets().Get(aliceCtx, "acme", "staging"); err != nil || got.Name != v1alpha1.ChangesetPendingName {
		t.Fatalf("Get via userClient = %+v, err=%v", got, err)
	}
	if sec, err := store.Changesets().GetStagedSecrets(aliceCtx, "acme", "staging"); err != nil || sec["env:K"] != "v1:k1:ct" {
		t.Fatalf("GetStagedSecrets via userClient = %+v, err=%v", sec, err)
	}
	var saObj v1alpha1.Changeset
	if err := saClient.Get(ctx, client.ObjectKey{Namespace: "acme-staging", Name: v1alpha1.ChangesetPendingName}, &saObj); !k8serrors.IsNotFound(err) {
		t.Fatalf("expected saClient to remain untouched, got err=%v", err)
	}

	// Modify -> WatchModified.
	if _, err := store.Changesets().Upsert(aliceCtx, spec.Changeset{
		Project:         "acme",
		Environment:     "staging",
		ResourceVersion: created.ResourceVersion,
		Changes: []spec.StagedChange{{
			Kind:      spec.StagedKindInstance,
			Name:      "api",
			Operation: spec.StagedChangeUpdate,
			Actor:     "alice",
		}},
	}, nil); err != nil {
		t.Fatalf("Upsert modify: %v", err)
	}
	modified := expectEvent(driver.WatchModified)
	if len(modified.Changes) != 1 || modified.Changes[0].Kind != spec.StagedKindInstance {
		t.Fatalf("unexpected MODIFIED object: %+v", modified)
	}

	// Delete -> WatchDeleted.
	if err := store.Changesets().Delete(aliceCtx, "acme", "staging"); err != nil {
		t.Fatalf("Delete: %v", err)
	}
	expectEvent(driver.WatchDeleted)

	// Blocked identity must never fall back to SA client.
	blockedCtx := spec.WithIdentity(ctx, spec.Identity{User: "blocked"})
	if _, err := store.Changesets().Get(blockedCtx, "acme", "staging"); !errors.Is(err, driver.ErrForbidden) {
		t.Fatalf("blocked Get = %v, want ErrForbidden", err)
	}
	if userCalls < 6 {
		t.Fatalf("expected all operations to invoke userClient, got %d calls", userCalls)
	}
}
