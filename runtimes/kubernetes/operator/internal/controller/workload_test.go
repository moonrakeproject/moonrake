package controller

import (
	"testing"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"

	v1alpha1 "github.com/moonrakeproject/moonrake/state/crd/api/v1alpha1"
)

func TestAppWorkloadDeploymentDisablesAutomountServiceAccountToken(t *testing.T) {
	t.Parallel()

	w := appWorkload{
		instance: &v1alpha1.Instance{
			ObjectMeta: metav1.ObjectMeta{
				Name:      "api",
				Namespace: "demo-staging",
				UID:       types.UID("inst-uid-1"),
			},
		},
		component: &v1alpha1.Component{
			ObjectMeta: metav1.ObjectMeta{
				Name:      "api",
				Namespace: "demo",
			},
			Spec: v1alpha1.ComponentSpec{
				Port: 8080,
			},
		},
		environment: "staging",
		image:       "ghcr.io/example/api:latest",
	}

	deploy := w.deployment()
	if deploy.Spec == nil || deploy.Spec.Template == nil || deploy.Spec.Template.Spec == nil {
		t.Fatalf("expected non-nil deployment pod spec")
	}
	automount := deploy.Spec.Template.Spec.AutomountServiceAccountToken
	if automount == nil || *automount {
		t.Fatalf("AutomountServiceAccountToken = %v, want false", automount)
	}
}
