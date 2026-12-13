package settings

import (
	"context"
	"errors"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	k8serrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"

	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
)

func TestParseAndValidateAuthMode(t *testing.T) {
	tests := []struct {
		in     string
		want   AuthMode
		wantOK bool
	}{
		{in: "impersonation", want: AuthModeImpersonation, wantOK: true},
		{in: "tokenForwarding", want: AuthModeTokenForwarding, wantOK: true},
		{in: "oidc-token-forwarding", want: AuthModeTokenForwarding, wantOK: true},
		{in: "  tokenForwarding  ", want: AuthModeTokenForwarding, wantOK: true},
		{in: "basic", want: "", wantOK: false},
		{in: "", want: "", wantOK: false},
	}

	for _, tc := range tests {
		got, ok := ParseAuthMode(tc.in)
		if ok != tc.wantOK || got != tc.want {
			t.Errorf("ParseAuthMode(%q) = (%q, %v), want (%q, %v)", tc.in, got, ok, tc.want, tc.wantOK)
		}
	}

	if !AuthModeImpersonation.Valid() || !AuthModeTokenForwarding.Valid() {
		t.Fatal("canonical AuthMode values should be valid")
	}
	if AuthMode("bogus").Valid() {
		t.Fatal("bogus AuthMode should be invalid")
	}
	if modes := AvailableModes(); len(modes) != 2 {
		t.Fatalf("AvailableModes() = %v, want 2 modes", modes)
	}
}

func TestStoreReadWriteAndCache(t *testing.T) {
	ctx := context.Background()
	saCS := fake.NewClientset()
	userCS := fake.NewClientset()

	currentTime := time.Date(2026, 5, 1, 10, 0, 0, 0, time.UTC)
	store := NewStore(Config{
		SAClientset: saCS,
		ClientsetFor: func(context.Context) (kubernetes.Interface, error) {
			return userCS, nil
		},
		Namespace:   "moonrake-system",
		CacheTTL:    5 * time.Second,
		OIDCEnabled: true,
	})
	store.now = func() time.Time { return currentTime }

	// Missing ConfigMap defaults to impersonation.
	got, err := store.GetAuthSettings(ctx)
	if err != nil {
		t.Fatalf("GetAuthSettings() error = %v", err)
	}
	if got.Mode != string(AuthModeImpersonation) || !got.OIDCEnabled || len(got.AvailableModes) != 2 {
		t.Fatalf("GetAuthSettings() = %+v", got)
	}

	// UpdateAuthSettings creates ConfigMap on userCS (never saCS) and updates cache.
	if err := store.UpdateAuthSettings(ctx, spec.RuntimeAuthSettings{Mode: "oidc-token-forwarding"}); err != nil {
		t.Fatalf("UpdateAuthSettings() error = %v", err)
	}

	cm, err := userCS.CoreV1().ConfigMaps("moonrake-system").Get(ctx, ConfigMapName, metav1.GetOptions{})
	if err != nil {
		t.Fatalf("userCS ConfigMap get error = %v", err)
	}
	if cm.Data[KeyKubeAuthMode] != string(AuthModeTokenForwarding) {
		t.Fatalf("ConfigMap[%s] = %q, want %q", KeyKubeAuthMode, cm.Data[KeyKubeAuthMode], AuthModeTokenForwarding)
	}
	if cm.Labels["app.kubernetes.io/managed-by"] != "moonrake" {
		t.Fatalf("ConfigMap labels = %v, want managed-by=moonrake", cm.Labels)
	}
	if _, err := saCS.CoreV1().ConfigMaps("moonrake-system").Get(ctx, ConfigMapName, metav1.GetOptions{}); !k8serrors.IsNotFound(err) {
		t.Fatalf("expected saCS not to receive write, got err = %v", err)
	}

	// Cached read returns updated value immediately.
	if mode, err := store.GetAuthMode(ctx); err != nil || mode != AuthModeTokenForwarding {
		t.Fatalf("cached GetAuthMode() = (%q, %v), want (%q, nil)", mode, err, AuthModeTokenForwarding)
	}

	// Update existing ConfigMap preserves unrelated keys.
	cm.Data["otherKey"] = "keep-me"
	if _, err := userCS.CoreV1().ConfigMaps("moonrake-system").Update(ctx, cm, metav1.UpdateOptions{}); err != nil {
		t.Fatalf("seed otherKey error = %v", err)
	}
	if err := store.UpdateAuthSettings(ctx, spec.RuntimeAuthSettings{Mode: string(AuthModeImpersonation)}); err != nil {
		t.Fatalf("second UpdateAuthSettings() error = %v", err)
	}
	cm, err = userCS.CoreV1().ConfigMaps("moonrake-system").Get(ctx, ConfigMapName, metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get updated ConfigMap error = %v", err)
	}
	if cm.Data["otherKey"] != "keep-me" || cm.Data[KeyKubeAuthMode] != string(AuthModeImpersonation) {
		t.Fatalf("ConfigMap data = %v", cm.Data)
	}

	// Cache expiry triggers fresh read from saCS.
	if _, err := saCS.CoreV1().ConfigMaps("moonrake-system").Create(ctx, &corev1.ConfigMap{
		ObjectMeta: metav1.ObjectMeta{Name: ConfigMapName, Namespace: "moonrake-system"},
		Data:       map[string]string{KeyKubeAuthMode: string(AuthModeTokenForwarding)},
	}, metav1.CreateOptions{}); err != nil {
		t.Fatalf("seed saCS ConfigMap error = %v", err)
	}
	currentTime = currentTime.Add(10 * time.Second)
	if mode, err := store.GetAuthMode(ctx); err != nil || mode != AuthModeTokenForwarding {
		t.Fatalf("post-expiry GetAuthMode() = (%q, %v), want (%q, nil)", mode, err, AuthModeTokenForwarding)
	}
}

