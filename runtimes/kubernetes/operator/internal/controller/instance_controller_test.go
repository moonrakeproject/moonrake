package controller_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"

	"github.com/google/go-containerregistry/pkg/name"
	"github.com/google/go-containerregistry/pkg/v1/random"
	"github.com/google/go-containerregistry/pkg/v1/remote"
	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	rbacv1 "k8s.io/api/rbac/v1"
	apiextensionsv1 "k8s.io/apiextensions-apiserver/pkg/apis/apiextensions/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/utils/ptr"
	"sigs.k8s.io/controller-runtime/pkg/client"
	gatewayv1 "sigs.k8s.io/gateway-api/apis/v1"

	"github.com/moonrakeproject/moonrake/packages/core/oci"
	"github.com/moonrakeproject/moonrake/runtimes/kubernetes/operator/internal/controller"
	"github.com/moonrakeproject/moonrake/runtimes/kubernetes/operator/internal/workload"
	v1alpha1 "github.com/moonrakeproject/moonrake/state/crd/api/v1alpha1"
)

func TestComponentCreatesInstances(t *testing.T) {
	newProject(t, "fan", "staging", "production")
	pushImage(t, "fan/api")
	comp := newComponent(t, "api", "fan", "fan/api", "main")

	eventually(t, func() error {
		for _, env := range []string{"staging", "production"} {
			inst, err := getInstance("fan-"+env, "api")
			if err != nil {
				return err
			}
			if inst.Spec.Release.Type != v1alpha1.ReleaseTrack {
				return fmt.Errorf("instance in %s: release %v", env, inst.Spec.Release)
			}
			if err := hasInstanceLabels(inst, "fan", env, "api"); err != nil {
				return err
			}
			if len(inst.OwnerReferences) != 0 {
				return fmt.Errorf("instance in %s has owner references %v; instances cannot be owned across namespaces", env, inst.OwnerReferences)
			}
		}
		return componentInstances("fan", "api", "production", "staging")()
	})

	t.Run("never overwrites an instance", func(t *testing.T) {
		inst, err := getInstance("fan-production", "api")
		if err != nil {
			t.Fatal(err)
		}
		patch := client.MergeFrom(inst.DeepCopy())
		inst.Spec.Replicas = ptr.To[int32](3)
		if err := k8s.Patch(t.Context(), inst, patch); err != nil {
			t.Fatal(err)
		}
		touch(t, comp)
		eventually(t, deploymentReplicas("fan-production", "api", 3))
	})

	t.Run("new environments get an instance", func(t *testing.T) {
		newEnvironment(t, "dev", "fan")
		eventually(t, componentInstances("fan", "api", "dev", "production", "staging"))
	})
}

func TestComponentDeletionDeletesInstances(t *testing.T) {
	newProject(t, "del", "staging", "production")
	pushImage(t, "del/api")
	comp := newComponent(t, "api", "del", "del/api", "main")
	eventually(t, componentInstances("del", "api", "production", "staging"))

	if err := k8s.Delete(t.Context(), comp); err != nil {
		t.Fatal(err)
	}
	eventually(t, func() error {
		for _, ns := range []string{"del-staging", "del-production"} {
			if _, err := getInstance(ns, "api"); !apierrors.IsNotFound(err) {
				return fmt.Errorf("instance in %s still exists: %w", ns, err)
			}
		}
		return nil
	})
	eventually(t, gone(comp))
}

func TestSameComponentNameInTwoProjects(t *testing.T) {
	newProject(t, "twa", "staging")
	newProject(t, "twb", "staging")
	pushImage(t, "twa/web")
	pushImage(t, "twb/web")
	a := newComponent(t, "web", "twa", "twa/web", "main")
	newComponent(t, "web", "twb", "twb/web", "main")
	eventually(t, componentInstances("twa", "web", "staging"))
	eventually(t, componentInstances("twb", "web", "staging"))

	for _, project := range []string{"twa", "twb"} {
		inst := mustInstance(t, project+"-staging", "web")
		if err := hasInstanceLabels(inst, project, "staging", "web"); err != nil {
			t.Error(err)
		}
	}

	// Deleting one project's Component leaves the other's instance alone.
	if err := k8s.Delete(t.Context(), a); err != nil {
		t.Fatal(err)
	}
	eventually(t, gone(a))
	if _, err := getInstance("twb-staging", "web"); err != nil {
		t.Fatalf("other project's instance was affected: %v", err)
	}
}

func TestInstanceLabelsRepaired(t *testing.T) {
	newProject(t, "lbl", "staging")
	pushImage(t, "lbl/api")
	newComponent(t, "api", "lbl", "lbl/api", "main")
	eventually(t, componentInstances("lbl", "api", "staging"))

	inst := mustInstance(t, "lbl-staging", "api")
	patch := client.MergeFrom(inst.DeepCopy())
	inst.Labels = map[string]string{v1alpha1.LabelProject: "wrong"}
	if err := k8s.Patch(t.Context(), inst, patch); err != nil {
		t.Fatal(err)
	}
	eventually(t, instanceStatus("lbl-staging", "api", func(inst *v1alpha1.Instance) error {
		return hasInstanceLabels(inst, "lbl", "staging", "api")
	}))
}

func TestInstanceDeploysTrackedTag(t *testing.T) {
	newProject(t, "trk", "staging")
	digest := pushImage(t, "trk/api")
	newComponent(t, "api", "trk", "trk/api", "main", func(c *v1alpha1.Component) {
		c.Spec.HealthCheck = &v1alpha1.HealthCheck{Path: "/healthz"}
		c.Spec.Resources = &v1alpha1.Resources{CPU: ptr.To(resource.MustParse("250m"))}
		c.Spec.Env = []v1alpha1.EnvVar{
			{Name: "MODE", Value: ptr.To("component")},
			{Name: "TOKEN", ValueFrom: &v1alpha1.EnvVarSource{SecretRef: &v1alpha1.SecretKeyRef{Name: "token", Key: "value"}}},
		}
	})
	image := fmt.Sprintf("%s/trk/api:main@%s", registryHost, digest)

	eventually(t, instanceStatus("trk-staging", "api", func(inst *v1alpha1.Instance) error {
		if inst.Status.Digest != digest || inst.Status.Image != image {
			return fmt.Errorf("digest %q image %q, want %q", inst.Status.Digest, inst.Status.Image, image)
		}
		if !meta.IsStatusConditionTrue(inst.Status.Conditions, v1alpha1.ConditionSourceReady) {
			return errors.New("SourceReady not true")
		}
		if inst.Status.Phase != v1alpha1.PhaseDeploying {
			return fmt.Errorf("phase = %s, want Deploying", inst.Status.Phase)
		}
		return nil
	}))

	t.Run("deployment", func(t *testing.T) {
		d := getDeployment(t, "trk-staging", "api")
		c := d.Spec.Template.Spec.Containers[0]
		if c.Image != image {
			t.Errorf("image = %s", c.Image)
		}
		if *d.Spec.Replicas != 1 {
			t.Errorf("replicas = %d", *d.Spec.Replicas)
		}
		if c.ReadinessProbe == nil || c.ReadinessProbe.HTTPGet.Path != "/healthz" || c.ReadinessProbe.HTTPGet.Port.IntVal != 8080 {
			t.Errorf("readiness probe = %+v", c.ReadinessProbe)
		}
		if cpu := c.Resources.Limits[corev1.ResourceCPU]; cpu.String() != "250m" {
			t.Errorf("cpu limit = %s", cpu.String())
		}
		if len(c.EnvFrom) != 1 || c.EnvFrom[0].SecretRef.Name != v1alpha1.EnvironmentVariablesSecret {
			t.Errorf("envFrom = %+v", c.EnvFrom)
		}
		if len(c.Env) != 2 || c.Env[0].Value != "component" || c.Env[1].ValueFrom.SecretKeyRef.Name != "token" {
			t.Errorf("env = %+v", c.Env)
		}
		if !metav1.IsControlledBy(d, mustInstance(t, "trk-staging", "api")) {
			t.Errorf("deployment not owned by instance: %v", d.OwnerReferences)
		}
		if d.Labels[v1alpha1.LabelProject] != "trk" || d.Labels[v1alpha1.LabelEnvironment] != "staging" {
			t.Errorf("deployment labels = %v", d.Labels)
		}
		if ptr.Deref(d.Spec.Template.Spec.AutomountServiceAccountToken, true) {
			t.Errorf("deployment automountServiceAccountToken = %v, want false", d.Spec.Template.Spec.AutomountServiceAccountToken)
		}
	})

	t.Run("internal service and outputs", func(t *testing.T) {
		var s corev1.Service
		if err := k8s.Get(t.Context(), client.ObjectKey{Namespace: "trk-staging", Name: "api"}, &s); err != nil {
			t.Fatal(err)
		}
		if s.Spec.Ports[0].Port != 8080 || s.Spec.Selector[v1alpha1.LabelComponent] != "api" {
			t.Errorf("service spec = %+v", s.Spec)
		}
		out := mustInstance(t, "trk-staging", "api").Status.Outputs
		if out == nil || out.InternalURL != "http://api.trk-staging.svc:8080" {
			t.Errorf("outputs = %+v", out)
		}
	})

	t.Run("instance env overrides component env", func(t *testing.T) {
		inst := mustInstance(t, "trk-staging", "api")
		patch := client.MergeFrom(inst.DeepCopy())
		inst.Spec.Env = []v1alpha1.EnvVar{{Name: "MODE", Value: ptr.To("instance")}}
		if err := k8s.Patch(t.Context(), inst, patch); err != nil {
			t.Fatal(err)
		}
		eventually(t, func() error {
			var d appsv1.Deployment
			if err := k8s.Get(t.Context(), client.ObjectKey{Namespace: "trk-staging", Name: "api"}, &d); err != nil {
				return err
			}
			env := d.Spec.Template.Spec.Containers[0].Env
			if len(env) != 2 || env[0].Name != "MODE" || env[0].Value != "instance" {
				return fmt.Errorf("env = %+v", env)
			}
			return nil
		})
	})

	t.Run("running once the deployment is available", func(t *testing.T) {
		markAvailable(t, "trk-staging", "api")
		eventually(t, instanceStatus("trk-staging", "api", func(inst *v1alpha1.Instance) error {
			if inst.Status.Phase != v1alpha1.PhaseRunning || inst.Status.ReadyReplicas != 1 {
				return fmt.Errorf("phase %s, ready %d", inst.Status.Phase, inst.Status.ReadyReplicas)
			}
			return readyIs(inst.Status.Conditions, metav1.ConditionTrue, v1alpha1.ReasonAvailable)
		}))
	})

	t.Run("webhook annotation resolves the tag again", func(t *testing.T) {
		newDigest := pushImage(t, "trk/api")
		inst := mustInstance(t, "trk-staging", "api")
		patch := client.MergeFrom(inst.DeepCopy())
		inst.Annotations = map[string]string{v1alpha1.AnnotationResolveRequested: "delivery-1"}
		if err := k8s.Patch(t.Context(), inst, patch); err != nil {
			t.Fatal(err)
		}
		eventually(t, instanceStatus("trk-staging", "api", func(inst *v1alpha1.Instance) error {
			if inst.Status.Digest != newDigest || inst.Status.LastResolvedRequest != "delivery-1" {
				return fmt.Errorf("digest %s, last request %q", inst.Status.Digest, inst.Status.LastResolvedRequest)
			}
			return nil
		}))
		eventually(t, deploymentImage("trk-staging", "api", fmt.Sprintf("%s/trk/api:main@%s", registryHost, newDigest)))
	})
}

