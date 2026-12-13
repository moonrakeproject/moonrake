package secrets

import (
	"errors"
	"testing"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	clientgoscheme "k8s.io/client-go/kubernetes/scheme"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"

	"github.com/moonrakeproject/moonrake/packages/core/driver"
	v1alpha1 "github.com/moonrakeproject/moonrake/state/crd/api/v1alpha1"
)

func newFakeScheme() *runtime.Scheme {
	s := runtime.NewScheme()
	_ = clientgoscheme.AddToScheme(s)
	_ = v1alpha1.AddToScheme(s)
	return s
}

func TestResolveBindingsPrecedenceAndAutoInject(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	ns := "billing-prod"
	cl := fake.NewClientBuilder().WithScheme(newFakeScheme()).WithObjects(
		&corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{Name: v1alpha1.ProjectSecretsSecret, Namespace: ns},
			Data: map[string][]byte{
				"STRIPE_KEY":  []byte("proj-stripe"),
				"SHARED_ONLY": []byte("proj-only"),
			},
		},
		&corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{Name: v1alpha1.EnvironmentSecretsSecret, Namespace: ns},
			Data: map[string][]byte{
				"STRIPE_KEY": []byte("env-stripe"),
				"DB_PASS":    []byte("env-db"),
			},
		},
		&corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{Name: v1alpha1.InstanceSecretsSecret("api"), Namespace: ns},
			Data: map[string][]byte{
				"STRIPE_KEY":     []byte("inst-stripe"),
				"PRIVATE_SECRET": []byte("inst-private"),
			},
		},
	).Build()

	target := Target{Namespace: ns, Project: "billing", Environment: "prod", Instance: "api"}
	envVars := []v1alpha1.EnvVar{
		{Name: "STRIPE", ValueFrom: &v1alpha1.EnvVarSource{SecretRef: &v1alpha1.SecretKeyRef{Key: "STRIPE_KEY"}}},
		{Name: "STRIPE_FROM_ENV", ValueFrom: &v1alpha1.EnvVarSource{SecretRef: &v1alpha1.SecretKeyRef{Key: "STRIPE_KEY", Scope: "environment"}}},
		{Name: "DB_PASS", ValueFrom: &v1alpha1.EnvVarSource{SecretRef: &v1alpha1.SecretKeyRef{Key: "DB_PASS"}}},
		{Name: "PROJ_KEY", ValueFrom: &v1alpha1.EnvVarSource{SecretRef: &v1alpha1.SecretKeyRef{Key: "SHARED_ONLY"}}},
		{Name: "EXT_TOKEN", ValueFrom: &v1alpha1.EnvVarSource{SecretRef: &v1alpha1.SecretKeyRef{Name: "postgres-outputs", Key: "PASSWORD"}}},
	}

	bindings, err := ResolveBindings(ctx, cl, target, envVars)
	if err != nil {
		t.Fatalf("ResolveBindings: %v", err)
	}

	byEnv := map[string]Binding{}
	for _, b := range bindings {
		byEnv[b.EnvName] = b
	}

	// Cascading STRIPE_KEY -> Instance wins.
	if byEnv["STRIPE"].Scope.Level != driver.ScopeInstance {
		t.Errorf("STRIPE scope = %q, want instance", byEnv["STRIPE"].Scope.Level)
	}
	// Pinned scope -> Environment wins.
	if byEnv["STRIPE_FROM_ENV"].Scope.Level != driver.ScopeEnvironment {
		t.Errorf("STRIPE_FROM_ENV scope = %q, want environment", byEnv["STRIPE_FROM_ENV"].Scope.Level)
	}
	// Environment wins over Project.
	if byEnv["DB_PASS"].Scope.Level != driver.ScopeEnvironment {
		t.Errorf("DB_PASS scope = %q, want environment", byEnv["DB_PASS"].Scope.Level)
	}
	// Project fallback.
	if byEnv["PROJ_KEY"].Scope.Level != driver.ScopeProject {
		t.Errorf("PROJ_KEY scope = %q, want project", byEnv["PROJ_KEY"].Scope.Level)
	}
	// External/plugin Secret passthrough.
	if byEnv["EXT_TOKEN"].Name != "postgres-outputs" || byEnv["EXT_TOKEN"].Key != "PASSWORD" {
		t.Errorf("EXT_TOKEN = %+v, want postgres-outputs/PASSWORD", byEnv["EXT_TOKEN"])
	}
	// Auto-injected Instance-private secret.
	if byEnv["PRIVATE_SECRET"].Scope.Level != driver.ScopeInstance || byEnv["PRIVATE_SECRET"].Key != "PRIVATE_SECRET" {
		t.Errorf("PRIVATE_SECRET = %+v, want auto-injected instance binding", byEnv["PRIVATE_SECRET"])
	}

	// Bind produces native secretKeyRef + targeted hash.
	binder := &KubernetesBinder{Client: cl}
	att, err := binder.Bind(ctx, DefaultStoreConfig(), target, bindings)
	if err != nil {
		t.Fatalf("Bind: %v", err)
	}
	if att.PodAnnotations[v1alpha1.AnnotationSecretsHash] == "" {
		t.Fatal("expected non-empty secrets-hash annotation")
	}
	if len(att.Env) != len(bindings) || len(att.CoreEnv) != len(bindings) {
		t.Fatalf("env count = %d/%d, want %d", len(att.Env), len(att.CoreEnv), len(bindings))
	}
}

