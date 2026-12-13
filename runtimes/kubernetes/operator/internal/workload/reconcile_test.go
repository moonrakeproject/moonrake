package workload

import (
	"slices"
	"testing"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	coreworkload "github.com/moonrakeproject/moonrake/packages/core/workload"
	v1alpha1 "github.com/moonrakeproject/moonrake/state/crd/api/v1alpha1"
)

func TestBuildPodTemplateSpecPreservesExtraEnvOrderOnOverride(t *testing.T) {
	t.Parallel()

	args := ReconcileArgs{
		Instance:  &v1alpha1.Instance{ObjectMeta: metav1.ObjectMeta{Name: "worker", Namespace: "proj-prod"}},
		Component: &v1alpha1.Component{ObjectMeta: metav1.ObjectMeta{Name: "worker", Namespace: "proj"}},
		ExtraEnv: []corev1.EnvVar{
			{
				Name: "__MOONRAKE_REF_DATABASE_URL_0",
				ValueFrom: &corev1.EnvVarSource{
					SecretKeyRef: &corev1.SecretKeySelector{
						LocalObjectReference: corev1.LocalObjectReference{Name: "db-outputs"},
						Key:                  "PGPASSWORD",
					},
				},
			},
			{
				Name:  "DATABASE_URL",
				Value: "postgres://user:$(__MOONRAKE_REF_DATABASE_URL_0)@db.proj-prod.svc:5432/app",
			},
		},
	}
	rendered := &coreworkload.RenderedWorkload{
		Image:          "ghcr.io/acme/worker:1.0.0",
		InheritEnvVars: true,
		Env: []coreworkload.RenderedEnvVar{
			{Name: "DATABASE_URL", Value: "postgres://default"},
			{Name: "LOG_LEVEL", Value: "info"},
		},
	}

	tpl := buildPodTemplateSpec(args, rendered, corev1.ResourceRequirements{}, map[string]string{"app": "worker"}, "")
	env := tpl.Spec.Containers[0].Env

	helperIdx := slices.IndexFunc(env, func(e corev1.EnvVar) bool { return e.Name == "__MOONRAKE_REF_DATABASE_URL_0" })
	composedIdx := slices.IndexFunc(env, func(e corev1.EnvVar) bool { return e.Name == "DATABASE_URL" })
	if helperIdx < 0 || composedIdx < 0 {
		t.Fatalf("expected helper and composed env vars, got %+v", env)
	}
	if helperIdx >= composedIdx {
		t.Fatalf("helper var index %d must precede composed var index %d in env %+v", helperIdx, composedIdx, env)
	}
	if len(env) != 3 {
		t.Fatalf("expected 3 unique env vars, got %d: %+v", len(env), env)
	}
	if env[composedIdx].Value != "postgres://user:$(__MOONRAKE_REF_DATABASE_URL_0)@db.proj-prod.svc:5432/app" {
		t.Fatalf("unexpected DATABASE_URL value: %q", env[composedIdx].Value)
	}
}