func TestPinRunsExactDigest(t *testing.T) {
	newProject(t, "pin", "staging", "production")
	pushImage(t, "pin/api")
	newComponent(t, "api", "pin", "pin/api", "main")

	var staging string
	eventually(t, instanceStatus("pin-staging", "api", func(inst *v1alpha1.Instance) error {
		staging = inst.Status.Digest
		if staging == "" {
			return errors.New("staging not resolved")
		}
		return nil
	}))
	eventually(t, func() error { _, err := getInstance("pin-production", "api"); return err })

	// Promote: pin production to the digest staging runs, then move main.
	inst := mustInstance(t, "pin-production", "api")
	patch := client.MergeFrom(inst.DeepCopy())
	inst.Spec.Release = v1alpha1.Release{Type: v1alpha1.ReleasePin, Config: &v1alpha1.ReleaseConfig{Digest: staging}}
	if err := k8s.Patch(t.Context(), inst, patch); err != nil {
		t.Fatal(err)
	}
	pushImage(t, "pin/api")

	eventually(t, deploymentImage("pin-production", "api", fmt.Sprintf("%s/pin/api@%s", registryHost, staging)))

	// A webhook for the moved tag leaves the pinned instance alone.
	inst = mustInstance(t, "pin-production", "api")
	patch = client.MergeFrom(inst.DeepCopy())
	inst.Annotations = map[string]string{v1alpha1.AnnotationResolveRequested: "delivery-2"}
	if err := k8s.Patch(t.Context(), inst, patch); err != nil {
		t.Fatal(err)
	}
	eventually(t, instanceStatus("pin-production", "api", func(inst *v1alpha1.Instance) error {
		if inst.Status.ObservedGeneration != inst.Generation {
			return errors.New("not reconciled yet")
		}
		if inst.Status.Digest != staging {
			return fmt.Errorf("digest = %s, want %s", inst.Status.Digest, staging)
		}
		return nil
	}))
}

func TestComponentRefWaitsForDependency(t *testing.T) {
	newProject(t, "dep", "staging")
	pushImage(t, "dep/web")
	pushImage(t, "dep/cache")
	newComponent(t, "web", "dep", "dep/web", "main", func(c *v1alpha1.Component) {
		c.Spec.Env = []v1alpha1.EnvVar{{Name: "CACHE_URL", ValueFrom: &v1alpha1.EnvVarSource{
			ComponentRef: &v1alpha1.ComponentRef{Name: "cache", Output: v1alpha1.OutputInternalURL},
		}}}
	})

	eventually(t, instanceStatus("dep-staging", "web", func(inst *v1alpha1.Instance) error {
		if inst.Status.Phase != v1alpha1.PhasePending {
			return fmt.Errorf("phase = %s", inst.Status.Phase)
		}
		return readyIs(inst.Status.Conditions, metav1.ConditionFalse, v1alpha1.ReasonDependencyNotReady)
	}))

	newComponent(t, "cache", "dep", "dep/cache", "main", func(c *v1alpha1.Component) { c.Spec.Port = 6379 })
	eventually(t, func() error {
		var d appsv1.Deployment
		if err := k8s.Get(t.Context(), client.ObjectKey{Namespace: "dep-staging", Name: "web"}, &d); err != nil {
			return err
		}
		env := d.Spec.Template.Spec.Containers[0].Env
		if len(env) != 1 || env[0].Value != "http://cache.dep-staging.svc:6379" {
			return fmt.Errorf("env = %+v", env)
		}
		return nil
	})
}

func TestDomainsCreateHTTPRoute(t *testing.T) {
	newProject(t, "dom", "production")
	pushImage(t, "dom/api")
	newComponent(t, "api", "dom", "dom/api", "main")
	eventually(t, func() error { _, err := getInstance("dom-production", "api"); return err })

	inst := mustInstance(t, "dom-production", "api")
	patch := client.MergeFrom(inst.DeepCopy())
	inst.Spec.Domains = []string{"api.dom.test"}
	if err := k8s.Patch(t.Context(), inst, patch); err != nil {
		t.Fatal(err)
	}
	key := client.ObjectKey{Namespace: "dom-production", Name: "api"}
	var route gatewayv1.HTTPRoute
	eventually(t, func() error {
		if err := k8s.Get(t.Context(), key, &route); err != nil {
			return err
		}
		parent := route.Spec.ParentRefs[0]
		if parent.Name != "public" || ptr.Deref(parent.Namespace, "") != "gateway-system" {
			return fmt.Errorf("parentRefs = %+v", route.Spec.ParentRefs)
		}
		if len(route.Spec.Hostnames) != 1 || route.Spec.Hostnames[0] != "api.dom.test" {
			return fmt.Errorf("hostnames = %v", route.Spec.Hostnames)
		}
		backend := route.Spec.Rules[0].BackendRefs[0]
		if backend.Name != "api" || ptr.Deref(backend.Port, 0) != 8080 {
			return fmt.Errorf("backendRefs = %+v", route.Spec.Rules[0].BackendRefs)
		}
		return nil
	})

	t.Run("https url from the matching listener", func(t *testing.T) {
		eventually(t, instanceStatus("dom-production", "api", func(inst *v1alpha1.Instance) error {
			if inst.Status.URL != "https://api.dom.test" {
				return fmt.Errorf("url = %q", inst.Status.URL)
			}
			return nil
		}))
	})

	t.Run("rejected route is reported", func(t *testing.T) {
		route.Status.Parents = []gatewayv1.RouteParentStatus{{
			ParentRef:      gatewayv1.ParentReference{Namespace: ptr.To(gatewayv1.Namespace("gateway-system")), Name: "public"},
			ControllerName: "example.com/gateway",
			Conditions: []metav1.Condition{{
				Type: string(gatewayv1.RouteConditionAccepted), Status: metav1.ConditionFalse,
				Reason: "NotAllowedByListeners", Message: "namespace not allowed",
				LastTransitionTime: metav1.Now(), ObservedGeneration: route.Generation,
			}},
		}}
		if err := k8s.Status().Update(t.Context(), &route); err != nil {
			t.Fatal(err)
		}
		eventually(t, instanceStatus("dom-production", "api", func(inst *v1alpha1.Instance) error {
			return readyIs(inst.Status.Conditions, metav1.ConditionFalse, v1alpha1.ReasonRouteNotAccepted)
		}))
	})

	t.Run("removing domains removes the route", func(t *testing.T) {
		inst := mustInstance(t, "dom-production", "api")
		patch := client.MergeFrom(inst.DeepCopy())
		inst.Spec.Domains = nil
		if err := k8s.Patch(t.Context(), inst, patch); err != nil {
			t.Fatal(err)
		}
		eventually(t, gone(&gatewayv1.HTTPRoute{ObjectMeta: metav1.ObjectMeta{Namespace: key.Namespace, Name: key.Name}}))
	})
}

