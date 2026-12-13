package crd_test

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	k8serrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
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
				Name:      "app-secrets",
				Operation: spec.StagedChangeCreate,
				Patch:     json.RawMessage(`{"keys":["API_KEY","DB_PASS"]}`),
				SecretRef: v1alpha1.ChangesetSecretsName,
				Actor:     "alice",
				UpdatedAt: now,
			},
		},
	}, map[string]map[string]string{
		"app-secrets": {"API_KEY": "secret-1", "DB_PASS": "pw-1"},
		"extra-sec":   {"TOKEN": "tok-1"},
	})
	if err != nil {
		t.Fatalf("Upsert create: %v", err)
	}
	if created.Name != v1alpha1.ChangesetPendingName || created.ResourceVersion == "" || len(created.Changes) != 2 {
		t.Fatalf("unexpected created changeset: %+v", created)
	}

	// Verify companion Secret labels and OwnerReference.
	var compSec corev1.Secret
	if err := cl.Get(ctx, client.ObjectKey{Namespace: "acme-staging", Name: v1alpha1.ChangesetSecretsName}, &compSec); err != nil {
		t.Fatalf("get companion secret: %v", err)
	}
	if compSec.Labels[crd.LabelSecretType] != v1alpha1.SecretTypeChangeset {
		t.Fatalf("companion secret labels = %+v, want %s=%s", compSec.Labels, crd.LabelSecretType, v1alpha1.SecretTypeChangeset)
	}
	if len(compSec.OwnerReferences) != 1 {
		t.Fatalf("expected 1 OwnerReference, got %+v", compSec.OwnerReferences)
	}
	ref := compSec.OwnerReferences[0]
	if ref.APIVersion != v1alpha1.GroupVersion.String() ||
		ref.Kind != "Changeset" ||
		ref.Name != v1alpha1.ChangesetPendingName ||
		ref.UID != types.UID("cs-uid-12345") ||
		ref.Controller == nil || !*ref.Controller ||
		ref.BlockOwnerDeletion == nil || !*ref.BlockOwnerDeletion {
		t.Fatalf("unexpected OwnerReference: %+v", ref)
	}

	// Companion Secret must be hidden from Secrets().List/Get/Delete and blocked on Secrets().Upsert.
	listedSecrets, err := store.Secrets().List(ctx, "acme", "staging")
	if err != nil {
		t.Fatalf("Secrets.List: %v", err)
	}
	if len(listedSecrets) != 0 {
		t.Fatalf("companion secret leaked into Secrets.List: %+v", listedSecrets)
	}
	if _, err := store.Secrets().Get(ctx, "acme", "staging", v1alpha1.ChangesetSecretsName); !errors.Is(err, driver.ErrForbidden) {
		t.Fatalf("Secrets.Get companion secret = %v, want ErrForbidden", err)
	}
	if err := store.Secrets().Delete(ctx, "acme", "staging", v1alpha1.ChangesetSecretsName); !errors.Is(err, driver.ErrForbidden) {
		t.Fatalf("Secrets.Delete companion secret = %v, want ErrForbidden", err)
	}
	if _, err := store.Secrets().Upsert(ctx, spec.Secret{
		Name:        v1alpha1.ChangesetSecretsName,
		Project:     "acme",
		Environment: "staging",
		Data:        map[string][]byte{"k": []byte("v")},
	}); !errors.Is(err, driver.ErrInvalid) {
		t.Fatalf("Secrets.Upsert companion secret name = %v, want ErrInvalid", err)
	}

	// GetStagedSecrets decodes companion Secret contents.
	staged, err = store.Changesets().GetStagedSecrets(ctx, "acme", "staging")
	if err != nil {
		t.Fatalf("GetStagedSecrets: %v", err)
	}
	if staged["app-secrets"]["API_KEY"] != "secret-1" || staged["extra-sec"]["TOKEN"] != "tok-1" {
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
	if err != nil || stagedAfterNil["app-secrets"]["API_KEY"] != "secret-1" || stagedAfterNil["extra-sec"]["TOKEN"] != "tok-1" {
		t.Fatalf("nil stagedSecrets modified companion secret: %+v, err=%v", stagedAfterNil, err)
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
	}, map[string]map[string]string{
		"app-secrets": {"API_KEY": "secret-2"},
	})
	if err != nil {
		t.Fatalf("Upsert sync subset secrets: %v", err)
	}
	stagedSubset, err := store.Changesets().GetStagedSecrets(ctx, "acme", "staging")
	if err != nil || len(stagedSubset) != 1 || stagedSubset["app-secrets"]["API_KEY"] != "secret-2" {
		t.Fatalf("expected only app-secrets after sync, got %+v, err=%v", stagedSubset, err)
	}

	// Syncing stagedSecrets with empty map deletes the companion Secret.
	updated3, err := store.Changesets().Upsert(ctx, spec.Changeset{
		Project:         "acme",
		Environment:     "staging",
		ResourceVersion: updated2.ResourceVersion,
		Changes:         updated2.Changes,
	}, map[string]map[string]string{})
	if err != nil {
		t.Fatalf("Upsert empty stagedSecrets: %v", err)
	}
	if err := cl.Get(ctx, client.ObjectKey{Namespace: "acme-staging", Name: v1alpha1.ChangesetSecretsName}, &compSec); !k8serrors.IsNotFound(err) {
		t.Fatalf("expected companion secret to be deleted, got err=%v", err)
	}

	// Re-create companion secret then test Delete removes both Secret and Changeset.
	if _, err := store.Changesets().Upsert(ctx, spec.Changeset{
		Project:         "acme",
		Environment:     "staging",
		ResourceVersion: updated3.ResourceVersion,
		Changes:         updated3.Changes,
	}, map[string]map[string]string{
		"app-secrets": {"K": "V"},
	}); err != nil {
		t.Fatalf("Upsert recreate secret: %v", err)
	}
	if err := store.Changesets().Delete(ctx, "acme", "staging"); err != nil {
		t.Fatalf("Delete: %v", err)
	}
	if _, err := store.Changesets().Get(ctx, "acme", "staging"); !errors.Is(err, driver.ErrNotFound) {
		t.Fatalf("Get after Delete = %v, want ErrNotFound", err)
	}
	if err := cl.Get(ctx, client.ObjectKey{Namespace: "acme-staging", Name: v1alpha1.ChangesetSecretsName}, &compSec); !k8serrors.IsNotFound(err) {
		t.Fatalf("expected companion secret deleted by Delete, got err=%v", err)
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
	}, map[string]map[string]string{"s1": {"k": "v"}})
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
	if sec, err := store.Changesets().GetStagedSecrets(aliceCtx, "acme", "staging"); err != nil || sec["s1"]["k"] != "v" {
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

func TestChangesetStoreDeleteOrderingAndFailureHandling(t *testing.T) {
	t.Parallel()

	t.Run("deletes changeset before companion secret", func(t *testing.T) {
		t.Parallel()
		ctx := t.Context()

		var deleteOrder []string
		cl := interceptor.NewClient(newTestFakeClient(), interceptor.Funcs{
			Delete: func(ctx context.Context, c client.WithWatch, obj client.Object, opts ...client.DeleteOption) error {
				switch obj.(type) {
				case *v1alpha1.Changeset:
					deleteOrder = append(deleteOrder, "changeset")
				case *corev1.Secret:
					deleteOrder = append(deleteOrder, "secret")
				}
				return c.Delete(ctx, obj, opts...)
			},
		})
		store := crd.NewStore(crd.Options{Discovery: cl})

		if _, err := store.Changesets().Upsert(ctx, spec.Changeset{
			Project:     "acme",
			Environment: "staging",
			Changes: []spec.StagedChange{{
				Kind:      spec.StagedKindSecret,
				Name:      "app-secrets",
				Operation: spec.StagedChangeCreate,
				SecretRef: v1alpha1.ChangesetSecretsName,
			}},
		}, map[string]map[string]string{
			"app-secrets": {"API_KEY": "secret-1"},
		}); err != nil {
			t.Fatalf("Upsert: %v", err)
		}

		if err := store.Changesets().Delete(ctx, "acme", "staging"); err != nil {
			t.Fatalf("Delete: %v", err)
		}
		wantOrder := []string{"changeset", "secret"}
		if !slices.Equal(deleteOrder, wantOrder) {
			t.Fatalf("delete order = %v, want %v", deleteOrder, wantOrder)
		}
		if _, err := store.Changesets().Get(ctx, "acme", "staging"); !errors.Is(err, driver.ErrNotFound) {
			t.Fatalf("Get after Delete = %v, want ErrNotFound", err)
		}
		var sec corev1.Secret
		if err := cl.Get(ctx, client.ObjectKey{Namespace: "acme-staging", Name: v1alpha1.ChangesetSecretsName}, &sec); !k8serrors.IsNotFound(err) {
			t.Fatalf("companion secret after Delete = %v, want NotFound", err)
		}
	})

	t.Run("changeset delete failure preserves companion secret", func(t *testing.T) {
		t.Parallel()
		ctx := t.Context()

		var secretDeleteCalled bool
		cl := interceptor.NewClient(newTestFakeClient(), interceptor.Funcs{
			Delete: func(ctx context.Context, c client.WithWatch, obj client.Object, opts ...client.DeleteOption) error {
				switch obj.(type) {
				case *v1alpha1.Changeset:
					return k8serrors.NewForbidden(
						schema.GroupResource{Group: v1alpha1.GroupVersion.Group, Resource: "changesets"},
						v1alpha1.ChangesetPendingName,
						errors.New("cannot delete changesets"),
					)
				case *corev1.Secret:
					secretDeleteCalled = true
				}
				return c.Delete(ctx, obj, opts...)
			},
		})
		store := crd.NewStore(crd.Options{Discovery: cl})

		if _, err := store.Changesets().Upsert(ctx, spec.Changeset{
			Project:     "acme",
			Environment: "staging",
			Changes: []spec.StagedChange{{
				Kind:      spec.StagedKindSecret,
				Name:      "app-secrets",
				Operation: spec.StagedChangeCreate,
				SecretRef: v1alpha1.ChangesetSecretsName,
			}},
		}, map[string]map[string]string{
			"app-secrets": {"API_KEY": "secret-1"},
		}); err != nil {
			t.Fatalf("Upsert: %v", err)
		}

		if err := store.Changesets().Delete(ctx, "acme", "staging"); !errors.Is(err, driver.ErrForbidden) {
			t.Fatalf("Delete = %v, want ErrForbidden", err)
		}
		if secretDeleteCalled {
			t.Fatalf("companion secret delete must not be attempted when changeset delete fails")
		}
		if _, err := store.Changesets().Get(ctx, "acme", "staging"); err != nil {
			t.Fatalf("changeset should still exist: %v", err)
		}
		staged, err := store.Changesets().GetStagedSecrets(ctx, "acme", "staging")
		if err != nil || staged["app-secrets"]["API_KEY"] != "secret-1" {
			t.Fatalf("companion secret should remain intact, got %+v, err=%v", staged, err)
		}
	})

	t.Run("changeset missing returns ErrNotFound without deleting secret", func(t *testing.T) {
		t.Parallel()
		ctx := t.Context()

		var secretDeleteCalled bool
		baseClient := newTestFakeClient()
		orphanSec := &corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{
				Namespace: "acme-staging",
				Name:      v1alpha1.ChangesetSecretsName,
				Labels:    map[string]string{crd.LabelSecretType: v1alpha1.SecretTypeChangeset},
			},
			Data: map[string][]byte{"app-secrets": []byte(`{"K":"V"}`)},
		}
		if err := baseClient.Create(ctx, orphanSec); err != nil {
			t.Fatalf("seed secret: %v", err)
		}
		cl := interceptor.NewClient(baseClient, interceptor.Funcs{
			Delete: func(ctx context.Context, c client.WithWatch, obj client.Object, opts ...client.DeleteOption) error {
				if _, ok := obj.(*corev1.Secret); ok {
					secretDeleteCalled = true
				}
				return c.Delete(ctx, obj, opts...)
			},
		})
		store := crd.NewStore(crd.Options{Discovery: cl})

		if err := store.Changesets().Delete(ctx, "acme", "staging"); !errors.Is(err, driver.ErrNotFound) {
			t.Fatalf("Delete missing changeset = %v, want ErrNotFound", err)
		}
		if secretDeleteCalled {
			t.Fatalf("secret delete should not be called when changeset delete fails with NotFound")
		}
	})

	t.Run("secret missing or forbidden after changeset delete returns nil", func(t *testing.T) {
		t.Parallel()
		ctx := t.Context()

		// Missing companion Secret.
		storeMissing := crd.NewStore(crd.Options{Discovery: newTestFakeClient()})
		if _, err := storeMissing.Changesets().Upsert(ctx, spec.Changeset{
			Project:     "acme",
			Environment: "staging",
			Changes: []spec.StagedChange{{
				Kind:      spec.StagedKindComponent,
				Name:      "api",
				Operation: spec.StagedChangeCreate,
			}},
		}, nil); err != nil {
			t.Fatalf("Upsert: %v", err)
		}
		if err := storeMissing.Changesets().Delete(ctx, "acme", "staging"); err != nil {
			t.Fatalf("Delete with missing secret = %v, want nil", err)
		}

		// Forbidden companion Secret delete (OwnerReference GC cleans it up).
		clForbidden := interceptor.NewClient(newTestFakeClient(), interceptor.Funcs{
			Delete: func(ctx context.Context, c client.WithWatch, obj client.Object, opts ...client.DeleteOption) error {
				if _, ok := obj.(*corev1.Secret); ok {
					return k8serrors.NewForbidden(
						schema.GroupResource{Resource: "secrets"},
						v1alpha1.ChangesetSecretsName,
						errors.New("cannot delete secrets"),
					)
				}
				return c.Delete(ctx, obj, opts...)
			},
		})
		storeForbidden := crd.NewStore(crd.Options{Discovery: clForbidden})
		if _, err := storeForbidden.Changesets().Upsert(ctx, spec.Changeset{
			Project:     "acme",
			Environment: "staging",
			Changes: []spec.StagedChange{{
				Kind:      spec.StagedKindSecret,
				Name:      "app-secrets",
				Operation: spec.StagedChangeCreate,
				SecretRef: v1alpha1.ChangesetSecretsName,
			}},
		}, map[string]map[string]string{
			"app-secrets": {"K": "V"},
		}); err != nil {
			t.Fatalf("Upsert: %v", err)
		}
		if err := storeForbidden.Changesets().Delete(ctx, "acme", "staging"); err != nil {
			t.Fatalf("Delete with forbidden secret = %v, want nil", err)
		}
		if _, err := storeForbidden.Changesets().Get(ctx, "acme", "staging"); !errors.Is(err, driver.ErrNotFound) {
			t.Fatalf("changeset should be deleted, got err=%v", err)
		}
	})

	t.Run("unexpected secret delete error returns mapped error", func(t *testing.T) {
		t.Parallel()
		ctx := t.Context()

		cl := interceptor.NewClient(newTestFakeClient(), interceptor.Funcs{
			Delete: func(ctx context.Context, c client.WithWatch, obj client.Object, opts ...client.DeleteOption) error {
				if _, ok := obj.(*corev1.Secret); ok {
					return k8serrors.NewInternalError(errors.New("apiserver secret delete failure"))
				}
				return c.Delete(ctx, obj, opts...)
			},
		})
		store := crd.NewStore(crd.Options{Discovery: cl})

		if _, err := store.Changesets().Upsert(ctx, spec.Changeset{
			Project:     "acme",
			Environment: "staging",
			Changes: []spec.StagedChange{{
				Kind:      spec.StagedKindSecret,
				Name:      "app-secrets",
				Operation: spec.StagedChangeCreate,
				SecretRef: v1alpha1.ChangesetSecretsName,
			}},
		}, map[string]map[string]string{
			"app-secrets": {"K": "V"},
		}); err != nil {
			t.Fatalf("Upsert: %v", err)
		}

		err := store.Changesets().Delete(ctx, "acme", "staging")
		if err == nil || !strings.Contains(err.Error(), "apiserver secret delete failure") {
			t.Fatalf("Delete = %v, want internal error", err)
		}
		if _, err := store.Changesets().Get(ctx, "acme", "staging"); !errors.Is(err, driver.ErrNotFound) {
			t.Fatalf("changeset should already be deleted, got err=%v", err)
		}
	})
}

