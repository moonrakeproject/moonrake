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

	v1alpha1 "github.com/moonrakeproject/moonrake/apps/operator/api/v1alpha1"
	"github.com/moonrakeproject/moonrake/apps/operator/internal/controller"
	"github.com/moonrakeproject/moonrake/apps/operator/internal/oci"
	"github.com/moonrakeproject/moonrake/apps/operator/internal/outputs"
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

func pushComponentPlugin(
	t *testing.T,
	repoTag string,
	manifest *oci.Manifest,
	componentTypes []string,
	migrations map[string][]byte,
) string {
	t.Helper()
	input := oci.ArtifactInput{
		Manifest:        manifest,
		ComponentCharts: map[string][]byte{},
	}
	for _, ct := range componentTypes {
		chartBytes, err := oci.BuildTarGz(map[string][]byte{
			ct + "/Chart.yaml": []byte("apiVersion: v2\nname: " + ct + "\nversion: 1.0.0\n"),
		})
		if err != nil {
			t.Fatalf("build component chart %s: %v", ct, err)
		}
		input.ComponentCharts[ct] = chartBytes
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
				Outputs: []oci.OutputManifest{
					{Name: "PGHOST", Source: "service:{{.instance}}:host"},
					{Name: "PGPORT", Source: "service:{{.instance}}:port"},
					{Name: "PGUSER", Source: "secret:{{.instance}}-auth:username"},
					{Name: "PGDATABASE", Source: "secret:{{.instance}}-auth:database"},
					{Name: "PGPASSWORD", Sensitive: true, Source: "secret:{{.instance}}-auth:password"},
					{
						Name:      "DATABASE_URL",
						Sensitive: true,
						Source:    "template:postgres://{{.outputs.PGUSER}}:{{.outputs.PGPASSWORD}}@{{.outputs.PGHOST}}:{{.outputs.PGPORT}}/{{.outputs.PGDATABASE}}",
					},
				},
			},
			{
				ID:             "worker",
				DisplayName:    "Worker",
				SchemaVersion:  1,
				SettingsSchema: workerSchema,
			},
		},
	}, []string{"postgres", "worker"}, nil)

	installReadyPlugin(t, "pgstack", ref, v1alpha1.PluginScope{Type: v1alpha1.PluginScopeCluster})

	// Create plugin-backed postgres Component (no source, no port).
	pgComp := &v1alpha1.Component{
		ObjectMeta: metav1.ObjectMeta{Namespace: "pgproj", Name: "postgres"},
		Spec: v1alpha1.ComponentSpec{
			Plugin:        "pgstack",
			ComponentType: "postgres",
			Settings:      &apiextensionsv1.JSON{Raw: []byte(`{"version":"16","storageSize":"20Gi","replicas":1}`)},
		},
	}
	create(t, pgComp)

	// Create a plugin-backed consumer Component referencing ${{ postgres.DATABASE_URL }} in settings
	// AND env[].valueFrom.componentRef, plus a legacy app Component referencing postgres.DATABASE_URL.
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

	// Before postgres workload resources exist, consumers must be Pending with DependencyNotReady.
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

	// Verify Component and Instance carry moonrake.io/plugin label and postgres Helm chart deployed.
	eventually(t, func() error {
		var c v1alpha1.Component
		if err := k8s.Get(ctx, client.ObjectKeyFromObject(pgComp), &c); err != nil {
			return err
		}
		if c.Labels[v1alpha1.LabelPlugin] != "pgstack" {
			return fmt.Errorf("component plugin label = %q, want pgstack", c.Labels[v1alpha1.LabelPlugin])
		}
		if c.Spec.SchemaVersion != 1 {
			return fmt.Errorf("component schemaVersion = %d, want 1", c.Spec.SchemaVersion)
		}
		inst, err := getInstance("pgproj-staging", "postgres")
		if err != nil {
			return err
		}
		if inst.Labels[v1alpha1.LabelPlugin] != "pgstack" {
			return fmt.Errorf("instance plugin label = %q, want pgstack", inst.Labels[v1alpha1.LabelPlugin])
		}
		if inst.Status.HelmRelease == nil || inst.Status.HelmRelease.ReleaseName != "postgres" || inst.Status.HelmRelease.Revision < 1 {
			return fmt.Errorf("helmRelease = %+v", inst.Status.HelmRelease)
		}
		return nil
	})

	// Apply per-environment override on postgres instance (storageSize: 10Gi) and verify deep-merge in Helm values.
	pgInst := mustInstance(t, "pgproj-staging", "postgres")
	patch := client.MergeFrom(pgInst.DeepCopy())
	pgInst.Spec.Settings = &apiextensionsv1.JSON{Raw: []byte(`{"storageSize":"10Gi"}`)}
	if err := k8s.Patch(ctx, pgInst, patch); err != nil {
		t.Fatal(err)
	}
	eventually(t, func() error {
		calls := fakeHelm.installCalls("pgproj-staging", "postgres")
		if len(calls) == 0 {
			return errors.New("no helm install calls yet")
		}
		last := calls[len(calls)-1]
		settings, _ := last.Values["settings"].(map[string]any)
		if settings["storageSize"] != "10Gi" || settings["version"] != "16" {
			return fmt.Errorf("merged settings = %+v, want storageSize=10Gi version=16", settings)
		}
		moonrake, _ := last.Values["moonrake"].(map[string]any)
		if moonrake["project"] != "pgproj" || moonrake["environment"] != "staging" ||
			moonrake["component"] != "postgres" || moonrake["componentType"] != "postgres" {
			return fmt.Errorf("moonrake values = %+v", moonrake)
		}
		if last.Labels[v1alpha1.LabelPlugin] != "pgstack" ||
			last.Labels[v1alpha1.LabelComponent] != "postgres" ||
			last.Labels[v1alpha1.LabelInstance] != "postgres" ||
			last.Labels[v1alpha1.LabelProject] != "pgproj" ||
			last.Labels[v1alpha1.LabelEnvironment] != "staging" ||
			last.Labels[v1alpha1.LabelManagedBy] != v1alpha1.ManagedByValue {
			return fmt.Errorf("helm labels = %+v", last.Labels)
		}
		if _, hasK8sName := last.Labels["app.kubernetes.io/name"]; hasK8sName {
			return fmt.Errorf("helm labels must not set app.kubernetes.io/name: %+v", last.Labels)
		}
		if _, hasK8sInst := last.Labels["app.kubernetes.io/instance"]; hasK8sInst {
			return fmt.Errorf("helm labels must not set app.kubernetes.io/instance: %+v", last.Labels)
		}
		return nil
	})

	// Simulate the deployed postgres chart creating its internal Service and auth Secret.
	create(t, &corev1.Service{
		ObjectMeta: metav1.ObjectMeta{Namespace: "pgproj-staging", Name: "postgres"},
		Spec:       corev1.ServiceSpec{Ports: []corev1.ServicePort{{Name: "pg", Port: 5432}}},
	})
	create(t, &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{Namespace: "pgproj-staging", Name: "postgres-auth"},
		Data: map[string][]byte{
			"username": []byte("pguser"),
			"password": []byte("supersecret"),
			"database": []byte("appdb"),
		},
	})

	wantDSN := "postgres://pguser:supersecret@postgres.pgproj-staging.svc:5432/appdb"

	// Postgres instance becomes Running with plaintext outputs in status and sensitive outputs isolated in postgres-outputs Secret.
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
		return nil
	}))

	var outSecret corev1.Secret
	if err := k8s.Get(ctx, client.ObjectKey{Namespace: "pgproj-staging", Name: outputs.SecretName("postgres")}, &outSecret); err != nil {
		t.Fatalf("get postgres-outputs secret: %v", err)
	}
	if !metav1.IsControlledBy(&outSecret, mustInstance(t, "pgproj-staging", "postgres")) {
		t.Fatalf("postgres-outputs secret not owned by Instance: %v", outSecret.OwnerReferences)
	}
	if outSecret.Labels[v1alpha1.LabelManagedBy] != v1alpha1.ManagedByValue {
		t.Fatalf("postgres-outputs missing managed-by label: %v", outSecret.Labels)
	}
	if string(outSecret.Data["DATABASE_URL"]) != wantDSN || string(outSecret.Data["PGPASSWORD"]) != "supersecret" {
		t.Fatalf("unexpected postgres-outputs data: %v", outSecret.Data)
	}

	// Verify least-privilege UI Role & RoleBinding for postgres-outputs Secret.
	pgInstRef := mustInstance(t, "pgproj-staging", "postgres")
	outputsRBACName := controller.OutputsUIRBACName("postgres")
	var outRole rbacv1.Role
	if err := k8s.Get(ctx, client.ObjectKey{Namespace: "pgproj-staging", Name: outputsRBACName}, &outRole); err != nil {
		t.Fatalf("get outputs ui role: %v", err)
	}
	if !metav1.IsControlledBy(&outRole, pgInstRef) {
		t.Fatalf("outputs ui role not owned by Instance: %v", outRole.OwnerReferences)
	}
	if len(outRole.Rules) != 1 ||
		!slices.Equal(outRole.Rules[0].APIGroups, []string{""}) ||
		!slices.Equal(outRole.Rules[0].Resources, []string{"secrets"}) ||
		!slices.Equal(outRole.Rules[0].ResourceNames, []string{outputs.SecretName("postgres")}) ||
		!slices.Equal(outRole.Rules[0].Verbs, []string{"get"}) {
		t.Fatalf("unexpected outputs ui role rules: %+v", outRole.Rules)
	}
	var outRB rbacv1.RoleBinding
	if err := k8s.Get(ctx, client.ObjectKey{Namespace: "pgproj-staging", Name: outputsRBACName}, &outRB); err != nil {
		t.Fatalf("get outputs ui rolebinding: %v", err)
	}
	if !metav1.IsControlledBy(&outRB, pgInstRef) {
		t.Fatalf("outputs ui rolebinding not owned by Instance: %v", outRB.OwnerReferences)
	}
	if outRB.RoleRef.Kind != "Role" || outRB.RoleRef.Name != outputsRBACName ||
		len(outRB.Subjects) != 1 || outRB.Subjects[0].Kind != rbacv1.ServiceAccountKind ||
		outRB.Subjects[0].Name != testOptions.UIServiceAccount.Name ||
		outRB.Subjects[0].Namespace != testOptions.UIServiceAccount.Namespace {
		t.Fatalf("unexpected outputs ui rolebinding: roleRef=%+v subjects=%+v", outRB.RoleRef, outRB.Subjects)
	}

	// Plugin consumer job-runner resolves ${{ postgres.DATABASE_URL }} in memory into Helm values
	// (never writing it back to its CRD spec!) and wires sensitive env via secretKeyRef.
	eventually(t, instanceStatus("pgproj-staging", "job-runner", func(inst *v1alpha1.Instance) error {
		if inst.Status.Phase != v1alpha1.PhaseRunning {
			return fmt.Errorf("job-runner phase=%s conditions=%+v", inst.Status.Phase, inst.Status.Conditions)
		}
		return nil
	}))
	workerCalls := fakeHelm.installCalls("pgproj-staging", "job-runner")
	if len(workerCalls) == 0 {
		t.Fatal("expected Helm install for job-runner")
	}
	lastWorker := workerCalls[len(workerCalls)-1]
	wSettings, _ := lastWorker.Values["settings"].(map[string]any)
	if wSettings["databaseUrl"] != wantDSN {
		t.Fatalf("job-runner resolved settings.databaseUrl = %v, want %q", wSettings["databaseUrl"], wantDSN)
	}
	// Verify secret was NEVER written back to workerComp CRD spec.
	var storedWorkerComp v1alpha1.Component
	if err := k8s.Get(ctx, client.ObjectKeyFromObject(workerComp), &storedWorkerComp); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(storedWorkerComp.Spec.Settings.Raw), "supersecret") {
		t.Fatalf("sensitive output leaked into Component.spec.settings: %s", storedWorkerComp.Spec.Settings.Raw)
	}
	// Verify moonrake.env uses secretKeyRef for DATABASE_URL and plain value for PGHOST.
	wMoonrake, _ := lastWorker.Values["moonrake"].(map[string]any)
	wEnv, _ := wMoonrake["env"].([]map[string]any)
	if len(wEnv) != 2 {
		t.Fatalf("worker moonrake.env = %+v", wEnv)
	}
	valFrom, _ := wEnv[0]["valueFrom"].(map[string]any)
	secRef, _ := valFrom["secretKeyRef"].(map[string]any)
	if secRef["name"] != "postgres-outputs" || secRef["key"] != "DATABASE_URL" {
		t.Fatalf("worker sensitive env did not use secretKeyRef: %+v", wEnv[0])
	}
	if wEnv[1]["value"] != "postgres.pgproj-staging.svc" {
		t.Fatalf("worker non-sensitive env = %+v", wEnv[1])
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

	// Invalid settings update sets InvalidSettings WITHOUT touching the running Helm release.
	callsBeforeInvalid := len(fakeHelm.installCalls("pgproj-staging", "postgres"))
	if err := k8s.Get(ctx, client.ObjectKeyFromObject(pgComp), pgComp); err != nil {
		t.Fatal(err)
	}
	badPatch := client.MergeFrom(pgComp.DeepCopy())
	pgComp.Spec.Settings = &apiextensionsv1.JSON{Raw: []byte(`{"version":"14","storageSize":"not-valid"}`)}
	if err := k8s.Patch(ctx, pgComp, badPatch); err != nil {
		t.Fatal(err)
	}
	eventually(t, func() error {
		var c v1alpha1.Component
		if err := k8s.Get(ctx, client.ObjectKeyFromObject(pgComp), &c); err != nil {
			return err
		}
		return readyIs(c.Status.Conditions, metav1.ConditionFalse, v1alpha1.ReasonInvalidSettings)
	})
	eventually(t, instanceStatus("pgproj-staging", "postgres", func(inst *v1alpha1.Instance) error {
		if inst.Status.Phase != v1alpha1.PhaseFailed {
			return fmt.Errorf("phase=%s, want Failed", inst.Status.Phase)
		}
		return readyIs(inst.Status.Conditions, metav1.ConditionFalse, v1alpha1.ReasonInvalidSettings)
	}))
	if got := len(fakeHelm.installCalls("pgproj-staging", "postgres")); got != callsBeforeInvalid {
		t.Fatalf("Helm was called during InvalidSettings (before=%d, after=%d)", callsBeforeInvalid, got)
	}

	// Deleting the Component uninstalls its Instance's Helm release and outputs UI RBAC cleanly.
	if err := k8s.Delete(ctx, pgComp); err != nil {
		t.Fatal(err)
	}
	eventually(t, func() error {
		if fakeHelm.uninstallCount("pgproj-staging", "postgres") == 0 {
			return errors.New("waiting for Helm uninstall on postgres deletion")
		}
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
	// Intentionally deploy a backend-less plugin (Backend=nil)
	// to prove local gojq migrations work without any plugin backend service.
	refV1 := pushComponentPlugin(t, "plugins/migdb:1.0.0", &oci.Manifest{
		Name:             "migdb",
		Version:          "1.0.0",
		PluginAPIVersion: "1.0",
		ComponentTypes: []oci.ComponentTypeManifest{
			{ID: "db", DisplayName: "DB", SchemaVersion: 1, SettingsSchema: schemaV1},
		},
	}, []string{"db"}, nil)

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

	eventually(t, instanceStatus("migproj-prod", "main-db", func(inst *v1alpha1.Instance) error {
		if inst.Status.Phase != v1alpha1.PhaseRunning || inst.Status.HelmRelease == nil {
			return fmt.Errorf("phase=%s helm=%+v", inst.Status.Phase, inst.Status.HelmRelease)
		}
		return nil
	}))

	// Apply a per-environment v1 override on prod AND an empty {} v1 override
	// on staging so we verify:
	//  - empty {} overrides skip jq and bump schemaVersion cleanly, and
	//  - partial overrides do not get polluted with null for untouched keys even
	//    when a migration script omits `if has(...)` guards.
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
		calls := fakeHelm.installCalls("migproj-prod", "main-db")
		if len(calls) == 0 {
			return errors.New("no helm calls yet")
		}
		settings, _ := calls[len(calls)-1].Values["settings"].(map[string]any)
		if settings["storage"] != "50Gi" {
			return fmt.Errorf("waiting for v1 override deploy, got settings=%+v", settings)
		}
		return nil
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
			{ID: "db", DisplayName: "DB", SchemaVersion: 2, SettingsSchema: schemaV2},
		},
	}, []string{"db"}, migrationsV2)

	if err := k8s.Get(ctx, client.ObjectKeyFromObject(plugin), plugin); err != nil {
		t.Fatal(err)
	}
	plugin.Spec.Ref = refV2
	if err := k8s.Update(ctx, plugin); err != nil {
		t.Fatal(err)
	}

	// Verify Component automatically migrated v1 -> v2, stored backup annotations,
	// and Instance migrated its partial override and redeployed with v2 settings.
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
			return fmt.Errorf("versioned backup %s = %q, want original v1 settings", v1alpha1.SettingsBackupAnnotation(1), versionedBackup)
		}
		var settings map[string]any
		if err := json.Unmarshal(cur.Spec.Settings.Raw, &settings); err != nil {
			return err
		}
		if settings["storageSize"] != "25Gi" || settings["tier"] != "starter" || settings["backupEnabled"] != true {
			return fmt.Errorf("migrated settings = %+v", settings)
		}
		return readyIs(cur.Status.Conditions, metav1.ConditionTrue, v1alpha1.ReasonReconciled)
	})

	eventually(t, instanceStatus("migproj-prod", "main-db", func(inst *v1alpha1.Instance) error {
		if inst.Spec.SchemaVersion != 2 {
			return fmt.Errorf("instance schemaVersion = %d, want 2 (conditions=%+v)", inst.Spec.SchemaVersion, inst.Status.Conditions)
		}
		if !strings.Contains(inst.Annotations[v1alpha1.SettingsBackupAnnotation(1)], `"50Gi"`) {
			return fmt.Errorf("instance versioned backup = %q, want v1 override", inst.Annotations[v1alpha1.SettingsBackupAnnotation(1)])
		}
		var ov map[string]any
		if err := json.Unmarshal(inst.Spec.Settings.Raw, &ov); err != nil {
			return err
		}
		if ov["storageSize"] != "50Gi" || len(ov) != 1 {
			return fmt.Errorf("migrated instance override = %+v, want {storageSize: 50Gi}", ov)
		}
		return nil
	}))
	eventually(t, instanceStatus("migproj-staging", "main-db", func(inst *v1alpha1.Instance) error {
		if inst.Spec.SchemaVersion != 2 {
			return fmt.Errorf("staging instance schemaVersion = %d, want 2 (conditions=%+v)", inst.Spec.SchemaVersion, inst.Status.Conditions)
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

	eventually(t, func() error {
		calls := fakeHelm.installCalls("migproj-prod", "main-db")
		if len(calls) < 2 {
			return fmt.Errorf("expected at least 2 helm deploys (v1 + v2), got %d", len(calls))
		}
		last := calls[len(calls)-1]
		settings, _ := last.Values["settings"].(map[string]any)
		if settings["storageSize"] != "50Gi" || settings["tier"] != "starter" || settings["backupEnabled"] != true {
			return fmt.Errorf("helm v2 settings = %+v", settings)
		}
		return nil
	})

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