func TestResolveFailures(t *testing.T) {
	newProject(t, "bad", "staging")

	t.Run("missing tag fails", func(t *testing.T) {
		newComponent(t, "api", "bad", "bad/api", "nope")
		eventually(t, instanceStatus("bad-staging", "api", func(inst *v1alpha1.Instance) error {
			if inst.Status.Phase != v1alpha1.PhaseFailed {
				return fmt.Errorf("phase = %s", inst.Status.Phase)
			}
			return readyIs(inst.Status.Conditions, metav1.ConditionFalse, v1alpha1.ReasonResolveFailed)
		}))
	})

	t.Run("missing pull secret waits", func(t *testing.T) {
		pushImage(t, "bad/web")
		newComponent(t, "web", "bad", "bad/web", "main", func(c *v1alpha1.Component) {
			c.Spec.Source.Config.PullSecret = &v1alpha1.PullSecretRef{Name: "missing"}
		})
		eventually(t, instanceStatus("bad-staging", "web", func(inst *v1alpha1.Instance) error {
			if inst.Status.Phase != v1alpha1.PhasePending {
				return fmt.Errorf("phase = %s", inst.Status.Phase)
			}
			return readyIs(inst.Status.Conditions, metav1.ConditionFalse, v1alpha1.ReasonPullSecretNotFound)
		}))
	})
}

func TestPullSecretScopes(t *testing.T) {
	newProject(t, "reg", "staging")
	create(t, dockerSecret("reg", "project-pull", nil))
	create(t, dockerSecret(testOptions.OperatorNamespace, "shared-pull", map[string]string{v1alpha1.AnnotationAllowedProjects: "other, reg"}))
	create(t, dockerSecret(testOptions.OperatorNamespace, "private-pull", map[string]string{v1alpha1.AnnotationAllowedProjects: "other"}))
	create(t, &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{Namespace: "reg", Name: "opaque"},
		Type:       corev1.SecretTypeOpaque,
		Data:       map[string][]byte{"token": []byte("x")},
	})

	for _, tc := range []struct {
		component string
		ref       v1alpha1.PullSecretRef
		reason    string
	}{
		{"project", v1alpha1.PullSecretRef{Name: "project-pull"}, ""},
		{"shared", v1alpha1.PullSecretRef{Name: "shared-pull", Scope: v1alpha1.RegistryCluster}, ""},
		{"private", v1alpha1.PullSecretRef{Name: "private-pull", Scope: v1alpha1.RegistryCluster}, v1alpha1.ReasonPullSecretNotAllowed},
		{"wrongtype", v1alpha1.PullSecretRef{Name: "opaque"}, v1alpha1.ReasonPullSecretInvalid},
		{"elsewhere", v1alpha1.PullSecretRef{Name: "project-pull", Scope: v1alpha1.RegistryCluster}, v1alpha1.ReasonPullSecretNotFound},
	} {
		t.Run(tc.component, func(t *testing.T) {
			pushImage(t, "reg/"+tc.component)
			newComponent(t, tc.component, "reg", "reg/"+tc.component, "main", func(c *v1alpha1.Component) {
				c.Spec.Source.Config.PullSecret = &tc.ref
			})
			if tc.reason != "" {
				eventually(t, instanceStatus("reg-staging", tc.component, func(inst *v1alpha1.Instance) error {
					return readyIs(inst.Status.Conditions, metav1.ConditionFalse, tc.reason)
				}))
				return
			}
			eventually(t, func() error {
				d, err := deployment("reg-staging", tc.component)
				if err != nil {
					return err
				}
				pull := d.Spec.Template.Spec.ImagePullSecrets
				if len(pull) != 1 || pull[0].Name != tc.component+"-pull" {
					return fmt.Errorf("imagePullSecrets = %v", pull)
				}
				var copied corev1.Secret
				return k8s.Get(t.Context(), client.ObjectKey{Namespace: "reg-staging", Name: tc.component + "-pull"}, &copied)
			})
		})
	}
}

func TestPullSecretCleanup(t *testing.T) {
	newProject(t, "regc", "staging")
	shared := dockerSecret(testOptions.OperatorNamespace, "regc-shared-pull", map[string]string{
		v1alpha1.AnnotationAllowedProjects: "regc",
	})
	create(t, shared)
	pushImage(t, "regc/api")
	comp := newComponent(t, "api", "regc", "regc/api", "main", func(c *v1alpha1.Component) {
		c.Spec.Source.Config.PullSecret = &v1alpha1.PullSecretRef{
			Name:  shared.Name,
			Scope: v1alpha1.RegistryCluster,
		}
	})

	pullObj := &corev1.Secret{ObjectMeta: metav1.ObjectMeta{Namespace: "regc-staging", Name: "api-pull"}}
	eventually(t, func() error {
		d, err := deployment("regc-staging", "api")
		if err != nil {
			return err
		}
		if len(d.Spec.Template.Spec.ImagePullSecrets) != 1 || d.Spec.Template.Spec.ImagePullSecrets[0].Name != "api-pull" {
			return fmt.Errorf("imagePullSecrets = %v", d.Spec.Template.Spec.ImagePullSecrets)
		}
		var copied corev1.Secret
		return k8s.Get(t.Context(), client.ObjectKeyFromObject(pullObj), &copied)
	})

	t.Run("revoking project access deletes instance pull secret", func(t *testing.T) {
		var cur corev1.Secret
		if err := k8s.Get(t.Context(), client.ObjectKeyFromObject(shared), &cur); err != nil {
			t.Fatal(err)
		}
		patch := client.MergeFrom(cur.DeepCopy())
		cur.Annotations[v1alpha1.AnnotationAllowedProjects] = "other"
		if err := k8s.Patch(t.Context(), &cur, patch); err != nil {
			t.Fatal(err)
		}
		touch(t, comp)

		eventually(t, instanceStatus("regc-staging", "api", func(inst *v1alpha1.Instance) error {
			return readyIs(inst.Status.Conditions, metav1.ConditionFalse, v1alpha1.ReasonPullSecretNotAllowed)
		}))
		eventually(t, gone(pullObj))
	})

	t.Run("clearing pullSecret deletes instance pull secret and deployment imagePullSecrets", func(t *testing.T) {
		// Re-grant access so <instance>-pull is recreated first.
		var cur corev1.Secret
		if err := k8s.Get(t.Context(), client.ObjectKeyFromObject(shared), &cur); err != nil {
			t.Fatal(err)
		}
		secPatch := client.MergeFrom(cur.DeepCopy())
		cur.Annotations[v1alpha1.AnnotationAllowedProjects] = "regc"
		if err := k8s.Patch(t.Context(), &cur, secPatch); err != nil {
			t.Fatal(err)
		}
		touch(t, comp)
		eventually(t, func() error {
			var copied corev1.Secret
			return k8s.Get(t.Context(), client.ObjectKeyFromObject(pullObj), &copied)
		})

		// Clear pullSecret on the Component.
		var latestComp v1alpha1.Component
		if err := k8s.Get(t.Context(), client.ObjectKeyFromObject(comp), &latestComp); err != nil {
			t.Fatal(err)
		}
		compPatch := client.MergeFrom(latestComp.DeepCopy())
		latestComp.Spec.Source.Config.PullSecret = nil
		if err := k8s.Patch(t.Context(), &latestComp, compPatch); err != nil {
			t.Fatal(err)
		}

		eventually(t, gone(pullObj))
		eventually(t, func() error {
			d, err := deployment("regc-staging", "api")
			if err != nil {
				return err
			}
			if len(d.Spec.Template.Spec.ImagePullSecrets) != 0 {
				return fmt.Errorf("imagePullSecrets = %v, want empty", d.Spec.Template.Spec.ImagePullSecrets)
			}
			return nil
		})
	})

	t.Run("unowned secret named <instance>-pull is preserved", func(t *testing.T) {
		unowned := &corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{Namespace: "regc-staging", Name: "web-pull"},
			Type:       corev1.SecretTypeOpaque,
			Data:       map[string][]byte{"key": []byte("value")},
		}
		create(t, unowned)
		pushImage(t, "regc/web")
		newComponent(t, "web", "regc", "regc/web", "main")

		eventually(t, func() error {
			_, err := deployment("regc-staging", "web")
			return err
		})
		var got corev1.Secret
		if err := k8s.Get(t.Context(), client.ObjectKeyFromObject(unowned), &got); err != nil {
			t.Fatalf("expected unowned secret web-pull to remain, got err=%v", err)
		}
	})
}

// pushImage pushes a new random image to repo:main and returns its digest.
func pushImage(t *testing.T, repo string) string {
	t.Helper()
	img, err := random.Image(64, 1)
	if err != nil {
		t.Fatal(err)
	}
	ref, err := name.NewTag(fmt.Sprintf("%s/%s:main", registryHost, repo), name.Insecure)
	if err != nil {
		t.Fatal(err)
	}
	if err := remote.Write(ref, img); err != nil {
		t.Fatal(err)
	}
	digest, err := img.Digest()
	if err != nil {
		t.Fatal(err)
	}
	return digest.String()
}

// newProject creates a Project, waits for its namespace and creates its
// Environments there.
func newProject(t *testing.T, project string, environments ...string) *v1alpha1.Project {
	t.Helper()
	p := &v1alpha1.Project{ObjectMeta: metav1.ObjectMeta{Name: project}}
	create(t, p)
	eventually(t, projectActive(p))
	for _, env := range environments {
		newEnvironment(t, env, project)
	}
	return p
}

