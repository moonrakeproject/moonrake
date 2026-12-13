package crd_test

import (
	"errors"
	"testing"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"sigs.k8s.io/controller-runtime/pkg/client"

	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
	"github.com/moonrakeproject/moonrake/state/crd"
	v1alpha1 "github.com/moonrakeproject/moonrake/state/crd/api/v1alpha1"
)

func TestSecretStoreRejectsEmptyProject(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	cl := newTestFakeClient(
		&corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{
				Namespace: "moonrake",
				Name:      "moonrake-ui-session",
				Labels:    map[string]string{v1alpha1.LabelManagedBy: "moonrake-ui"},
			},
			Type: corev1.SecretTypeOpaque,
			Data: map[string][]byte{"current": []byte("session-key")},
		},
		&corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{
				Namespace: "moonrake",
				Name:      "unlabeled-operator-secret",
			},
			Type: corev1.SecretTypeOpaque,
			Data: map[string][]byte{"token": []byte("secret-value")},
		},
	)
	store := crd.NewStore(crd.Options{
		Discovery:         cl,
		OperatorNamespace: "moonrake",
	})

	for _, tc := range []struct {
		name    string
		project string
		env     string
	}{
		{name: "empty project and empty env", project: "", env: ""},
		{name: "empty project with env", project: "", env: "staging"},
		{name: "whitespace project", project: "   ", env: ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := store.Secrets().Get(ctx, tc.project, tc.env, "unlabeled-operator-secret"); !errors.Is(err, driver.ErrInvalid) {
				t.Fatalf("Get(%q, %q) = %v; want driver.ErrInvalid", tc.project, tc.env, err)
			}
			if _, err := store.Secrets().List(ctx, tc.project, tc.env); !errors.Is(err, driver.ErrInvalid) {
				t.Fatalf("List(%q, %q) = %v; want driver.ErrInvalid", tc.project, tc.env, err)
			}
			if _, err := store.Secrets().Upsert(ctx, spec.Secret{
				Name:        "injected",
				Project:     tc.project,
				Environment: tc.env,
				Data:        map[string][]byte{"k": []byte("v")},
			}); !errors.Is(err, driver.ErrInvalid) {
				t.Fatalf("Upsert(%q, %q) = %v; want driver.ErrInvalid", tc.project, tc.env, err)
			}
			if err := store.Secrets().Delete(ctx, tc.project, tc.env, "unlabeled-operator-secret"); !errors.Is(err, driver.ErrInvalid) {
				t.Fatalf("Delete(%q, %q) = %v; want driver.ErrInvalid", tc.project, tc.env, err)
			}
		})
	}

	// Ensure nothing was created or deleted in operator namespace.
	var sec corev1.Secret
	if err := cl.Get(ctx, client.ObjectKey{Namespace: "moonrake", Name: "unlabeled-operator-secret"}, &sec); err != nil {
		t.Fatalf("operator namespace secret should remain intact: %v", err)
	}
	if err := cl.Get(ctx, client.ObjectKey{Namespace: "moonrake", Name: "injected"}, &sec); err == nil {
		t.Fatalf("unexpected secret created in operator namespace")
	}

	// Project-scoped secrets (non-empty project, empty env) must still work.
	saved, err := store.Secrets().Upsert(ctx, spec.Secret{
		Name:    "webhook-secret",
		Project: "acme",
		Data:    map[string][]byte{"token": []byte("whsec")},
	})
	if err != nil || saved.Name != "webhook-secret" {
		t.Fatalf("Upsert project secret = %+v, err=%v", saved, err)
	}
	got, err := store.Secrets().Get(ctx, "acme", "", "webhook-secret")
	if err != nil || string(got.Data["token"]) != "whsec" {
		t.Fatalf("Get project secret = %+v, err=%v", got, err)
	}
}

