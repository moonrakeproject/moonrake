package controller

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	utilruntime "k8s.io/apimachinery/pkg/util/runtime"
	clientgoscheme "k8s.io/client-go/kubernetes/scheme"
	"k8s.io/utils/ptr"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"

	"github.com/moonrakeproject/moonrake/runtimes/kubernetes/operator/internal/workload"
	v1alpha1 "github.com/moonrakeproject/moonrake/state/crd/api/v1alpha1"
)

func newEnvTestReconciler(t *testing.T, objs ...client.Object) *InstanceReconciler {
	t.Helper()
	scheme := runtime.NewScheme()
	utilruntime.Must(clientgoscheme.AddToScheme(scheme))
	utilruntime.Must(v1alpha1.AddToScheme(scheme))
	c := fake.NewClientBuilder().WithScheme(scheme).WithObjects(objs...).Build()
	return &InstanceReconciler{
		Client:    c,
		APIReader: c,
	}
}

func TestResolvedWorkloadEnvCompositeSensitiveOutputs(t *testing.T) {
	t.Parallel()

	const ns = "proj-staging"
	const secretPassword = "s3cr3t$password"
	const secretToken = "tok-987654321"

	dbInst := &v1alpha1.Instance{
		ObjectMeta: metav1.ObjectMeta{Namespace: ns, Name: "db"},
		Status: v1alpha1.InstanceStatus{
			ComponentOutputs: map[string]v1alpha1.OutputValue{
				"PGHOST":     {Value: "db.proj-staging.svc"},
				"PGPORT":     {Value: "5432"},
				"PGUSER":     {Value: "app$user"},
				"PGPASSWORD": {Sensitive: true},
			},
		},
	}
	dbSecret := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{Namespace: ns, Name: workload.OutputsSecretName("db")},
		Data: map[string][]byte{
			"PGPASSWORD": []byte(secretPassword),
		},
	}
	authInst := &v1alpha1.Instance{
		ObjectMeta: metav1.ObjectMeta{Namespace: ns, Name: "auth"},
		Status: v1alpha1.InstanceStatus{
			ComponentOutputs: map[string]v1alpha1.OutputValue{
				"API_KEY": {Sensitive: true},
			},
		},
	}
	authSecret := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{Namespace: ns, Name: workload.OutputsSecretName("auth")},
		Data: map[string][]byte{
			"API_KEY": []byte(secretToken),
		},
	}

	r := newEnvTestReconciler(t, dbInst, dbSecret, authInst, authSecret)
	inst := &v1alpha1.Instance{ObjectMeta: metav1.ObjectMeta{Namespace: ns, Name: "api"}}
	comp := &v1alpha1.Component{
		ObjectMeta: metav1.ObjectMeta{Namespace: "proj", Name: "api"},
		Spec: v1alpha1.ComponentSpec{
			Env: []v1alpha1.EnvVar{
				// Plain string with $ and $(VAR) without ${{ should stay untouched.
				{Name: "PLAIN_DOLLAR", Value: ptr.To("price=$5&ref=$(OTHER)")},
				// Exact sensitive ref still uses direct SecretKeyRef without helper vars.
				{Name: "EXACT_PASS", Value: ptr.To("${{ db.PGPASSWORD }}")},
				// Composite with multiple sensitive outputs, non-sensitive outputs (one containing $), and literal $.
				{
					Name:  "DATABASE_URL",
					Value: ptr.To("postgres://${{ db.PGUSER }}:${{ db.PGPASSWORD }}@${{ db.PGHOST }}:${{ db.PGPORT }}/app?cost=$10&keep=$(NOEXPAND)&key=${{ auth.API_KEY }}"),
				},
				// Composite with only non-sensitive outputs and literal $.
				{Name: "HOST_AND_COST", Value: ptr.To("cost=$5@${{ db.PGHOST }}:${{ db.PGPORT }}")},
				// User-defined env var colliding with default helper name for COLLIDE_VAR.
				{Name: "__MOONRAKE_REF_COLLIDE_VAR_0", Value: ptr.To("user-owned")},
				{Name: "COLLIDE_VAR", Value: ptr.To("pw=${{ db.PGPASSWORD }}")},
			},
		},
	}

	vars, _, _, waiting, err := r.resolvedWorkloadEnv(t.Context(), inst, comp, "proj", "staging")
	if err != nil {
		t.Fatalf("resolvedWorkloadEnv: %v", err)
	}
	if waiting != "" {
		t.Fatalf("unexpected waiting: %q", waiting)
	}

	rawJSON, err := json.Marshal(vars)
	if err != nil {
		t.Fatalf("marshal env vars: %v", err)
	}
	if strings.Contains(string(rawJSON), secretPassword) || strings.Contains(string(rawJSON), secretToken) {
		t.Fatalf("plaintext secret leaked into resolved env vars: %s", rawJSON)
	}

	indexOf := func(name string) int {
		return slices.IndexFunc(vars, func(e corev1.EnvVar) bool { return e.Name == name })
	}

	// Verify unique env var names.
	seen := map[string]bool{}
	for _, ev := range vars {
		if seen[ev.Name] {
			t.Fatalf("duplicate env var name %q in %+v", ev.Name, vars)
		}
		seen[ev.Name] = true
	}

	// 1. Plain string without ${{ is unchanged.
	if got := vars[indexOf("PLAIN_DOLLAR")].Value; got != "price=$5&ref=$(OTHER)" {
		t.Errorf("PLAIN_DOLLAR = %q, want unchanged", got)
	}

	// 2. Exact sensitive ref uses direct SecretKeyRef.
	exact := vars[indexOf("EXACT_PASS")]
	if exact.Value != "" || exact.ValueFrom == nil || exact.ValueFrom.SecretKeyRef == nil ||
		exact.ValueFrom.SecretKeyRef.Name != "db-outputs" || exact.ValueFrom.SecretKeyRef.Key != "PGPASSWORD" {
		t.Errorf("EXACT_PASS = %+v, want direct SecretKeyRef db-outputs/PGPASSWORD", exact)
	}

	// 3. Composite DATABASE_URL emits both SecretKeyRef helpers BEFORE DATABASE_URL and escapes $.
	pwHelperIdx := indexOf("__MOONRAKE_REF_DATABASE_URL_1")
	keyHelperIdx := indexOf("__MOONRAKE_REF_DATABASE_URL_4")
	dsnIdx := indexOf("DATABASE_URL")
	if pwHelperIdx < 0 || keyHelperIdx < 0 || dsnIdx < 0 {
		t.Fatalf("missing expected DATABASE_URL vars in %+v", vars)
	}
	if pwHelperIdx >= dsnIdx || keyHelperIdx >= dsnIdx {
		t.Fatalf("helper indices (%d, %d) must precede DATABASE_URL index (%d)", pwHelperIdx, keyHelperIdx, dsnIdx)
	}
	if vars[pwHelperIdx].ValueFrom == nil || vars[pwHelperIdx].ValueFrom.SecretKeyRef == nil ||
		vars[pwHelperIdx].ValueFrom.SecretKeyRef.Name != "db-outputs" || vars[pwHelperIdx].ValueFrom.SecretKeyRef.Key != "PGPASSWORD" {
		t.Errorf("pw helper = %+v", vars[pwHelperIdx])
	}
	if vars[keyHelperIdx].ValueFrom == nil || vars[keyHelperIdx].ValueFrom.SecretKeyRef == nil ||
		vars[keyHelperIdx].ValueFrom.SecretKeyRef.Name != "auth-outputs" || vars[keyHelperIdx].ValueFrom.SecretKeyRef.Key != "API_KEY" {
		t.Errorf("key helper = %+v", vars[keyHelperIdx])
	}
	wantDSN := "postgres://app$$user:$(__MOONRAKE_REF_DATABASE_URL_1)@db.proj-staging.svc:5432/app?cost=$$10&keep=$$(NOEXPAND)&key=$(__MOONRAKE_REF_DATABASE_URL_4)"
	if got := vars[dsnIdx].Value; got != wantDSN {
		t.Errorf("DATABASE_URL = %q, want %q", got, wantDSN)
	}

	// 4. Composite non-sensitive value escapes literal $.
	if got := vars[indexOf("HOST_AND_COST")].Value; got != "cost=$$5@db.proj-staging.svc:5432" {
		t.Errorf("HOST_AND_COST = %q", got)
	}

	// 5. Collision with user-defined __MOONRAKE_REF_COLLIDE_VAR_0 picks a unique helper before COLLIDE_VAR.
	if got := vars[indexOf("__MOONRAKE_REF_COLLIDE_VAR_0")].Value; got != "user-owned" {
		t.Errorf("user-defined var mutated: %q", got)
	}
	collideHelperIdx := indexOf("__MOONRAKE_REF_COLLIDE_VAR_0_1")
	collideIdx := indexOf("COLLIDE_VAR")
	if collideHelperIdx < 0 || collideHelperIdx >= collideIdx {
		t.Fatalf("expected non-colliding helper __MOONRAKE_REF_COLLIDE_VAR_0_1 before COLLIDE_VAR, got %+v", vars)
	}
	if got := vars[collideIdx].Value; got != "pw=$(__MOONRAKE_REF_COLLIDE_VAR_0_1)" {
		t.Errorf("COLLIDE_VAR = %q", got)
	}

	// 6. containerEnv returns apply configurations matching resolvedWorkloadEnv with zero plaintext secret.
	acVars, _, _, waiting, err := r.containerEnv(t.Context(), inst, comp, "proj", "staging")
	if err != nil || waiting != "" {
		t.Fatalf("containerEnv: waiting=%q err=%v", waiting, err)
	}
	acJSON, err := json.Marshal(acVars)
	if err != nil {
		t.Fatalf("marshal apply env vars: %v", err)
	}
	if strings.Contains(string(acJSON), secretPassword) || strings.Contains(string(acJSON), secretToken) {
		t.Fatalf("plaintext secret leaked into containerEnv apply config: %s", acJSON)
	}
	if len(acVars) != len(vars) {
		t.Fatalf("containerEnv len=%d, want %d", len(acVars), len(vars))
	}
	for i := range vars {
		if ptr.Deref(acVars[i].Name, "") != vars[i].Name {
			t.Fatalf("containerEnv[%d].Name = %q, want %q", i, ptr.Deref(acVars[i].Name, ""), vars[i].Name)
		}
	}
}