func newEnvironment(t *testing.T, name, project string) {
	t.Helper()
	env := &v1alpha1.Environment{ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: project}}
	create(t, env)
	eventually(t, envReady(env, metav1.ConditionTrue, v1alpha1.ReasonReconciled))
}

func newComponent(t *testing.T, compName, project, repo, tag string, edits ...func(*v1alpha1.Component)) *v1alpha1.Component {
	t.Helper()
	comp := &v1alpha1.Component{
		ObjectMeta: metav1.ObjectMeta{Name: compName, Namespace: project},
		Spec: v1alpha1.ComponentSpec{
			Source: v1alpha1.Source{
				Type: v1alpha1.SourceGitHub,
				Config: v1alpha1.SourceConfig{
					Repo:  "acme/" + project + "-" + compName,
					Image: registryHost + "/" + repo,
					Tag:   tag,
				},
			},
			Port: 8080,
		},
	}
	for _, edit := range edits {
		edit(comp)
	}
	create(t, comp)
	return comp
}

func dockerSecret(namespace, name string, annotations map[string]string) *corev1.Secret {
	return &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{Namespace: namespace, Name: name, Annotations: annotations},
		Type:       corev1.SecretTypeDockerConfigJson,
		Data:       map[string][]byte{corev1.DockerConfigJsonKey: []byte(`{"auths":{}}`)},
	}
}

func hasInstanceLabels(inst *v1alpha1.Instance, project, env, component string) error {
	l := inst.Labels
	if l[v1alpha1.LabelProject] != project || l[v1alpha1.LabelEnvironment] != env || l[v1alpha1.LabelComponent] != component {
		return fmt.Errorf("instance %s/%s labels = %v, want project %s, environment %s, component %s",
			inst.Namespace, inst.Name, l, project, env, component)
	}
	return nil
}

// touch bumps an annotation so the object's watchers reconcile.
func touch(t *testing.T, obj client.Object) {
	t.Helper()
	patch := []byte(fmt.Sprintf(`{"metadata":{"annotations":{"test/touched":"%d"}}}`, metav1.Now().UnixNano()))
	if err := k8s.Patch(t.Context(), obj, client.RawPatch("application/merge-patch+json", patch)); err != nil {
		t.Fatal(err)
	}
}

func getInstance(namespace, name string) (*v1alpha1.Instance, error) {
	var inst v1alpha1.Instance
	err := k8s.Get(context.Background(), client.ObjectKey{Namespace: namespace, Name: name}, &inst)
	return &inst, err
}

func mustInstance(t *testing.T, namespace, name string) *v1alpha1.Instance {
	t.Helper()
	inst, err := getInstance(namespace, name)
	if err != nil {
		t.Fatal(err)
	}
	return inst
}

func instanceStatus(namespace, name string, check func(*v1alpha1.Instance) error) func() error {
	return func() error {
		inst, err := getInstance(namespace, name)
		if err != nil {
			return err
		}
		return check(inst)
	}
}

func componentInstances(project, name string, want ...string) func() error {
	return func() error {
		var comp v1alpha1.Component
		if err := k8s.Get(context.Background(), client.ObjectKey{Namespace: project, Name: name}, &comp); err != nil {
			return err
		}
		if !slices.Equal(comp.Status.Instances, want) {
			return fmt.Errorf("instances = %v, want %v", comp.Status.Instances, want)
		}
		return readyIs(comp.Status.Conditions, metav1.ConditionTrue, v1alpha1.ReasonReconciled)
	}
}

func deployment(namespace, name string) (*appsv1.Deployment, error) {
	var d appsv1.Deployment
	err := k8s.Get(context.Background(), client.ObjectKey{Namespace: namespace, Name: name}, &d)
	return &d, err
}

func getDeployment(t *testing.T, namespace, name string) *appsv1.Deployment {
	t.Helper()
	d, err := deployment(namespace, name)
	if err != nil {
		t.Fatal(err)
	}
	return d
}

func deploymentImage(namespace, name, want string) func() error {
	return func() error {
		d, err := deployment(namespace, name)
		if err != nil {
			return err
		}
		if got := d.Spec.Template.Spec.Containers[0].Image; got != want {
			return fmt.Errorf("image = %s, want %s", got, want)
		}
		return nil
	}
}

func deploymentReplicas(namespace, name string, want int32) func() error {
	return func() error {
		d, err := deployment(namespace, name)
		if err != nil {
			return err
		}
		if got := ptr.Deref(d.Spec.Replicas, 0); got != want {
			return fmt.Errorf("replicas = %d, want %d", got, want)
		}
		return nil
	}
}

// markAvailable does the deployment controller's job, which envtest does not
// run: it reports every replica as updated and available.
func markAvailable(t *testing.T, namespace, name string) {
	t.Helper()
	eventually(t, func() error {
		var d appsv1.Deployment
		if err := k8s.Get(context.Background(), client.ObjectKey{Namespace: namespace, Name: name}, &d); err != nil {
			return err
		}
		n := ptr.Deref(d.Spec.Replicas, 1)
		d.Status = appsv1.DeploymentStatus{
			ObservedGeneration: d.Generation,
			Replicas:           n,
			UpdatedReplicas:    n,
			ReadyReplicas:      n,
			AvailableReplicas:  n,
			Conditions: []appsv1.DeploymentCondition{{
				Type: appsv1.DeploymentAvailable, Status: corev1.ConditionTrue, Reason: "MinimumReplicasAvailable",
			}},
		}
		err := k8s.Status().Update(context.Background(), &d)
		if apierrors.IsConflict(err) {
			return err
		}
		if err != nil {
			t.Fatal(err)
		}
		return nil
	})
}

func markStatefulSetAvailable(t *testing.T, namespace, name string) {
	t.Helper()
	eventually(t, func() error {
		var s appsv1.StatefulSet
		if err := k8s.Get(context.Background(), client.ObjectKey{Namespace: namespace, Name: name}, &s); err != nil {
			return err
		}
		n := ptr.Deref(s.Spec.Replicas, 1)
		s.Status = appsv1.StatefulSetStatus{
			ObservedGeneration: s.Generation,
			Replicas:           n,
			UpdatedReplicas:    n,
			ReadyReplicas:      n,
			AvailableReplicas:  n,
		}
		err := k8s.Status().Update(context.Background(), &s)
		if apierrors.IsConflict(err) {
			return err
		}
		if err != nil {
			t.Fatal(err)
		}
		return nil
	})
}

func pushComponentPlugin(
	t *testing.T,
	repoTag string,
	manifest *oci.Manifest,
	migrations map[string][]byte,
) string {
	t.Helper()
	input := oci.ArtifactInput{
		Manifest: manifest,
	}
	if len(migrations) > 0 {
		migBytes, err := oci.BuildTarGz(migrations)
		if err != nil {
			t.Fatalf("build migrations layer: %v", err)
		}
		input.Migrations = migBytes
	}
	ref := registryHost + "/" + repoTag
	if _, err := oci.Push(t.Context(), ref, input, oci.PushOptions{Insecure: true}); err != nil {
		t.Fatalf("push component plugin %s: %v", ref, err)
	}
	return ref
}

func installReadyPlugin(t *testing.T, name, ref string, scope v1alpha1.PluginScope) *v1alpha1.Plugin {
	t.Helper()
	p := &v1alpha1.Plugin{
		ObjectMeta: metav1.ObjectMeta{Name: name},
		Spec: v1alpha1.PluginSpec{
			Ref:   ref,
			Scope: scope,
		},
	}
	create(t, p)
	eventually(t, func() error {
		if err := k8s.Get(t.Context(), client.ObjectKeyFromObject(p), p); err != nil {
			return err
		}
		if p.Status.Phase != v1alpha1.PluginPhaseReady {
			return fmt.Errorf("plugin %s phase=%s conditions=%+v", name, p.Status.Phase, p.Status.Conditions)
		}
		return nil
	})
	return p
}