func TestSecretStoreProtectsUIManagedSecrets(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	cl := newTestFakeClient(
		&corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{
				Namespace: "acme-staging",
				Name:      "moonrake-ui-session",
				Labels:    map[string]string{v1alpha1.LabelManagedBy: "moonrake-ui"},
			},
			Type: corev1.SecretTypeOpaque,
			Data: map[string][]byte{"current": []byte("session-key")},
		},
		&corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{
				Namespace: "acme-staging",
				Name:      "moonrake-admin",
				Labels:    map[string]string{v1alpha1.LabelManagedBy: "moonrake-ui"},
			},
			Type: corev1.SecretTypeOpaque,
			Data: map[string][]byte{"password": []byte("admin-pass")},
		},
		&corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{
				Namespace: "acme-staging",
				Name:      "user-secret",
			},
			Type: corev1.SecretTypeOpaque,
			Data: map[string][]byte{"key": []byte("val")},
		},
	)
	store := crd.NewStore(crd.Options{
		Discovery:         cl,
		OperatorNamespace: "moonrake",
	})

	list, err := store.Secrets().List(ctx, "acme", "staging")
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	if len(list) != 1 || list[0].Name != "user-secret" {
		t.Fatalf("expected only user-secret in List, got %+v", list)
	}

	for _, name := range []string{"moonrake-ui-session", "moonrake-admin"} {
		if _, err := store.Secrets().Get(ctx, "acme", "staging", name); !errors.Is(err, driver.ErrForbidden) {
			t.Fatalf("Get(%s) = %v; want driver.ErrForbidden", name, err)
		}
		if _, err := store.Secrets().Upsert(ctx, spec.Secret{
			Name:        name,
			Project:     "acme",
			Environment: "staging",
			Data:        map[string][]byte{"pwned": []byte("yes")},
		}); !errors.Is(err, driver.ErrForbidden) {
			t.Fatalf("Upsert(%s) = %v; want driver.ErrForbidden", name, err)
		}
		if err := store.Secrets().Delete(ctx, "acme", "staging", name); !errors.Is(err, driver.ErrForbidden) {
			t.Fatalf("Delete(%s) = %v; want driver.ErrForbidden", name, err)
		}
	}
}

func TestSecretStoreGetPluginTokenRequiresOperatorLabels(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	cl := newTestFakeClient(
		// Valid operator-managed plugin token secret.
		&corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{
				Namespace: "moonrake-plugin-postgres",
				Name:      crd.PluginTokenSecretName,
				Labels: map[string]string{
					v1alpha1.LabelManagedBy: v1alpha1.ManagedByValue,
					v1alpha1.LabelPlugin:    "postgres",
				},
			},
			Type: corev1.SecretTypeOpaque,
			Data: map[string][]byte{crd.PluginTokenSecretKey: []byte("valid-token\n")},
		},
		// Unmanaged secret in a squatted plugin namespace (no labels).
		&corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{
				Namespace: "moonrake-plugin-squatted",
				Name:      crd.PluginTokenSecretName,
			},
			Type: corev1.SecretTypeOpaque,
			Data: map[string][]byte{crd.PluginTokenSecretKey: []byte("spoofed-token")},
		},
		// Wrong managed-by label.
		&corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{
				Namespace: "moonrake-plugin-wrong-manager",
				Name:      crd.PluginTokenSecretName,
				Labels: map[string]string{
					v1alpha1.LabelManagedBy: "moonrake-ui",
					v1alpha1.LabelPlugin:    "wrong-manager",
				},
			},
			Type: corev1.SecretTypeOpaque,
			Data: map[string][]byte{crd.PluginTokenSecretKey: []byte("spoofed-token")},
		},
		// Missing plugin label.
		&corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{
				Namespace: "moonrake-plugin-missing-plugin-label",
				Name:      crd.PluginTokenSecretName,
				Labels: map[string]string{
					v1alpha1.LabelManagedBy: v1alpha1.ManagedByValue,
				},
			},
			Type: corev1.SecretTypeOpaque,
			Data: map[string][]byte{crd.PluginTokenSecretKey: []byte("spoofed-token")},
		},
		// Mismatched plugin label.
		&corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{
				Namespace: "moonrake-plugin-mismatched",
				Name:      crd.PluginTokenSecretName,
				Labels: map[string]string{
					v1alpha1.LabelManagedBy: v1alpha1.ManagedByValue,
					v1alpha1.LabelPlugin:    "other-plugin",
				},
			},
			Type: corev1.SecretTypeOpaque,
			Data: map[string][]byte{crd.PluginTokenSecretKey: []byte("spoofed-token")},
		},
	)
	store := crd.NewStore(crd.Options{
		Discovery:         cl,
		OperatorNamespace: "moonrake",
	})

	tok, err := store.Secrets().GetPluginToken(ctx, "postgres")
	if err != nil || tok != "valid-token" {
		t.Fatalf("GetPluginToken(postgres) = %q, err=%v; want valid-token, nil", tok, err)
	}

	if _, err := store.Secrets().GetPluginToken(ctx, ""); !errors.Is(err, driver.ErrInvalid) {
		t.Fatalf("GetPluginToken(\"\") = %v; want driver.ErrInvalid", err)
	}

	for _, plugin := range []string{"squatted", "wrong-manager", "missing-plugin-label", "mismatched"} {
		if tok, err := store.Secrets().GetPluginToken(ctx, plugin); !errors.Is(err, driver.ErrNotFound) {
			t.Fatalf("GetPluginToken(%q) = %q, %v; want driver.ErrNotFound", plugin, tok, err)
		}
	}
}
