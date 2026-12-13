package crd_test

import (
	"errors"
	"testing"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"sigs.k8s.io/controller-runtime/pkg/client"

	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/packages/core/seal"
	"github.com/moonrakeproject/moonrake/state/crd"
	v1alpha1 "github.com/moonrakeproject/moonrake/state/crd/api/v1alpha1"
)

func newTestSealingPublicKeyCM(t *testing.T, ns string) (*corev1.ConfigMap, seal.KeyPair) {
	t.Helper()
	kp, err := seal.GenerateKeyPair("test-key-1")
	if err != nil {
		t.Fatalf("GenerateKeyPair: %v", err)
	}
	pub := kp.PublicKey()
	return &corev1.ConfigMap{
		ObjectMeta: metav1.ObjectMeta{
			Namespace: ns,
			Name:      v1alpha1.SealingPublicKeyConfigMap,
		},
		Data: map[string]string{
			"keyId":     pub.KeyID,
			"publicKey": pub.EncodeBase64(),
			"algorithm": pub.Algorithm,
		},
	}, kp
}

func TestSecretStoreRejectsInvalidScopes(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	pubCM, _ := newTestSealingPublicKeyCM(t, "moonrake")
	cl := newTestFakeClient(
		pubCM,
		&corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{
				Namespace: "moonrake",
				Name:      "moonrake-ui-session",
				Labels:    map[string]string{v1alpha1.LabelManagedBy: "moonrake-ui"},
			},
			Type: corev1.SecretTypeOpaque,
			Data: map[string][]byte{"current": []byte("session-key")},
		},
	)
	store := crd.NewStore(crd.Options{
		Discovery:         cl,
		OperatorNamespace: "moonrake",
	})

	for _, tc := range []struct {
		name  string
		scope driver.SecretScope
	}{
		{name: "empty level", scope: driver.SecretScope{}},
		{name: "project scope without project", scope: driver.ProjectSecretScope("")},
		{name: "env scope without project", scope: driver.EnvSecretScope("", "staging")},
		{name: "env scope without env", scope: driver.EnvSecretScope("acme", "")},
		{name: "instance scope without instance", scope: driver.InstanceSecretScope("acme", "staging", "")},
		{name: "store scope without store", scope: driver.StoreSecretScope("")},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := store.Secrets().ListKeys(ctx, tc.scope); !errors.Is(err, driver.ErrInvalid) {
				t.Fatalf("ListKeys(%+v) = %v; want driver.ErrInvalid", tc.scope, err)
			}
			if err := store.Secrets().SetKeys(ctx, tc.scope, map[string]string{"KEY": "val"}); !errors.Is(err, driver.ErrInvalid) {
				t.Fatalf("SetKeys(%+v) = %v; want driver.ErrInvalid", tc.scope, err)
			}
			if err := store.Secrets().DeleteKeys(ctx, tc.scope, []string{"KEY"}); !errors.Is(err, driver.ErrInvalid) {
				t.Fatalf("DeleteKeys(%+v) = %v; want driver.ErrInvalid", tc.scope, err)
			}
		})
	}

	// Ensure operator namespace system secret was never touched.
	var sec corev1.Secret
	if err := cl.Get(ctx, client.ObjectKey{Namespace: "moonrake", Name: "moonrake-ui-session"}, &sec); err != nil {
		t.Fatalf("operator namespace secret should remain intact: %v", err)
	}

	// Valid project-scoped flat sealed secrets must work and never store plaintext.
	projScope := driver.ProjectSecretScope("acme")
	if err := store.Secrets().SetKeys(ctx, projScope, map[string]string{"API_TOKEN": "super-secret"}); err != nil {
		t.Fatalf("SetKeys project scope: %v", err)
	}
	keys, err := store.Secrets().ListKeys(ctx, projScope)
	if err != nil || len(keys) != 1 || keys[0].Key != "API_TOKEN" {
		t.Fatalf("ListKeys project scope = %+v, err=%v", keys, err)
	}
	var cm corev1.ConfigMap
	if err := cl.Get(ctx, client.ObjectKey{Namespace: "acme", Name: v1alpha1.ProjectSealedSecretsConfigMap}, &cm); err != nil {
		t.Fatalf("get sealed configmap: %v", err)
	}
	if cm.Data["API_TOKEN"] == "" || cm.Data["API_TOKEN"] == "super-secret" {
		t.Fatalf("expected sealed ciphertext in ConfigMap, got %q", cm.Data["API_TOKEN"])
	}
}

func TestSystemSecretsGetPluginTokenRequiresOperatorLabels(t *testing.T) {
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

	tok, err := store.SystemSecrets().GetPluginToken(ctx, "postgres")
	if err != nil || tok != "valid-token" {
		t.Fatalf("GetPluginToken(postgres) = %q, err=%v; want valid-token, nil", tok, err)
	}

	if _, err := store.SystemSecrets().GetPluginToken(ctx, ""); !errors.Is(err, driver.ErrInvalid) {
		t.Fatalf("GetPluginToken(\"\") = %v; want driver.ErrInvalid", err)
	}

	for _, plugin := range []string{"squatted", "wrong-manager", "missing-plugin-label", "mismatched"} {
		if tok, err := store.SystemSecrets().GetPluginToken(ctx, plugin); !errors.Is(err, driver.ErrNotFound) {
			t.Fatalf("GetPluginToken(%q) = %q, %v; want driver.ErrNotFound", plugin, tok, err)
		}
	}
}