func TestPluginComponentDeployOutputsWiringAndDelete(t *testing.T) {
	ctx := t.Context()
	newProject(t, "pgproj", "staging")

	pgSchemaV1 := json.RawMessage(`{
		"$schema": "https://json-schema.org/draft/2020-12/schema",
		"type": "object",
		"required": ["version", "storageSize"],
		"properties": {
			"version": { "type": "string", "enum": ["15", "16"] },
			"storageSize": { "type": "string", "pattern": "^[0-9]+Gi$" },
			"replicas": { "type": "integer", "minimum": 1 }
		},
		"additionalProperties": false
	}`)
	workerSchema := json.RawMessage(`{
		"$schema": "https://json-schema.org/draft/2020-12/schema",
		"type": "object",
		"required": ["databaseUrl"],
		"properties": {
			"databaseUrl": { "type": "string" }
		}
	}`)

	ref := pushComponentPlugin(t, "plugins/pgstack:1.0.0", &oci.Manifest{
		Name:             "pgstack",
		Version:          "1.0.0",
		PluginAPIVersion: "1.0",
		ComponentTypes: []oci.ComponentTypeManifest{
			{
				ID:             "postgres",
				DisplayName:    "PostgreSQL",
				SchemaVersion:  1,
				SettingsSchema: pgSchemaV1,
				Workload: oci.WorkloadSpec{
					Kind:     oci.WorkloadKindStateful,
					Image:    `{{ imageRef "postgres" .settings.version }}`,
					Replicas: `{{ .settings.replicas | default 1 }}`,
					Env: map[string]oci.WorkloadEnvValue{
						"POSTGRES_USER":     {Value: "pguser"},
						"POSTGRES_DB":       {Value: "appdb"},
						"POSTGRES_PASSWORD": {Value: "{{.secrets.password}}"},
					},
					Ports: []oci.WorkloadPort{
						{Name: "pg", Port: "5432"},
					},
					Secrets: map[string]oci.WorkloadSecretSpec{
						"password": {Generate: oci.SecretGenerateAlphanumeric, Length: 24},
					},
					Volumes: []oci.WorkloadVolume{
						{Name: "data", MountPath: "/var/lib/postgresql/data", Size: "{{.settings.storageSize}}"},
					},
				},
				Outputs: []oci.OutputManifest{
					{Name: "PGHOST", Value: "{{.service.host}}"},
					{Name: "PGPORT", Value: "{{.service.port.pg}}"},
					{Name: "PGUSER", Value: "pguser"},
					{Name: "PGDATABASE", Value: "appdb"},
					{Name: "PGPASSWORD", Sensitive: true, Value: "{{.secrets.password}}"},
					{
						Name:      "DATABASE_URL",
						Sensitive: true,
						Value:     "postgres://{{.outputs.PGUSER}}:{{.outputs.PGPASSWORD}}@{{.outputs.PGHOST}}:{{.outputs.PGPORT}}/{{.outputs.PGDATABASE}}",
					},
				},
			},
			{
				ID:             "worker",
				DisplayName:    "Worker",
				SchemaVersion:  1,
				SettingsSchema: workerSchema,
				Workload: oci.WorkloadSpec{
					Kind:           oci.WorkloadKindStateless,
					Image:          "ghcr.io/acme/worker:1.0.0",
					InheritEnvVars: true,
					Env: map[string]oci.WorkloadEnvValue{
						"CONFIG_DB_URL": {Value: "{{.settings.databaseUrl}}"},
					},
				},
			},
		},
	}, nil)

	installReadyPlugin(t, "pgstack", ref, v1alpha1.PluginScope{Type: v1alpha1.PluginScopeCluster})

	// Create plugin-backed consumer Component referencing ${{ postgres.DATABASE_URL }} in settings
	// AND env[].valueFrom.componentRef, plus a legacy app Component referencing postgres.DATABASE_URL
	// BEFORE creating postgres, so both start Pending with DependencyNotReady.
	workerComp := &v1alpha1.Component{
		ObjectMeta: metav1.ObjectMeta{Namespace: "pgproj", Name: "job-runner"},
		Spec: v1alpha1.ComponentSpec{
			Plugin:        "pgstack",
			ComponentType: "worker",
			Settings:      &apiextensionsv1.JSON{Raw: []byte(`{"databaseUrl":"${{ postgres.DATABASE_URL }}"}`)},
			Env: []v1alpha1.EnvVar{
				{Name: "DB_URL_ENV", ValueFrom: &v1alpha1.EnvVarSource{ComponentRef: &v1alpha1.ComponentRef{Name: "postgres", Output: "DATABASE_URL"}}},
				{Name: "DB_HOST", ValueFrom: &v1alpha1.EnvVarSource{ComponentRef: &v1alpha1.ComponentRef{Name: "postgres", Output: "PGHOST"}}},
			},
		},
	}
	create(t, workerComp)

	pushImage(t, "pgproj/api")
	newComponent(t, "api", "pgproj", "pgproj/api", "main", func(c *v1alpha1.Component) {
		c.Spec.Env = []v1alpha1.EnvVar{
			{Name: "DATABASE_URL", ValueFrom: &v1alpha1.EnvVarSource{ComponentRef: &v1alpha1.ComponentRef{Name: "postgres", Output: "DATABASE_URL"}}},
			{Name: "PG_HOST", Value: ptr.To("${{ postgres.PGHOST }}")},
		}
	})

	eventually(t, instanceStatus("pgproj-staging", "job-runner", func(inst *v1alpha1.Instance) error {
		if inst.Status.Phase != v1alpha1.PhasePending {
			return fmt.Errorf("worker phase=%s, want Pending", inst.Status.Phase)
		}
		return readyIs(inst.Status.Conditions, metav1.ConditionFalse, v1alpha1.ReasonDependencyNotReady)
	}))
	eventually(t, instanceStatus("pgproj-staging", "api", func(inst *v1alpha1.Instance) error {
		if inst.Status.Phase != v1alpha1.PhasePending {
			return fmt.Errorf("api phase=%s, want Pending", inst.Status.Phase)
		}
		return readyIs(inst.Status.Conditions, metav1.ConditionFalse, v1alpha1.ReasonDependencyNotReady)
	}))

	// Now create plugin-backed postgres Component (no source, no port).
	pgComp := &v1alpha1.Component{
		ObjectMeta: metav1.ObjectMeta{Namespace: "pgproj", Name: "postgres"},
		Spec: v1alpha1.ComponentSpec{
			Plugin:        "pgstack",
			ComponentType: "postgres",
			Settings:      &apiextensionsv1.JSON{Raw: []byte(`{"version":"16","storageSize":"20Gi","replicas":1}`)},
		},
	}
	create(t, pgComp)

	// Verify operator created StatefulSet, Service, immutable <instance>-secrets, outputs Secret, and UI RBAC.
	var initialPassword string
	eventually(t, func() error {
		var sts appsv1.StatefulSet
		if err := k8s.Get(ctx, client.ObjectKey{Namespace: "pgproj-staging", Name: "postgres"}, &sts); err != nil {
			return err
		}
		if sts.Spec.Template.Spec.Containers[0].Image != "postgres:16" {
			return fmt.Errorf("statefulset image = %q, want postgres:16", sts.Spec.Template.Spec.Containers[0].Image)
		}
		var svc corev1.Service
		if err := k8s.Get(ctx, client.ObjectKey{Namespace: "pgproj-staging", Name: "postgres"}, &svc); err != nil {
			return err
		}
		if len(svc.Spec.Ports) != 1 || svc.Spec.Ports[0].Port != 5432 {
			return fmt.Errorf("service ports = %+v", svc.Spec.Ports)
		}
		var sec corev1.Secret
		if err := k8s.Get(ctx, client.ObjectKey{Namespace: "pgproj-staging", Name: workload.SecretsSecretName("postgres")}, &sec); err != nil {
			return err
		}
		initialPassword = string(sec.Data["password"])
		if len(initialPassword) != 24 {
			return fmt.Errorf("generated password len = %d, want 24", len(initialPassword))
		}
		return nil
	})

	// Create a simulated Pod for postgres so Instance.status.runtime.pods is populated, and mark StatefulSet ready.
	create(t, &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{
			Namespace: "pgproj-staging",
			Name:      "postgres-0",
			Labels:    workload.SelectorLabels("postgres", "postgres"),
		},
		Spec: corev1.PodSpec{
			Containers: []corev1.Container{{Name: "postgres", Image: "postgres:16"}},
		},
	})
	markStatefulSetAvailable(t, "pgproj-staging", "postgres")

	wantDSN := fmt.Sprintf("postgres://pguser:%s@postgres.pgproj-staging.svc:5432/appdb", initialPassword)

	// Postgres instance becomes Running with plaintext outputs in status, sensitive outputs in postgres-outputs Secret,
	// runtime summary populated, and revision 1 recorded.
	eventually(t, instanceStatus("pgproj-staging", "postgres", func(inst *v1alpha1.Instance) error {
		if inst.Status.Phase != v1alpha1.PhaseRunning {
			return fmt.Errorf("postgres phase=%s conditions=%+v", inst.Status.Phase, inst.Status.Conditions)
		}
		if inst.Status.ComponentOutputs["PGHOST"].Value != "postgres.pgproj-staging.svc" {
			return fmt.Errorf("PGHOST = %+v", inst.Status.ComponentOutputs["PGHOST"])
		}
		if inst.Status.ComponentOutputs["PGPORT"].Value != "5432" {
			return fmt.Errorf("PGPORT = %+v", inst.Status.ComponentOutputs["PGPORT"])
		}
		if !inst.Status.ComponentOutputs["PGPASSWORD"].Sensitive || inst.Status.ComponentOutputs["PGPASSWORD"].Value != "" {
			return fmt.Errorf("PGPASSWORD leaked or not sensitive: %+v", inst.Status.ComponentOutputs["PGPASSWORD"])
		}
		if !inst.Status.ComponentOutputs["DATABASE_URL"].Sensitive || inst.Status.ComponentOutputs["DATABASE_URL"].Value != "" {
			return fmt.Errorf("DATABASE_URL leaked or not sensitive: %+v", inst.Status.ComponentOutputs["DATABASE_URL"])
		}
		if inst.Status.Runtime == nil || inst.Status.Runtime.Revision != 1 || inst.Status.Runtime.ReadyReplicas != 1 || len(inst.Status.Runtime.Pods) != 1 || inst.Status.Runtime.Pods[0].Name != "postgres-0" {
			return fmt.Errorf("unexpected runtime status: %+v", inst.Status.Runtime)
		}
		if len(inst.Status.Revisions) != 1 || inst.Status.Revisions[0].Revision != 1 || inst.Status.Revisions[0].Image != "postgres:16" {
			return fmt.Errorf("unexpected revisions: %+v", inst.Status.Revisions)
		}
		return nil
	}))

	// Apply per-environment override on postgres instance (version: 15) -> StatefulSet updates to postgres:15,
	// revision advances to 2, AND generated password in postgres-secrets remains immutable!
	pgInst := mustInstance(t, "pgproj-staging", "postgres")
	patch := client.MergeFrom(pgInst.DeepCopy())
	pgInst.Spec.Settings = &apiextensionsv1.JSON{Raw: []byte(`{"version":"15"}`)}
	if err := k8s.Patch(ctx, pgInst, patch); err != nil {
		t.Fatal(err)
	}
	eventually(t, func() error {
		var sts appsv1.StatefulSet
		if err := k8s.Get(ctx, client.ObjectKey{Namespace: "pgproj-staging", Name: "postgres"}, &sts); err != nil {
			return err
		}
		if sts.Spec.Template.Spec.Containers[0].Image != "postgres:15" {
			return fmt.Errorf("waiting for postgres:15, got %q", sts.Spec.Template.Spec.Containers[0].Image)
		}
		inst, err := getInstance("pgproj-staging", "postgres")
		if err != nil {
			return err
		}
		if len(inst.Status.Revisions) != 2 || inst.Status.Revisions[1].Revision != 2 || inst.Status.Revisions[1].Image != "postgres:15" {
			return fmt.Errorf("waiting for revision 2, got %+v", inst.Status.Revisions)
		}
		return nil
	})
	var secAfter corev1.Secret
	if err := k8s.Get(ctx, client.ObjectKey{Namespace: "pgproj-staging", Name: workload.SecretsSecretName("postgres")}, &secAfter); err != nil {
		t.Fatal(err)
	}
	if string(secAfter.Data["password"]) != initialPassword {
		t.Fatal("generated password in postgres-secrets was rotated across reconciles")
	}

	// Verify postgres-outputs Secret and least-privilege UI Role/RoleBinding.
	var outSecret corev1.Secret
	if err := k8s.Get(ctx, client.ObjectKey{Namespace: "pgproj-staging", Name: workload.OutputsSecretName("postgres")}, &outSecret); err != nil {
		t.Fatalf("get postgres-outputs secret: %v", err)
	}
	if string(outSecret.Data["DATABASE_URL"]) != wantDSN || string(outSecret.Data["PGPASSWORD"]) != initialPassword {
		t.Fatalf("unexpected postgres-outputs data: %v", outSecret.Data)
	}
	pgInstRef := mustInstance(t, "pgproj-staging", "postgres")
	outputsRBACName := controller.OutputsUIRBACName("postgres")
	var outRole rbacv1.Role
	if err := k8s.Get(ctx, client.ObjectKey{Namespace: "pgproj-staging", Name: outputsRBACName}, &outRole); err != nil {
		t.Fatalf("get outputs ui role: %v", err)
	}
	if !metav1.IsControlledBy(&outRole, pgInstRef) ||
		!slices.Equal(outRole.Rules[0].ResourceNames, []string{workload.OutputsSecretName("postgres")}) {
		t.Fatalf("unexpected outputs ui role: %+v", outRole)
	}
	var outRB rbacv1.RoleBinding
	if err := k8s.Get(ctx, client.ObjectKey{Namespace: "pgproj-staging", Name: outputsRBACName}, &outRB); err != nil {
		t.Fatalf("get outputs ui rolebinding: %v", err)
	}

	// Plugin consumer job-runner resolves ${{ postgres.DATABASE_URL }} into its native Deployment
	// without leaking it into Component.spec.settings or Instance.status.revisions, and wires env via secretKeyRef.
	eventually(t, func() error {
		d, err := deployment("pgproj-staging", "job-runner")
		if err != nil {
			return err
		}
		envByName := map[string]corev1.EnvVar{}
		for _, ev := range d.Spec.Template.Spec.Containers[0].Env {
			envByName[ev.Name] = ev
		}
		if envByName["CONFIG_DB_URL"].Value != wantDSN {
			return fmt.Errorf("CONFIG_DB_URL = %q, want %q", envByName["CONFIG_DB_URL"].Value, wantDSN)
		}
		if envByName["DB_URL_ENV"].Value != "" || envByName["DB_URL_ENV"].ValueFrom == nil ||
			envByName["DB_URL_ENV"].ValueFrom.SecretKeyRef.Name != "postgres-outputs" ||
			envByName["DB_URL_ENV"].ValueFrom.SecretKeyRef.Key != "DATABASE_URL" {
			return fmt.Errorf("DB_URL_ENV must use secretKeyRef, got %+v", envByName["DB_URL_ENV"])
		}
		if envByName["DB_HOST"].Value != "postgres.pgproj-staging.svc" {
			return fmt.Errorf("DB_HOST = %+v", envByName["DB_HOST"])
		}
		return nil
	})
	var storedWorkerComp v1alpha1.Component
	if err := k8s.Get(ctx, client.ObjectKeyFromObject(workerComp), &storedWorkerComp); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(storedWorkerComp.Spec.Settings.Raw), initialPassword) {
		t.Fatalf("sensitive output leaked into Component.spec.settings: %s", storedWorkerComp.Spec.Settings.Raw)
	}
	workerInst := mustInstance(t, "pgproj-staging", "job-runner")
	if len(workerInst.Status.Revisions) > 0 && strings.Contains(string(workerInst.Status.Revisions[0].Settings.Raw), initialPassword) {
		t.Fatalf("sensitive output leaked into Instance.status.revisions: %s", workerInst.Status.Revisions[0].Settings.Raw)
	}

	// Legacy app consumer Deployment receives secretKeyRef to postgres-outputs (never plaintext secret).
	eventually(t, func() error {
		d, err := deployment("pgproj-staging", "api")
		if err != nil {
			return err
		}
		env := d.Spec.Template.Spec.Containers[0].Env
		if len(env) != 2 {
			return fmt.Errorf("api env = %+v", env)
		}
		if env[0].Value != "" || env[0].ValueFrom == nil || env[0].ValueFrom.SecretKeyRef == nil ||
			env[0].ValueFrom.SecretKeyRef.Name != "postgres-outputs" || env[0].ValueFrom.SecretKeyRef.Key != "DATABASE_URL" {
			return fmt.Errorf("api DATABASE_URL env = %+v", env[0])
		}
		if env[1].Value != "postgres.pgproj-staging.svc" {
			return fmt.Errorf("api PG_HOST env = %+v", env[1])
		}
		return nil
	})

	// Invalid settings update sets InvalidSettings WITHOUT mutating the running StatefulSet.
	if err := k8s.Get(ctx, client.ObjectKeyFromObject(pgComp), pgComp); err != nil {
		t.Fatal(err)
	}
	badPatch := client.MergeFrom(pgComp.DeepCopy())
	pgComp.Spec.Settings = &apiextensionsv1.JSON{Raw: []byte(`{"version":"14","storageSize":"not-valid"}`)}
	if err := k8s.Patch(ctx, pgComp, badPatch); err != nil {
		t.Fatal(err)
	}
	eventually(t, instanceStatus("pgproj-staging", "postgres", func(inst *v1alpha1.Instance) error {
		if inst.Status.Phase != v1alpha1.PhaseFailed {
			return fmt.Errorf("phase=%s, want Failed", inst.Status.Phase)
		}
		return readyIs(inst.Status.Conditions, metav1.ConditionFalse, v1alpha1.ReasonInvalidSettings)
	}))
	var stsAfterInvalid appsv1.StatefulSet
	if err := k8s.Get(ctx, client.ObjectKey{Namespace: "pgproj-staging", Name: "postgres"}, &stsAfterInvalid); err != nil {
		t.Fatal(err)
	}
	if stsAfterInvalid.Spec.Template.Spec.Containers[0].Image != "postgres:15" {
		t.Fatalf("StatefulSet mutated during InvalidSettings: image=%q", stsAfterInvalid.Spec.Template.Spec.Containers[0].Image)
	}

	// Deleting the Component cleans up its Instance and outputs UI RBAC cleanly.
	if err := k8s.Delete(ctx, pgComp); err != nil {
		t.Fatal(err)
	}
	eventually(t, func() error {
		if err := k8s.Get(ctx, client.ObjectKey{Namespace: "pgproj-staging", Name: outputsRBACName}, &outRole); !apierrors.IsNotFound(err) {
			return fmt.Errorf("expected outputs ui role deleted, err=%w", err)
		}
		if err := k8s.Get(ctx, client.ObjectKey{Namespace: "pgproj-staging", Name: outputsRBACName}, &outRB); !apierrors.IsNotFound(err) {
			return fmt.Errorf("expected outputs ui rolebinding deleted, err=%w", err)
		}
		return gone(pgComp)()
	})
}