func TestResolveBindingsFailsClosedOnMissingKey(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	cl := fake.NewClientBuilder().WithScheme(newFakeScheme()).Build()
	target := Target{Namespace: "billing-prod", Project: "billing", Environment: "prod", Instance: "api"}
	_, err := ResolveBindings(ctx, cl, target, []v1alpha1.EnvVar{
		{Name: "MISSING", ValueFrom: &v1alpha1.EnvVarSource{SecretRef: &v1alpha1.SecretKeyRef{Key: "NO_SUCH_KEY"}}},
	})
	if !errors.Is(err, ErrKeyNotFound) {
		t.Fatalf("expected ErrKeyNotFound, got %v", err)
	}
}

func TestTargetedSecretsHashIgnoresUnboundKeys(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	ns := "billing-prod"
	sec1 := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{Name: v1alpha1.EnvironmentSecretsSecret, Namespace: ns},
		Data:       map[string][]byte{"BOUND": []byte("v1"), "UNBOUND": []byte("a")},
	}
	sec2 := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{Name: v1alpha1.EnvironmentSecretsSecret, Namespace: ns},
		Data:       map[string][]byte{"BOUND": []byte("v1"), "UNBOUND": []byte("b")},
	}
	sec3 := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{Name: v1alpha1.EnvironmentSecretsSecret, Namespace: ns},
		Data:       map[string][]byte{"BOUND": []byte("v2"), "UNBOUND": []byte("b")},
	}

	target := Target{Namespace: ns, Project: "billing", Environment: "prod", Instance: "api"}
	bind := []Binding{{EnvName: "BOUND", Key: "BOUND", Scope: driver.EnvSecretScope("billing", "prod")}}

	hashFor := func(s *corev1.Secret) string {
		cl := fake.NewClientBuilder().WithScheme(newFakeScheme()).WithObjects(s).Build()
		att, err := (&KubernetesBinder{Client: cl}).Bind(ctx, DefaultStoreConfig(), target, bind)
		if err != nil {
			t.Fatalf("Bind: %v", err)
		}
		return att.PodAnnotations[v1alpha1.AnnotationSecretsHash]
	}

	h1, h2, h3 := hashFor(sec1), hashFor(sec2), hashFor(sec3)
	if h1 != h2 {
		t.Fatalf("unbound key rotation changed pod hash: %s != %s", h1, h2)
	}
	if h2 == h3 {
		t.Fatalf("bound key rotation did not change pod hash: %s == %s", h2, h3)
	}
}