func TestResolveEnvStringRefsWaitingAndSanitization(t *testing.T) {
	t.Parallel()

	const ns = "proj-staging"
	dbInst := &v1alpha1.Instance{
		ObjectMeta: metav1.ObjectMeta{Namespace: ns, Name: "db"},
		Status: v1alpha1.InstanceStatus{
			ComponentOutputs: map[string]v1alpha1.OutputValue{
				"PGPASSWORD": {Sensitive: true},
			},
		},
	}
	dbSecret := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{Namespace: ns, Name: workload.OutputsSecretName("db")},
		Data:       map[string][]byte{"PGPASSWORD": []byte("top-secret")},
	}
	r := newEnvTestReconciler(t, dbInst, dbSecret)

	// Missing second output returns waiting with no helper vars.
	helpers, val, waiting, err := r.resolveEnvStringRefs(t.Context(), ns, "DSN", "u:${{ db.PGPASSWORD }}@${{ missing.HOST }}", map[string]bool{})
	if err != nil {
		t.Fatalf("resolveEnvStringRefs: %v", err)
	}
	if waiting == "" || len(helpers) != 0 || val != "" {
		t.Fatalf("expected waiting with empty result, got helpers=%+v val=%q waiting=%q", helpers, val, waiting)
	}

	// Non-identifier characters in envName are sanitized cleanly.
	helpers, val, waiting, err = r.resolveEnvStringRefs(t.Context(), ns, "db.pass-1", "pw=${{ db.PGPASSWORD }}", map[string]bool{})
	if err != nil || waiting != "" {
		t.Fatalf("resolveEnvStringRefs sanitized: waiting=%q err=%v", waiting, err)
	}
	if len(helpers) != 1 || helpers[0].Name != "__MOONRAKE_REF_db_pass_1_0" || val != "pw=$(__MOONRAKE_REF_db_pass_1_0)" {
		t.Fatalf("unexpected sanitized helper: helpers=%+v val=%q", helpers, val)
	}
}