func TestPluginUpgradeAutomaticSchemaMigration(t *testing.T) {
	ctx := t.Context()
	newProject(t, "migproj", "prod", "staging")

	schemaV1 := json.RawMessage(`{
		"$schema": "https://json-schema.org/draft/2020-12/schema",
		"type": "object",
		"required": ["storage", "tier"],
		"properties": {
			"storage": { "type": "string" },
			"tier": { "type": "string", "enum": ["small", "large"] }
		},
		"additionalProperties": false
	}`)
	refV1 := pushComponentPlugin(t, "plugins/migdb:1.0.0", &oci.Manifest{
		Name:             "migdb",
		Version:          "1.0.0",
		PluginAPIVersion: "1.0",
		ComponentTypes: []oci.ComponentTypeManifest{
			{
				ID:             "db",
				DisplayName:    "DB",
				SchemaVersion:  1,
				SettingsSchema: schemaV1,
				Workload: oci.WorkloadSpec{
					Kind:  oci.WorkloadKindStateless,
					Image: "ghcr.io/acme/db:1.0.0",
					Env: map[string]oci.WorkloadEnvValue{
						"STORAGE": {Value: "{{.settings.storage}}"},
						"TIER":    {Value: "{{.settings.tier}}"},
					},
				},
			},
		},
	}, nil)

	plugin := installReadyPlugin(t, "migdb", refV1, v1alpha1.PluginScope{
		Type:     v1alpha1.PluginScopeProjects,
		Projects: []string{"migproj"},
	})
	if plugin.Status.BackendEndpoint != "" {
		t.Fatalf("expected backend-less plugin, got BackendEndpoint=%q", plugin.Status.BackendEndpoint)
	}

	comp := &v1alpha1.Component{
		ObjectMeta: metav1.ObjectMeta{Namespace: "migproj", Name: "main-db"},
		Spec: v1alpha1.ComponentSpec{
			Plugin:        "migdb",
			ComponentType: "db",
			SchemaVersion: 1,
			Settings:      &apiextensionsv1.JSON{Raw: []byte(`{"storage":"25Gi","tier":"small"}`)},
		},
	}
	create(t, comp)

	eventually(t, func() error {
		d, err := deployment("migproj-prod", "main-db")
		if err != nil {
			return err
		}
		if d.Spec.Template.Spec.Containers[0].Image != "ghcr.io/acme/db:1.0.0" {
			return fmt.Errorf("image = %q", d.Spec.Template.Spec.Containers[0].Image)
		}
		return nil
	})
	markAvailable(t, "migproj-prod", "main-db")

	// Apply a per-environment v1 override on prod AND an empty {} v1 override on staging.
	prodInst := mustInstance(t, "migproj-prod", "main-db")
	overridePatch := client.MergeFrom(prodInst.DeepCopy())
	prodInst.Spec.Settings = &apiextensionsv1.JSON{Raw: []byte(`{"storage":"50Gi"}`)}
	prodInst.Spec.SchemaVersion = 1
	if err := k8s.Patch(ctx, prodInst, overridePatch); err != nil {
		t.Fatal(err)
	}
	stagingInst := mustInstance(t, "migproj-staging", "main-db")
	emptyOverridePatch := client.MergeFrom(stagingInst.DeepCopy())
	stagingInst.Spec.Settings = &apiextensionsv1.JSON{Raw: []byte(`{}`)}
	stagingInst.Spec.SchemaVersion = 1
	if err := k8s.Patch(ctx, stagingInst, emptyOverridePatch); err != nil {
		t.Fatal(err)
	}
	eventually(t, func() error {
		d, err := deployment("migproj-prod", "main-db")
		if err != nil {
			return err
		}
		for _, ev := range d.Spec.Template.Spec.Containers[0].Env {
			if ev.Name == "STORAGE" && ev.Value == "50Gi" {
				return nil
			}
		}
		return fmt.Errorf("waiting for STORAGE=50Gi in deployment env: %+v", d.Spec.Template.Spec.Containers[0].Env)
	})

	// Upgrade Plugin to v2.0.0 with schemaVersion 2 and bundled gojq migrations.
	schemaV2 := json.RawMessage(`{
		"$schema": "https://json-schema.org/draft/2020-12/schema",
		"type": "object",
		"required": ["storageSize", "tier", "backupEnabled"],
		"properties": {
			"storageSize": { "type": "string" },
			"tier": { "type": "string", "enum": ["starter", "enterprise"] },
			"backupEnabled": { "type": "boolean" }
		},
		"additionalProperties": false
	}`)
	migrationsV2 := map[string][]byte{
		"meta/_journal.json": []byte(`{
			"version": "1",
			"entries": [
				{"componentType": "db", "schemaVersion": 1, "tag": "0001_initial", "when": 1733900000000},
				{"componentType": "db", "schemaVersion": 2, "tag": "0002_rename_storage", "script": "db/0002_rename_storage.jq", "when": 1733900060000}
			]
		}`),
		"db/0002_rename_storage.jq": []byte(`
			.storageSize = .storage | del(.storage)
			| .tier = (if .tier == "small" then "starter" elif .tier == "large" then "enterprise" else .tier end)
			| (if .tier != null then .backupEnabled = (.backupEnabled // true) else . end)
		`),
	}
	refV2 := pushComponentPlugin(t, "plugins/migdb:2.0.0", &oci.Manifest{
		Name:             "migdb",
		Version:          "2.0.0",
		PluginAPIVersion: "1.0",
		ComponentTypes: []oci.ComponentTypeManifest{
			{
				ID:             "db",
				DisplayName:    "DB",
				SchemaVersion:  2,
				SettingsSchema: schemaV2,
				Workload: oci.WorkloadSpec{
					Kind:  oci.WorkloadKindStateless,
					Image: "ghcr.io/acme/db:2.0.0",
					Env: map[string]oci.WorkloadEnvValue{
						"STORAGE_SIZE": {Value: "{{.settings.storageSize}}"},
						"TIER":         {Value: "{{.settings.tier}}"},
						"BACKUP":       {When: ".backupEnabled", Value: "on"},
					},
				},
			},
		},
	}, migrationsV2)

	eventually(t, func() error {
		if err := k8s.Get(ctx, client.ObjectKeyFromObject(plugin), plugin); err != nil {
			return err
		}
		plugin.Spec.Ref = refV2
		return k8s.Update(ctx, plugin)
	})

	// Verify Component & Instances migrated v1 -> v2 and Deployment reconciled with v2 settings.
	eventually(t, func() error {
		var cur v1alpha1.Component
		if err := k8s.Get(ctx, client.ObjectKeyFromObject(comp), &cur); err != nil {
			return err
		}
		if cur.Spec.SchemaVersion != 2 {
			return fmt.Errorf("component schemaVersion = %d, want 2 (conditions=%+v)", cur.Spec.SchemaVersion, cur.Status.Conditions)
		}
		backup := cur.Annotations[v1alpha1.AnnotationPreMigrationBackup]
		if !strings.Contains(backup, `"storage"`) {
			return fmt.Errorf("pre-migration backup = %q, want original v1 settings", backup)
		}
		versionedBackup := cur.Annotations[v1alpha1.SettingsBackupAnnotation(1)]
		if !strings.Contains(versionedBackup, `"storage"`) {
			return fmt.Errorf("versioned backup = %q", versionedBackup)
		}
		return readyIs(cur.Status.Conditions, metav1.ConditionTrue, v1alpha1.ReasonReconciled)
	})

	eventually(t, func() error {
		d, err := deployment("migproj-prod", "main-db")
		if err != nil {
			return err
		}
		if d.Spec.Template.Spec.Containers[0].Image != "ghcr.io/acme/db:2.0.0" {
			return fmt.Errorf("waiting for v2 image, got %q", d.Spec.Template.Spec.Containers[0].Image)
		}
		envByName := map[string]string{}
		for _, ev := range d.Spec.Template.Spec.Containers[0].Env {
			envByName[ev.Name] = ev.Value
		}
		if envByName["STORAGE_SIZE"] != "50Gi" || envByName["TIER"] != "starter" || envByName["BACKUP"] != "on" {
			return fmt.Errorf("v2 deployment env = %+v", envByName)
		}
		return nil
	})

	eventually(t, instanceStatus("migproj-staging", "main-db", func(inst *v1alpha1.Instance) error {
		if inst.Spec.SchemaVersion != 2 {
			return fmt.Errorf("staging instance schemaVersion = %d, want 2", inst.Spec.SchemaVersion)
		}
		var ov map[string]any
		if err := json.Unmarshal(inst.Spec.Settings.Raw, &ov); err != nil {
			return err
		}
		if len(ov) != 0 {
			return fmt.Errorf("staging empty override polluted after migration: %+v", ov)
		}
		return nil
	}))

	// Verify PluginNotInScope when a Component in an out-of-scope project references migdb.
	newProject(t, "otherproj", "prod")
	outComp := &v1alpha1.Component{
		ObjectMeta: metav1.ObjectMeta{Namespace: "otherproj", Name: "blocked-db"},
		Spec: v1alpha1.ComponentSpec{
			Plugin:        "migdb",
			ComponentType: "db",
			Settings:      &apiextensionsv1.JSON{Raw: []byte(`{"storageSize":"10Gi","tier":"starter","backupEnabled":true}`)},
		},
	}
	create(t, outComp)
	eventually(t, instanceStatus("otherproj-prod", "blocked-db", func(inst *v1alpha1.Instance) error {
		if inst.Status.Phase != v1alpha1.PhaseFailed {
			return fmt.Errorf("phase=%s, want Failed", inst.Status.Phase)
		}
		return readyIs(inst.Status.Conditions, metav1.ConditionFalse, v1alpha1.ReasonPluginNotInScope)
	}))
}