func TestResolveBindingsSharedStoresAndAmbiguity(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	ns := "billing-prod"
	cl := fake.NewClientBuilder().WithScheme(newFakeScheme()).WithObjects(
		&corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{Name: v1alpha1.StoreSecretsSecret("payments"), Namespace: ns},
			Data: map[string][]byte{
				"STRIPE_KEY": []byte("shared-stripe"),
				"DUPE_KEY":   []byte("from-payments"),
			},
		},
		&corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{Name: v1alpha1.StoreSecretsSecret("platform"), Namespace: ns},
			Data: map[string][]byte{
				"SENTRY_DSN": []byte("shared-sentry"),
				"DUPE_KEY":   []byte("from-platform"),
			},
		},
		&corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{Name: v1alpha1.ProjectSecretsSecret, Namespace: ns},
			Data: map[string][]byte{
				"STRIPE_KEY": []byte("project-override"),
			},
		},
	).Build()

	target := Target{Namespace: ns, Project: "billing", Environment: "prod", Instance: "api"}

	// 1. Project overrides shared store; unique shared key resolves; pinned store disambiguates DUPE_KEY.
	bindings, err := ResolveBindings(ctx, cl, target, []v1alpha1.EnvVar{
		{Name: "STRIPE_KEY", ValueFrom: &v1alpha1.EnvVarSource{SecretRef: &v1alpha1.SecretKeyRef{Key: "STRIPE_KEY"}}},
		{Name: "SENTRY_DSN", ValueFrom: &v1alpha1.EnvVarSource{SecretRef: &v1alpha1.SecretKeyRef{Key: "SENTRY_DSN"}}},
		{Name: "PINNED_DUPE", ValueFrom: &v1alpha1.EnvVarSource{SecretRef: &v1alpha1.SecretKeyRef{Key: "DUPE_KEY", Store: "platform"}}},
	}, "payments", "platform")
	if err != nil {
		t.Fatalf("ResolveBindings: %v", err)
	}
	byEnv := map[string]Binding{}
	for _, b := range bindings {
		byEnv[b.EnvName] = b
	}
	if byEnv["STRIPE_KEY"].Scope.Level != driver.ScopeProject {
		t.Errorf("STRIPE_KEY scope = %q, want project override", byEnv["STRIPE_KEY"].Scope.Level)
	}
	if byEnv["SENTRY_DSN"].Scope.Level != driver.ScopeStore || byEnv["SENTRY_DSN"].Scope.Store != "platform" {
		t.Errorf("SENTRY_DSN scope = %+v, want store/platform", byEnv["SENTRY_DSN"].Scope)
	}
	if byEnv["PINNED_DUPE"].Scope.Level != driver.ScopeStore || byEnv["PINNED_DUPE"].Scope.Store != "platform" {
		t.Errorf("PINNED_DUPE scope = %+v, want store/platform", byEnv["PINNED_DUPE"].Scope)
	}

	// 2. Unpinned DUPE_KEY across two matching shared stores must fail closed with ErrAmbiguousKey.
	_, err = ResolveBindings(ctx, cl, target, []v1alpha1.EnvVar{
		{Name: "DUPE", ValueFrom: &v1alpha1.EnvVarSource{SecretRef: &v1alpha1.SecretKeyRef{Key: "DUPE_KEY"}}},
	}, "payments", "platform")
	if !errors.Is(err, ErrAmbiguousKey) {
		t.Fatalf("expected ErrAmbiguousKey, got %v", err)
	}

	// 3. Pinning an unauthorized store must fail closed with ErrAccessDenied.
	_, err = ResolveBindings(ctx, cl, target, []v1alpha1.EnvVar{
		{Name: "FORBIDDEN", ValueFrom: &v1alpha1.EnvVarSource{SecretRef: &v1alpha1.SecretKeyRef{Key: "STRIPE_KEY", Store: "other-store"}}},
	}, "payments")
	if !errors.Is(err, ErrAccessDenied) {
		t.Fatalf("expected ErrAccessDenied, got %v", err)
	}
}