func TestStoreErrors(t *testing.T) {
	ctx := context.Background()

	t.Run("invalid auth mode returns ErrInvalid", func(t *testing.T) {
		store := NewStore(Config{
			ClientsetFor: func(context.Context) (kubernetes.Interface, error) {
				return fake.NewClientset(), nil
			},
		})
		err := store.UpdateAuthSettings(ctx, spec.RuntimeAuthSettings{Mode: "invalid"})
		if !errors.Is(err, driver.ErrInvalid) {
			t.Fatalf("err = %v, want driver.ErrInvalid", err)
		}
	})

	t.Run("forbidden write maps to ErrForbidden", func(t *testing.T) {
		userCS := fake.NewClientset()
		userCS.PrependReactor("get", "configmaps", func(k8stesting.Action) (bool, runtime.Object, error) {
			return true, nil, k8serrors.NewForbidden(schema.GroupResource{Resource: "configmaps"}, ConfigMapName, errors.New("denied"))
		})
		store := NewStore(Config{
			ClientsetFor: func(context.Context) (kubernetes.Interface, error) {
				return userCS, nil
			},
		})
		err := store.UpdateAuthSettings(ctx, spec.RuntimeAuthSettings{Mode: string(AuthModeTokenForwarding)})
		if !errors.Is(err, driver.ErrForbidden) {
			t.Fatalf("err = %v, want driver.ErrForbidden", err)
		}
	})

	t.Run("unauthorized read maps to ErrUnauthorized", func(t *testing.T) {
		saCS := fake.NewClientset()
		saCS.PrependReactor("get", "configmaps", func(k8stesting.Action) (bool, runtime.Object, error) {
			return true, nil, k8serrors.NewUnauthorized("expired token")
		})
		store := NewStore(Config{SAClientset: saCS})
		_, err := store.GetAuthSettings(ctx)
		if !errors.Is(err, driver.ErrUnauthorized) {
			t.Fatalf("err = %v, want driver.ErrUnauthorized", err)
		}
	})
}