func TestCompositeSensitiveEnvUsesSecretKeyRefHelpers(t *testing.T) {
	ctx := t.Context()
	newProject(t, "compsec", "staging")

	ref := pushComponentPlugin(t, "plugins/compsec-stack:1.0.0", &oci.Manifest{
		Name:             "compsec-stack",
		Version:          "1.0.0",
		PluginAPIVersion: "1.0",
		ComponentTypes: []oci.ComponentTypeManifest{
			{
				ID:          "db",
				DisplayName: "DB",
				Workload: oci.WorkloadSpec{
					Kind:  oci.WorkloadKindStateless,
					Image: "postgres:16",
					Ports: []oci.WorkloadPort{{Name: "pg", Port: "5432"}},
					Secrets: map[string]oci.WorkloadSecretSpec{
						"password": {Generate: oci.SecretGenerateAlphanumeric, Length: 24},
						"token":    {Generate: oci.SecretGenerateAlphanumeric, Length: 20},
					},
				},
				Outputs: []oci.OutputManifest{
					{Name: "PGHOST", Value: "{{.service.host}}"},
					{Name: "PGPASSWORD", Sensitive: true, Value: "{{.secrets.password}}"},
					{Name: "ADMIN_TOKEN", Sensitive: true, Value: "{{.secrets.token}}"},
				},
			},
			{
				ID:          "worker",
				DisplayName: "Worker",
				Workload: oci.WorkloadSpec{
					Kind:           oci.WorkloadKindStateless,
					Image:          "ghcr.io/acme/worker:1.0.0",
					InheritEnvVars: true,
					Env: map[string]oci.WorkloadEnvValue{
						// Defined by the plugin and overridden via Component.Spec.Env below
						// to verify helper vars still precede the overridden var.
						"DATABASE_URL": {Value: "postgres://default"},
						"LOG_LEVEL":    {Value: "info"},
					},
				},
			},
		},
	}, nil)

	installReadyPlugin(t, "compsec-stack", ref, v1alpha1.PluginScope{Type: v1alpha1.PluginScopeCluster})

	dbComp := &v1alpha1.Component{
		ObjectMeta: metav1.ObjectMeta{Namespace: "compsec", Name: "db"},
		Spec: v1alpha1.ComponentSpec{
			Plugin:        "compsec-stack",
			ComponentType: "db",
		},
	}
	create(t, dbComp)

	var secretPassword, secretToken string
	eventually(t, func() error {
		var sec corev1.Secret
		if err := k8s.Get(ctx, client.ObjectKey{Namespace: "compsec-staging", Name: workload.OutputsSecretName("db")}, &sec); err != nil {
			return err
		}
		secretPassword = string(sec.Data["PGPASSWORD"])
		secretToken = string(sec.Data["ADMIN_TOKEN"])
		if len(secretPassword) != 24 || len(secretToken) != 20 {
			return fmt.Errorf("waiting for generated db outputs secret, got lens %d/%d", len(secretPassword), len(secretToken))
		}
		return nil
	})

	// 1. Legacy app consumer with composite multi-secret env var and literal $.
	pushImage(t, "compsec/api")
	newComponent(t, "api", "compsec", "compsec/api", "main", func(c *v1alpha1.Component) {
		c.Spec.Env = []v1alpha1.EnvVar{
			{
				Name:  "DATABASE_URL",
				Value: ptr.To("postgres://app:${{ db.PGPASSWORD }}@${{ db.PGHOST }}:5432/app?token=${{ db.ADMIN_TOKEN }}&cost=$10"),
			},
			{
				Name:  "PLAIN_DOLLAR",
				Value: ptr.To("price=$5"),
			},
		}
	})

	// 2. Plugin-backed consumer overriding a plugin-defined env var with a composite sensitive value.
	workerComp := &v1alpha1.Component{
		ObjectMeta: metav1.ObjectMeta{Namespace: "compsec", Name: "worker"},
		Spec: v1alpha1.ComponentSpec{
			Plugin:        "compsec-stack",
			ComponentType: "worker",
			Env: []v1alpha1.EnvVar{
				{
					Name:  "DATABASE_URL",
					Value: ptr.To("postgres://app:${{ db.PGPASSWORD }}@${{ db.PGHOST }}:5432/app"),
				},
			},
		},
	}
	create(t, workerComp)

	eventually(t, func() error {
		d, err := deployment("compsec-staging", "api")
		if err != nil {
			return err
		}
		rawSpec, err := json.Marshal(d.Spec)
		if err != nil {
			return err
		}
		if strings.Contains(string(rawSpec), secretPassword) || strings.Contains(string(rawSpec), secretToken) {
			return fmt.Errorf("plaintext secret leaked into api Deployment spec: %s", rawSpec)
		}
		env := d.Spec.Template.Spec.Containers[0].Env
		pwIdx := slices.IndexFunc(env, func(e corev1.EnvVar) bool { return e.Name == "__MOONRAKE_REF_DATABASE_URL_0" })
		tokIdx := slices.IndexFunc(env, func(e corev1.EnvVar) bool { return e.Name == "__MOONRAKE_REF_DATABASE_URL_2" })
		dsnIdx := slices.IndexFunc(env, func(e corev1.EnvVar) bool { return e.Name == "DATABASE_URL" })
		plainIdx := slices.IndexFunc(env, func(e corev1.EnvVar) bool { return e.Name == "PLAIN_DOLLAR" })
		if pwIdx < 0 || tokIdx < 0 || dsnIdx < 0 || plainIdx < 0 {
			return fmt.Errorf("missing expected api env vars: %+v", env)
		}
		if pwIdx >= dsnIdx || tokIdx >= dsnIdx {
			return fmt.Errorf("api helper indices (%d, %d) must precede DATABASE_URL (%d): %+v", pwIdx, tokIdx, dsnIdx, env)
		}
		if env[pwIdx].ValueFrom == nil || env[pwIdx].ValueFrom.SecretKeyRef == nil ||
			env[pwIdx].ValueFrom.SecretKeyRef.Name != "db-outputs" || env[pwIdx].ValueFrom.SecretKeyRef.Key != "PGPASSWORD" {
			return fmt.Errorf("unexpected pw helper ref: %+v", env[pwIdx])
		}
		if env[tokIdx].ValueFrom == nil || env[tokIdx].ValueFrom.SecretKeyRef == nil ||
			env[tokIdx].ValueFrom.SecretKeyRef.Name != "db-outputs" || env[tokIdx].ValueFrom.SecretKeyRef.Key != "ADMIN_TOKEN" {
			return fmt.Errorf("unexpected token helper ref: %+v", env[tokIdx])
		}
		wantDSN := "postgres://app:$(__MOONRAKE_REF_DATABASE_URL_0)@db.compsec-staging.svc:5432/app?token=$(__MOONRAKE_REF_DATABASE_URL_2)&cost=$$10"
		if env[dsnIdx].Value != wantDSN {
			return fmt.Errorf("api DATABASE_URL = %q, want %q", env[dsnIdx].Value, wantDSN)
		}
		if env[plainIdx].Value != "price=$5" {
			return fmt.Errorf("api PLAIN_DOLLAR = %q, want price=$5", env[plainIdx].Value)
		}
		return nil
	})

	eventually(t, func() error {
		d, err := deployment("compsec-staging", "worker")
		if err != nil {
			return err
		}
		rawSpec, err := json.Marshal(d.Spec)
		if err != nil {
			return err
		}
		if strings.Contains(string(rawSpec), secretPassword) {
			return fmt.Errorf("plaintext secret leaked into worker Deployment spec: %s", rawSpec)
		}
		env := d.Spec.Template.Spec.Containers[0].Env
		pwIdx := slices.IndexFunc(env, func(e corev1.EnvVar) bool { return e.Name == "__MOONRAKE_REF_DATABASE_URL_0" })
		dsnIdx := slices.IndexFunc(env, func(e corev1.EnvVar) bool { return e.Name == "DATABASE_URL" })
		if pwIdx < 0 || dsnIdx < 0 {
			return fmt.Errorf("missing expected worker env vars: %+v", env)
		}
		if pwIdx >= dsnIdx {
			return fmt.Errorf("worker helper index %d must precede overridden DATABASE_URL index %d: %+v", pwIdx, dsnIdx, env)
		}
		if env[pwIdx].ValueFrom == nil || env[pwIdx].ValueFrom.SecretKeyRef == nil ||
			env[pwIdx].ValueFrom.SecretKeyRef.Name != "db-outputs" || env[pwIdx].ValueFrom.SecretKeyRef.Key != "PGPASSWORD" {
			return fmt.Errorf("unexpected worker helper ref: %+v", env[pwIdx])
		}
		wantDSN := "postgres://app:$(__MOONRAKE_REF_DATABASE_URL_0)@db.compsec-staging.svc:5432/app"
		if env[dsnIdx].Value != wantDSN {
			return fmt.Errorf("worker DATABASE_URL = %q, want %q", env[dsnIdx].Value, wantDSN)
		}
		return nil
	})
}