func TestChangesetStoreUpsertRollbackOnSecretSyncFailure(t *testing.T) {
	t.Parallel()

	t.Run("initial create rolls back changeset when secret create fails", func(t *testing.T) {
		t.Parallel()
		ctx := t.Context()

		cl := interceptor.NewClient(newTestFakeClient(), interceptor.Funcs{
			Create: func(ctx context.Context, c client.WithWatch, obj client.Object, opts ...client.CreateOption) error {
				if cs, ok := obj.(*v1alpha1.Changeset); ok && cs.UID == "" {
					cs.UID = types.UID("cs-uid-create-fail")
				}
				if _, ok := obj.(*corev1.Secret); ok {
					return k8serrors.NewForbidden(
						schema.GroupResource{Resource: "secrets"},
						v1alpha1.ChangesetSecretsName,
						errors.New("cannot create secrets"),
					)
				}
				return c.Create(ctx, obj, opts...)
			},
		})
		store := crd.NewStore(crd.Options{Discovery: cl})

		_, err := store.Changesets().Upsert(ctx, spec.Changeset{
			Project:     "acme",
			Environment: "staging",
			Changes: []spec.StagedChange{{
				Kind:      spec.StagedKindSecret,
				Name:      "app-secrets",
				Operation: spec.StagedChangeCreate,
				SecretRef: v1alpha1.ChangesetSecretsName,
			}},
		}, map[string]map[string]string{
			"app-secrets": {"API_KEY": "secret-1"},
		})
		if !errors.Is(err, driver.ErrForbidden) {
			t.Fatalf("Upsert = %v, want ErrForbidden", err)
		}
		if _, err := store.Changesets().Get(ctx, "acme", "staging"); !errors.Is(err, driver.ErrNotFound) {
			t.Fatalf("Changeset/pending should be rolled back (deleted), got err=%v", err)
		}
		var sec corev1.Secret
		if err := cl.Get(ctx, client.ObjectKey{Namespace: "acme-staging", Name: v1alpha1.ChangesetSecretsName}, &sec); !k8serrors.IsNotFound(err) {
			t.Fatalf("companion secret should not exist, got err=%v", err)
		}
	})

	t.Run("update restores previous changeset spec when secret sync fails", func(t *testing.T) {
		t.Parallel()
		ctx := t.Context()

		failSecretUpdate := false
		cl := interceptor.NewClient(newTestFakeClient(), interceptor.Funcs{
			Create: func(ctx context.Context, c client.WithWatch, obj client.Object, opts ...client.CreateOption) error {
				if cs, ok := obj.(*v1alpha1.Changeset); ok && cs.UID == "" {
					cs.UID = types.UID("cs-uid-update-fail")
				}
				return c.Create(ctx, obj, opts...)
			},
			Update: func(ctx context.Context, c client.WithWatch, obj client.Object, opts ...client.UpdateOption) error {
				if failSecretUpdate {
					if _, ok := obj.(*corev1.Secret); ok {
						return k8serrors.NewForbidden(
							schema.GroupResource{Resource: "secrets"},
							v1alpha1.ChangesetSecretsName,
							errors.New("cannot update secrets"),
						)
					}
				}
				return c.Update(ctx, obj, opts...)
			},
		})
		store := crd.NewStore(crd.Options{Discovery: cl})

		initial, err := store.Changesets().Upsert(ctx, spec.Changeset{
			Project:     "acme",
			Environment: "staging",
			Changes: []spec.StagedChange{
				{
					Kind:      spec.StagedKindComponent,
					Name:      "api",
					Operation: spec.StagedChangeCreate,
					Patch:     json.RawMessage(`{"port":8080}`),
					Actor:     "alice",
				},
				{
					Kind:      spec.StagedKindSecret,
					Name:      "s1",
					Operation: spec.StagedChangeCreate,
					SecretRef: v1alpha1.ChangesetSecretsName,
					Actor:     "alice",
				},
			},
		}, map[string]map[string]string{
			"s1": {"K1": "V1"},
		})
		if err != nil {
			t.Fatalf("initial Upsert: %v", err)
		}

		failSecretUpdate = true
		_, err = store.Changesets().Upsert(ctx, spec.Changeset{
			Project:         "acme",
			Environment:     "staging",
			ResourceVersion: initial.ResourceVersion,
			Changes: append(slices.Clone(initial.Changes), spec.StagedChange{
				Kind:      spec.StagedKindSecret,
				Name:      "s2",
				Operation: spec.StagedChangeCreate,
				SecretRef: v1alpha1.ChangesetSecretsName,
				Actor:     "bob",
			}),
		}, map[string]map[string]string{
			"s1": {"K1": "V1"},
			"s2": {"K2": "V2"},
		})
		if !errors.Is(err, driver.ErrForbidden) {
			t.Fatalf("second Upsert = %v, want ErrForbidden", err)
		}

		got, err := store.Changesets().Get(ctx, "acme", "staging")
		if err != nil {
			t.Fatalf("Get after rollback: %v", err)
		}
		if len(got.Changes) != 2 || got.Changes[0].Name != "api" || got.Changes[1].Name != "s1" {
			t.Fatalf("Changeset/pending was not restored to previous changes: %+v", got.Changes)
		}
		staged, err := store.Changesets().GetStagedSecrets(ctx, "acme", "staging")
		if err != nil || len(staged) != 1 || staged["s1"]["K1"] != "V1" {
			t.Fatalf("staged secrets should remain at initial state, got %+v, err=%v", staged, err)
		}
	})

	t.Run("update restores previous changeset when deleting companion secret fails", func(t *testing.T) {
		t.Parallel()
		ctx := t.Context()

		failSecretDelete := false
		cl := interceptor.NewClient(newTestFakeClient(), interceptor.Funcs{
			Delete: func(ctx context.Context, c client.WithWatch, obj client.Object, opts ...client.DeleteOption) error {
				if failSecretDelete {
					if _, ok := obj.(*corev1.Secret); ok {
						return k8serrors.NewInternalError(errors.New("secret delete failed"))
					}
				}
				return c.Delete(ctx, obj, opts...)
			},
		})
		store := crd.NewStore(crd.Options{Discovery: cl})

		initial, err := store.Changesets().Upsert(ctx, spec.Changeset{
			Project:     "acme",
			Environment: "staging",
			Changes: []spec.StagedChange{
				{
					Kind:      spec.StagedKindComponent,
					Name:      "api",
					Operation: spec.StagedChangeCreate,
				},
				{
					Kind:      spec.StagedKindSecret,
					Name:      "s1",
					Operation: spec.StagedChangeCreate,
					SecretRef: v1alpha1.ChangesetSecretsName,
				},
			},
		}, map[string]map[string]string{
			"s1": {"K1": "V1"},
		})
		if err != nil {
			t.Fatalf("initial Upsert: %v", err)
		}

		failSecretDelete = true
		_, err = store.Changesets().Upsert(ctx, spec.Changeset{
			Project:         "acme",
			Environment:     "staging",
			ResourceVersion: initial.ResourceVersion,
			Changes: []spec.StagedChange{{
				Kind:      spec.StagedKindComponent,
				Name:      "api",
				Operation: spec.StagedChangeCreate,
			}},
		}, map[string]map[string]string{})
		if err == nil || !strings.Contains(err.Error(), "secret delete failed") {
			t.Fatalf("Upsert with empty stagedSecrets = %v, want secret delete failed", err)
		}

		got, err := store.Changesets().Get(ctx, "acme", "staging")
		if err != nil {
			t.Fatalf("Get after rollback: %v", err)
		}
		if len(got.Changes) != 2 || got.Changes[1].Name != "s1" {
			t.Fatalf("Changeset/pending should be restored with s1 change, got %+v", got.Changes)
		}
	})

	t.Run("rollback failure preserves primary secret sync error sentinel", func(t *testing.T) {
		t.Parallel()
		ctx := t.Context()

		cl := interceptor.NewClient(newTestFakeClient(), interceptor.Funcs{
			Create: func(ctx context.Context, c client.WithWatch, obj client.Object, opts ...client.CreateOption) error {
				if _, ok := obj.(*corev1.Secret); ok {
					return k8serrors.NewForbidden(
						schema.GroupResource{Resource: "secrets"},
						v1alpha1.ChangesetSecretsName,
						errors.New("cannot create secrets"),
					)
				}
				return c.Create(ctx, obj, opts...)
			},
			Delete: func(ctx context.Context, c client.WithWatch, obj client.Object, opts ...client.DeleteOption) error {
				if _, ok := obj.(*v1alpha1.Changeset); ok {
					return k8serrors.NewConflict(
						schema.GroupResource{Group: v1alpha1.GroupVersion.Group, Resource: "changesets"},
						v1alpha1.ChangesetPendingName,
						errors.New("concurrently modified"),
					)
				}
				return c.Delete(ctx, obj, opts...)
			},
		})
		store := crd.NewStore(crd.Options{Discovery: cl})

		_, err := store.Changesets().Upsert(ctx, spec.Changeset{
			Project:     "acme",
			Environment: "staging",
			Changes: []spec.StagedChange{{
				Kind:      spec.StagedKindSecret,
				Name:      "s1",
				Operation: spec.StagedChangeCreate,
				SecretRef: v1alpha1.ChangesetSecretsName,
			}},
		}, map[string]map[string]string{"s1": {"K": "V"}})
		if !errors.Is(err, driver.ErrForbidden) {
			t.Fatalf("Upsert = %v, want primary sentinel ErrForbidden", err)
		}
		if errors.Is(err, driver.ErrConflict) {
			t.Fatalf("Upsert = %v, rollback conflict must not override primary sentinel", err)
		}
		if !strings.Contains(err.Error(), "rollback failed") {
			t.Fatalf("Upsert = %v, expected rollback failure context in error message", err)
		}
	})

	t.Run("rollback completes when caller context is canceled during secret sync", func(t *testing.T) {
		t.Parallel()
		ctx := t.Context()
		reqCtx, cancel := context.WithCancel(ctx)
		defer cancel()

		cl := interceptor.NewClient(newTestFakeClient(), interceptor.Funcs{
			Create: func(ctx context.Context, c client.WithWatch, obj client.Object, opts ...client.CreateOption) error {
				if _, ok := obj.(*corev1.Secret); ok {
					cancel()
					return context.Canceled
				}
				return c.Create(ctx, obj, opts...)
			},
			Delete: func(ctx context.Context, c client.WithWatch, obj client.Object, opts ...client.DeleteOption) error {
				if err := ctx.Err(); err != nil {
					return err
				}
				return c.Delete(ctx, obj, opts...)
			},
		})
		store := crd.NewStore(crd.Options{Discovery: cl})

		_, err := store.Changesets().Upsert(reqCtx, spec.Changeset{
			Project:     "acme",
			Environment: "staging",
			Changes: []spec.StagedChange{{
				Kind:      spec.StagedKindSecret,
				Name:      "s1",
				Operation: spec.StagedChangeCreate,
				SecretRef: v1alpha1.ChangesetSecretsName,
			}},
		}, map[string]map[string]string{"s1": {"K": "V"}})
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("Upsert = %v, want context.Canceled", err)
		}
		if _, err := store.Changesets().Get(ctx, "acme", "staging"); !errors.Is(err, driver.ErrNotFound) {
			t.Fatalf("Changeset/pending should be rolled back despite canceled caller context, got err=%v", err)
		}
	})
}
