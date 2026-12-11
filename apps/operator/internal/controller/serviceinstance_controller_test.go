package controller_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/google/go-containerregistry/pkg/name"
	"github.com/google/go-containerregistry/pkg/v1/random"
	"github.com/google/go-containerregistry/pkg/v1/remote"
	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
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
	"github.com/moonrakeproject/moonrake/apps/operator/internal/migrate"
	"github.com/moonrakeproject/moonrake/apps/operator/internal/oci"
	"github.com/moonrakeproject/moonrake/apps/operator/internal/outputs"
)

func TestServiceCreatesInstances(t *testing.T) {
	newProject(t, "fan", "staging", "production")
	pushImage(t, "fan/api")
	svc := newService(t, "api", "fan", "fan/api", "main")

	eventually(t, func() error {
		for _, env := range []string{"staging", "production"} {
			si, err := getInstance("fan-"+env, "api")
			if err != nil {
				return err
			}
			if si.Spec.Release.Type != v1alpha1.ReleaseTrack {
				return fmt.Errorf("instance in %s: release %v", env, si.Spec.Release)
			}
			if err := hasInstanceLabels(si, "fan", env, "api"); err != nil {
				return err
			}
			if len(si.OwnerReferences) != 0 {
				return fmt.Errorf("instance in %s has owner references %v; instances cannot be owned across namespaces", env, si.OwnerReferences)
			}
		}
		return serviceInstances("fan", "api", "production", "staging")()
	})

	t.Run("never overwrites an instance", func(t *testing.T) {
		si, err := getInstance("fan-production", "api")
		if err != nil {
			t.Fatal(err)
		}
		patch := client.MergeFrom(si.DeepCopy())
		si.Spec.Replicas = ptr.To[int32](3)
		if err := k8s.Patch(t.Context(), si, patch); err != nil {
			t.Fatal(err)
		}
		touch(t, svc)
		eventually(t, deploymentReplicas("fan-production", "api", 3))
	})

	t.Run("new environments get an instance", func(t *testing.T) {
		newEnvironment(t, "dev", "fan")
		eventually(t, serviceInstances("fan", "api", "dev", "production", "staging"))
	})
}

func TestServiceDeletionDeletesInstances(t *testing.T) {
	newProject(t, "del", "staging", "production")
	pushImage(t, "del/api")
	svc := newService(t, "api", "del", "del/api", "main")
	eventually(t, serviceInstances("del", "api", "production", "staging"))

	if err := k8s.Delete(t.Context(), svc); err != nil {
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
	eventually(t, gone(svc))
}

func TestSameServiceNameInTwoProjects(t *testing.T) {
	newProject(t, "twa", "staging")
	newProject(t, "twb", "staging")
	pushImage(t, "twa/web")
	pushImage(t, "twb/web")
	a := newService(t, "web", "twa", "twa/web", "main")
	newService(t, "web", "twb", "twb/web", "main")
	eventually(t, serviceInstances("twa", "web", "staging"))
	eventually(t, serviceInstances("twb", "web", "staging"))

	for _, project := range []string{"twa", "twb"} {
		si := mustInstance(t, project+"-staging", "web")
		if err := hasInstanceLabels(si, project, "staging", "web"); err != nil {
			t.Error(err)
		}
	}

	// Deleting one project's Service leaves the other's instance alone.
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
	newService(t, "api", "lbl", "lbl/api", "main")
	eventually(t, serviceInstances("lbl", "api", "staging"))

	si := mustInstance(t, "lbl-staging", "api")
	patch := client.MergeFrom(si.DeepCopy())
	si.Labels = map[string]string{v1alpha1.LabelProject: "wrong"}
	if err := k8s.Patch(t.Context(), si, patch); err != nil {
		t.Fatal(err)
	}
	eventually(t, instanceStatus("lbl-staging", "api", func(si *v1alpha1.ServiceInstance) error {
		return hasInstanceLabels(si, "lbl", "staging", "api")
	}))
}

func TestInstanceDeploysTrackedTag(t *testing.T) {
	newProject(t, "trk", "staging")
	digest := pushImage(t, "trk/api")
	newService(t, "api", "trk", "trk/api", "main", func(s *v1alpha1.Service) {
		s.Spec.HealthCheck = &v1alpha1.HealthCheck{Path: "/healthz"}
		s.Spec.Resources = &v1alpha1.Resources{CPU: ptr.To(resource.MustParse("250m"))}
		s.Spec.Env = []v1alpha1.EnvVar{
			{Name: "MODE", Value: ptr.To("service")},
			{Name: "TOKEN", ValueFrom: &v1alpha1.EnvVarSource{SecretRef: &v1alpha1.SecretKeyRef{Name: "token", Key: "value"}}},
		}
	})
	image := fmt.Sprintf("%s/trk/api:main@%s", registryHost, digest)

	eventually(t, instanceStatus("trk-staging", "api", func(si *v1alpha1.ServiceInstance) error {
		if si.Status.Digest != digest || si.Status.Image != image {
			return fmt.Errorf("digest %q image %q, want %q", si.Status.Digest, si.Status.Image, image)
		}
		if !meta.IsStatusConditionTrue(si.Status.Conditions, v1alpha1.ConditionSourceReady) {
			return errors.New("SourceReady not true")
		}
		if si.Status.Phase != v1alpha1.PhaseDeploying {
			return fmt.Errorf("phase = %s, want Deploying", si.Status.Phase)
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
		if len(c.Env) != 2 || c.Env[0].Value != "service" || c.Env[1].ValueFrom.SecretKeyRef.Name != "token" {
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
		if s.Spec.Ports[0].Port != 8080 || s.Spec.Selector[v1alpha1.LabelService] != "api" {
			t.Errorf("service spec = %+v", s.Spec)
		}
		out := mustInstance(t, "trk-staging", "api").Status.Outputs
		if out == nil || out.InternalURL != "http://api.trk-staging.svc:8080" {
			t.Errorf("outputs = %+v", out)
		}
	})

	t.Run("instance env overrides service env", func(t *testing.T) {
		si := mustInstance(t, "trk-staging", "api")
		patch := client.MergeFrom(si.DeepCopy())
		si.Spec.Env = []v1alpha1.EnvVar{{Name: "MODE", Value: ptr.To("instance")}}
		if err := k8s.Patch(t.Context(), si, patch); err != nil {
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
		eventually(t, instanceStatus("trk-staging", "api", func(si *v1alpha1.ServiceInstance) error {
			if si.Status.Phase != v1alpha1.PhaseRunning || si.Status.ReadyReplicas != 1 {
				return fmt.Errorf("phase %s, ready %d", si.Status.Phase, si.Status.ReadyReplicas)
			}
			return readyIs(si.Status.Conditions, metav1.ConditionTrue, v1alpha1.ReasonAvailable)
		}))
	})

	t.Run("webhook annotation resolves the tag again", func(t *testing.T) {
		newDigest := pushImage(t, "trk/api")
		si := mustInstance(t, "trk-staging", "api")
		patch := client.MergeFrom(si.DeepCopy())
		si.Annotations = map[string]string{v1alpha1.AnnotationResolveRequested: "delivery-1"}
		if err := k8s.Patch(t.Context(), si, patch); err != nil {
			t.Fatal(err)
		}
		eventually(t, instanceStatus("trk-staging", "api", func(si *v1alpha1.ServiceInstance) error {
			if si.Status.Digest != newDigest || si.Status.LastResolvedRequest != "delivery-1" {
				return fmt.Errorf("digest %s, last request %q", si.Status.Digest, si.Status.LastResolvedRequest)
			}
			return nil
		}))
		eventually(t, deploymentImage("trk-staging", "api", fmt.Sprintf("%s/trk/api:main@%s", registryHost, newDigest)))
	})
}

func TestPinRunsExactDigest(t *testing.T) {
	newProject(t, "pin", "staging", "production")
	pushImage(t, "pin/api")
	newService(t, "api", "pin", "pin/api", "main")

	var staging string
	eventually(t, instanceStatus("pin-staging", "api", func(si *v1alpha1.ServiceInstance) error {
		staging = si.Status.Digest
		if staging == "" {
			return errors.New("staging not resolved")
		}
		return nil
	}))
	eventually(t, func() error { _, err := getInstance("pin-production", "api"); return err })

	// Promote: pin production to the digest staging runs, then move main.
	si := mustInstance(t, "pin-production", "api")
	patch := client.MergeFrom(si.DeepCopy())
	si.Spec.Release = v1alpha1.Release{Type: v1alpha1.ReleasePin, Config: &v1alpha1.ReleaseConfig{Digest: staging}}
	if err := k8s.Patch(t.Context(), si, patch); err != nil {
		t.Fatal(err)
	}
	pushImage(t, "pin/api")

	eventually(t, deploymentImage("pin-production", "api", fmt.Sprintf("%s/pin/api@%s", registryHost, staging)))

	// A webhook for the moved tag leaves the pinned instance alone.
	si = mustInstance(t, "pin-production", "api")
	patch = client.MergeFrom(si.DeepCopy())
	si.Annotations = map[string]string{v1alpha1.AnnotationResolveRequested: "delivery-2"}
	if err := k8s.Patch(t.Context(), si, patch); err != nil {
		t.Fatal(err)
	}
	eventually(t, instanceStatus("pin-production", "api", func(si *v1alpha1.ServiceInstance) error {
		if si.Status.ObservedGeneration != si.Generation {
			return errors.New("not reconciled yet")
		}
		if si.Status.Digest != staging {
			return fmt.Errorf("digest = %s, want %s", si.Status.Digest, staging)
		}
		return nil
	}))
}

func TestServiceRefWaitsForDependency(t *testing.T) {
	newProject(t, "dep", "staging")
	pushImage(t, "dep/web")
	pushImage(t, "dep/cache")
	newService(t, "web", "dep", "dep/web", "main", func(s *v1alpha1.Service) {
		s.Spec.Env = []v1alpha1.EnvVar{{Name: "CACHE_URL", ValueFrom: &v1alpha1.EnvVarSource{
			ServiceRef: &v1alpha1.ServiceRef{Name: "cache", Output: v1alpha1.OutputInternalURL},
		}}}
	})

	eventually(t, instanceStatus("dep-staging", "web", func(si *v1alpha1.ServiceInstance) error {
		if si.Status.Phase != v1alpha1.PhasePending {
			return fmt.Errorf("phase = %s", si.Status.Phase)
		}
		return readyIs(si.Status.Conditions, metav1.ConditionFalse, v1alpha1.ReasonDependencyNotReady)
	}))

	newService(t, "cache", "dep", "dep/cache", "main", func(s *v1alpha1.Service) { s.Spec.Port = 6379 })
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
	newService(t, "api", "dom", "dom/api", "main")
	eventually(t, func() error { _, err := getInstance("dom-production", "api"); return err })

	si := mustInstance(t, "dom-production", "api")
	patch := client.MergeFrom(si.DeepCopy())
	si.Spec.Domains = []string{"api.dom.test"}
	if err := k8s.Patch(t.Context(), si, patch); err != nil {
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
		eventually(t, instanceStatus("dom-production", "api", func(si *v1alpha1.ServiceInstance) error {
			if si.Status.URL != "https://api.dom.test" {
				return fmt.Errorf("url = %q", si.Status.URL)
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
		eventually(t, instanceStatus("dom-production", "api", func(si *v1alpha1.ServiceInstance) error {
			return readyIs(si.Status.Conditions, metav1.ConditionFalse, v1alpha1.ReasonRouteNotAccepted)
		}))
	})

	t.Run("removing domains removes the route", func(t *testing.T) {
		si := mustInstance(t, "dom-production", "api")
		patch := client.MergeFrom(si.DeepCopy())
		si.Spec.Domains = nil
		if err := k8s.Patch(t.Context(), si, patch); err != nil {
			t.Fatal(err)
		}
		eventually(t, gone(&gatewayv1.HTTPRoute{ObjectMeta: metav1.ObjectMeta{Namespace: key.Namespace, Name: key.Name}}))
	})
}

func TestResolveFailures(t *testing.T) {
	newProject(t, "bad", "staging")

	t.Run("missing tag fails", func(t *testing.T) {
		newService(t, "api", "bad", "bad/api", "nope")
		eventually(t, instanceStatus("bad-staging", "api", func(si *v1alpha1.ServiceInstance) error {
			if si.Status.Phase != v1alpha1.PhaseFailed {
				return fmt.Errorf("phase = %s", si.Status.Phase)
			}
			return readyIs(si.Status.Conditions, metav1.ConditionFalse, v1alpha1.ReasonResolveFailed)
		}))
	})

	t.Run("missing pull secret waits", func(t *testing.T) {
		pushImage(t, "bad/web")
		newService(t, "web", "bad", "bad/web", "main", func(s *v1alpha1.Service) {
			s.Spec.Source.Config.PullSecret = &v1alpha1.PullSecretRef{Name: "missing"}
		})
		eventually(t, instanceStatus("bad-staging", "web", func(si *v1alpha1.ServiceInstance) error {
			if si.Status.Phase != v1alpha1.PhasePending {
				return fmt.Errorf("phase = %s", si.Status.Phase)
			}
			return readyIs(si.Status.Conditions, metav1.ConditionFalse, v1alpha1.ReasonPullSecretNotFound)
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
		service string
		ref     v1alpha1.PullSecretRef
		reason  string
	}{
		{"project", v1alpha1.PullSecretRef{Name: "project-pull"}, ""},
		{"shared", v1alpha1.PullSecretRef{Name: "shared-pull", Scope: v1alpha1.RegistryCluster}, ""},
		{"private", v1alpha1.PullSecretRef{Name: "private-pull", Scope: v1alpha1.RegistryCluster}, v1alpha1.ReasonPullSecretNotAllowed},
		{"wrongtype", v1alpha1.PullSecretRef{Name: "opaque"}, v1alpha1.ReasonPullSecretInvalid},
		{"elsewhere", v1alpha1.PullSecretRef{Name: "project-pull", Scope: v1alpha1.RegistryCluster}, v1alpha1.ReasonPullSecretNotFound},
	} {
		t.Run(tc.service, func(t *testing.T) {
			pushImage(t, "reg/"+tc.service)
			newService(t, tc.service, "reg", "reg/"+tc.service, "main", func(s *v1alpha1.Service) {
				s.Spec.Source.Config.PullSecret = &tc.ref
			})
			if tc.reason != "" {
				eventually(t, instanceStatus("reg-staging", tc.service, func(si *v1alpha1.ServiceInstance) error {
					return readyIs(si.Status.Conditions, metav1.ConditionFalse, tc.reason)
				}))
				return
			}
			eventually(t, func() error {
				d, err := deployment("reg-staging", tc.service)
				if err != nil {
					return err
				}
				pull := d.Spec.Template.Spec.ImagePullSecrets
				if len(pull) != 1 || pull[0].Name != tc.service+"-pull" {
					return fmt.Errorf("imagePullSecrets = %v", pull)
				}
				var copied corev1.Secret
				return k8s.Get(t.Context(), client.ObjectKey{Namespace: "reg-staging", Name: tc.service + "-pull"}, &copied)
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

func newService(t *testing.T, svcName, project, repo, tag string, edits ...func(*v1alpha1.Service)) *v1alpha1.Service {
	t.Helper()
	svc := &v1alpha1.Service{
		ObjectMeta: metav1.ObjectMeta{Name: svcName, Namespace: project},
		Spec: v1alpha1.ServiceSpec{
			Source: v1alpha1.Source{
				Type: v1alpha1.SourceGitHub,
				Config: v1alpha1.SourceConfig{
					Repo:  "acme/" + project + "-" + svcName,
					Image: registryHost + "/" + repo,
					Tag:   tag,
				},
			},
			Port: 8080,
		},
	}
	for _, edit := range edits {
		edit(svc)
	}
	create(t, svc)
	return svc
}

func dockerSecret(namespace, name string, annotations map[string]string) *corev1.Secret {
	return &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{Namespace: namespace, Name: name, Annotations: annotations},
		Type:       corev1.SecretTypeDockerConfigJson,
		Data:       map[string][]byte{corev1.DockerConfigJsonKey: []byte(`{"auths":{}}`)},
	}
}

func hasInstanceLabels(si *v1alpha1.ServiceInstance, project, env, service string) error {
	l := si.Labels
	if l[v1alpha1.LabelProject] != project || l[v1alpha1.LabelEnvironment] != env || l[v1alpha1.LabelService] != service {
		return fmt.Errorf("instance %s/%s labels = %v, want project %s, environment %s, service %s",
			si.Namespace, si.Name, l, project, env, service)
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

func getInstance(namespace, name string) (*v1alpha1.ServiceInstance, error) {
	var si v1alpha1.ServiceInstance
	err := k8s.Get(context.Background(), client.ObjectKey{Namespace: namespace, Name: name}, &si)
	return &si, err
}

func mustInstance(t *testing.T, namespace, name string) *v1alpha1.ServiceInstance {
	t.Helper()
	si, err := getInstance(namespace, name)
	if err != nil {
		t.Fatal(err)
	}
	return si
}

func instanceStatus(namespace, name string, check func(*v1alpha1.ServiceInstance) error) func() error {
	return func() error {
		si, err := getInstance(namespace, name)
		if err != nil {
			return err
		}
		return check(si)
	}
}

func serviceInstances(project, name string, want ...string) func() error {
	return func() error {
		var svc v1alpha1.Service
		if err := k8s.Get(context.Background(), client.ObjectKey{Namespace: project, Name: name}, &svc); err != nil {
			return err
		}
		if !slices.Equal(svc.Status.Instances, want) {
			return fmt.Errorf("instances = %v, want %v", svc.Status.Instances, want)
		}
		return readyIs(svc.Status.Conditions, metav1.ConditionTrue, v1alpha1.ReasonReconciled)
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

func pushServicePlugin(
	t *testing.T,
	repoTag string,
	manifest *oci.Manifest,
	serviceTypes []string,
	withBackend bool,
) string {
	t.Helper()
	input := oci.ArtifactInput{
		Manifest:      manifest,
		ServiceCharts: map[string][]byte{},
	}
	for _, st := range serviceTypes {
		chartBytes, err := oci.BuildTarGz(map[string][]byte{
			st + "/Chart.yaml": []byte("apiVersion: v2\nname: " + st + "\nversion: 1.0.0\n"),
		})
		if err != nil {
			t.Fatalf("build service chart %s: %v", st, err)
		}
		input.ServiceCharts[st] = chartBytes
	}
	if withBackend {
		backendChart, err := oci.BuildTarGz(map[string][]byte{
			"backend/Chart.yaml": []byte("apiVersion: v2\nname: backend\nversion: 1.0.0\n"),
		})
		if err != nil {
			t.Fatalf("build backend chart: %v", err)
		}
		input.BackendChart = backendChart
	}
	ref := registryHost + "/" + repoTag
	if _, err := oci.Push(t.Context(), ref, input, oci.PushOptions{Insecure: true}); err != nil {
		t.Fatalf("push service plugin %s: %v", ref, err)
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

func TestPluginServiceDeployOutputsWiringAndDelete(t *testing.T) {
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

	ref := pushServicePlugin(t, "plugins/pgstack:1.0.0", &oci.Manifest{
		Name:             "pgstack",
		Version:          "1.0.0",
		PluginAPIVersion: "1.0",
		ServiceTypes: []oci.ServiceTypeManifest{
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
	}, []string{"postgres", "worker"}, false)

	installReadyPlugin(t, "pgstack", ref, v1alpha1.PluginScope{Type: v1alpha1.PluginScopeCluster})

	// Create plugin-backed postgres Service (no source, no port).
	pgSvc := &v1alpha1.Service{
		ObjectMeta: metav1.ObjectMeta{Namespace: "pgproj", Name: "postgres"},
		Spec: v1alpha1.ServiceSpec{
			Plugin:      "pgstack",
			ServiceType: "postgres",
			Settings:    &apiextensionsv1.JSON{Raw: []byte(`{"version":"16","storageSize":"20Gi","replicas":1}`)},
		},
	}
	create(t, pgSvc)

	// Create a plugin-backed consumer Service referencing ${{ postgres.DATABASE_URL }} in settings
	// AND env[].valueFrom.serviceRef, plus a legacy app Service referencing postgres.DATABASE_URL.
	workerSvc := &v1alpha1.Service{
		ObjectMeta: metav1.ObjectMeta{Namespace: "pgproj", Name: "job-runner"},
		Spec: v1alpha1.ServiceSpec{
			Plugin:      "pgstack",
			ServiceType: "worker",
			Settings:    &apiextensionsv1.JSON{Raw: []byte(`{"databaseUrl":"${{ postgres.DATABASE_URL }}"}`)},
			Env: []v1alpha1.EnvVar{
				{Name: "DB_URL_ENV", ValueFrom: &v1alpha1.EnvVarSource{ServiceRef: &v1alpha1.ServiceRef{Name: "postgres", Output: "DATABASE_URL"}}},
				{Name: "DB_HOST", ValueFrom: &v1alpha1.EnvVarSource{ServiceRef: &v1alpha1.ServiceRef{Name: "postgres", Output: "PGHOST"}}},
			},
		},
	}
	create(t, workerSvc)

	pushImage(t, "pgproj/api")
	newService(t, "api", "pgproj", "pgproj/api", "main", func(s *v1alpha1.Service) {
		s.Spec.Env = []v1alpha1.EnvVar{
			{Name: "DATABASE_URL", ValueFrom: &v1alpha1.EnvVarSource{ServiceRef: &v1alpha1.ServiceRef{Name: "postgres", Output: "DATABASE_URL"}}},
			{Name: "PG_HOST", Value: ptr.To("${{ postgres.PGHOST }}")},
		}
	})

	// Before postgres workload resources exist, consumers must be Pending with DependencyNotReady.
	eventually(t, instanceStatus("pgproj-staging", "job-runner", func(si *v1alpha1.ServiceInstance) error {
		if si.Status.Phase != v1alpha1.PhasePending {
			return fmt.Errorf("worker phase=%s, want Pending", si.Status.Phase)
		}
		return readyIs(si.Status.Conditions, metav1.ConditionFalse, v1alpha1.ReasonDependencyNotReady)
	}))
	eventually(t, instanceStatus("pgproj-staging", "api", func(si *v1alpha1.ServiceInstance) error {
		if si.Status.Phase != v1alpha1.PhasePending {
			return fmt.Errorf("api phase=%s, want Pending", si.Status.Phase)
		}
		return readyIs(si.Status.Conditions, metav1.ConditionFalse, v1alpha1.ReasonDependencyNotReady)
	}))

	// Verify Service and ServiceInstance carry moonrake.io/plugin label and postgres Helm chart deployed.
	eventually(t, func() error {
		var s v1alpha1.Service
		if err := k8s.Get(ctx, client.ObjectKeyFromObject(pgSvc), &s); err != nil {
			return err
		}
		if s.Labels[v1alpha1.LabelPlugin] != "pgstack" {
			return fmt.Errorf("service plugin label = %q, want pgstack", s.Labels[v1alpha1.LabelPlugin])
		}
		if s.Spec.SchemaVersion != 1 {
			return fmt.Errorf("service schemaVersion = %d, want 1", s.Spec.SchemaVersion)
		}
		si, err := getInstance("pgproj-staging", "postgres")
		if err != nil {
			return err
		}
		if si.Labels[v1alpha1.LabelPlugin] != "pgstack" {
			return fmt.Errorf("instance plugin label = %q, want pgstack", si.Labels[v1alpha1.LabelPlugin])
		}
		if si.Status.HelmRelease == nil || si.Status.HelmRelease.ReleaseName != "postgres" || si.Status.HelmRelease.Revision < 1 {
			return fmt.Errorf("helmRelease = %+v", si.Status.HelmRelease)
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
			moonrake["service"] != "postgres" || moonrake["serviceType"] != "postgres" {
			return fmt.Errorf("moonrake values = %+v", moonrake)
		}
		if last.Labels[v1alpha1.LabelPlugin] != "pgstack" || last.Labels[v1alpha1.LabelService] != "postgres" {
			return fmt.Errorf("helm labels = %+v", last.Labels)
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
	eventually(t, instanceStatus("pgproj-staging", "postgres", func(si *v1alpha1.ServiceInstance) error {
		if si.Status.Phase != v1alpha1.PhaseRunning {
			return fmt.Errorf("postgres phase=%s conditions=%+v", si.Status.Phase, si.Status.Conditions)
		}
		if si.Status.ServiceOutputs["PGHOST"].Value != "postgres.pgproj-staging.svc" {
			return fmt.Errorf("PGHOST = %+v", si.Status.ServiceOutputs["PGHOST"])
		}
		if si.Status.ServiceOutputs["PGPORT"].Value != "5432" {
			return fmt.Errorf("PGPORT = %+v", si.Status.ServiceOutputs["PGPORT"])
		}
		if !si.Status.ServiceOutputs["PGPASSWORD"].Sensitive || si.Status.ServiceOutputs["PGPASSWORD"].Value != "" {
			return fmt.Errorf("PGPASSWORD leaked or not sensitive: %+v", si.Status.ServiceOutputs["PGPASSWORD"])
		}
		if !si.Status.ServiceOutputs["DATABASE_URL"].Sensitive || si.Status.ServiceOutputs["DATABASE_URL"].Value != "" {
			return fmt.Errorf("DATABASE_URL leaked or not sensitive: %+v", si.Status.ServiceOutputs["DATABASE_URL"])
		}
		return nil
	}))

	var outSecret corev1.Secret
	if err := k8s.Get(ctx, client.ObjectKey{Namespace: "pgproj-staging", Name: outputs.SecretName("postgres")}, &outSecret); err != nil {
		t.Fatalf("get postgres-outputs secret: %v", err)
	}
	if !metav1.IsControlledBy(&outSecret, mustInstance(t, "pgproj-staging", "postgres")) {
		t.Fatalf("postgres-outputs secret not owned by ServiceInstance: %v", outSecret.OwnerReferences)
	}
	if outSecret.Labels[v1alpha1.LabelManagedBy] != v1alpha1.ManagedByValue {
		t.Fatalf("postgres-outputs missing managed-by label: %v", outSecret.Labels)
	}
	if string(outSecret.Data["DATABASE_URL"]) != wantDSN || string(outSecret.Data["PGPASSWORD"]) != "supersecret" {
		t.Fatalf("unexpected postgres-outputs data: %v", outSecret.Data)
	}

	// Plugin consumer job-runner resolves ${{ postgres.DATABASE_URL }} in memory into Helm values
	// (never writing it back to its CRD spec!) and wires sensitive env via secretKeyRef.
	eventually(t, instanceStatus("pgproj-staging", "job-runner", func(si *v1alpha1.ServiceInstance) error {
		if si.Status.Phase != v1alpha1.PhaseRunning {
			return fmt.Errorf("job-runner phase=%s conditions=%+v", si.Status.Phase, si.Status.Conditions)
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
	// Verify secret was NEVER written back to workerSvc CRD spec.
	var storedWorkerSvc v1alpha1.Service
	if err := k8s.Get(ctx, client.ObjectKeyFromObject(workerSvc), &storedWorkerSvc); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(storedWorkerSvc.Spec.Settings.Raw), "supersecret") {
		t.Fatalf("sensitive output leaked into Service.spec.settings: %s", storedWorkerSvc.Spec.Settings.Raw)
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
	if err := k8s.Get(ctx, client.ObjectKeyFromObject(pgSvc), pgSvc); err != nil {
		t.Fatal(err)
	}
	badPatch := client.MergeFrom(pgSvc.DeepCopy())
	pgSvc.Spec.Settings = &apiextensionsv1.JSON{Raw: []byte(`{"version":"14","storageSize":"not-valid"}`)}
	if err := k8s.Patch(ctx, pgSvc, badPatch); err != nil {
		t.Fatal(err)
	}
	eventually(t, func() error {
		var s v1alpha1.Service
		if err := k8s.Get(ctx, client.ObjectKeyFromObject(pgSvc), &s); err != nil {
			return err
		}
		return readyIs(s.Status.Conditions, metav1.ConditionFalse, v1alpha1.ReasonInvalidSettings)
	})
	eventually(t, instanceStatus("pgproj-staging", "postgres", func(si *v1alpha1.ServiceInstance) error {
		if si.Status.Phase != v1alpha1.PhaseFailed {
			return fmt.Errorf("phase=%s, want Failed", si.Status.Phase)
		}
		return readyIs(si.Status.Conditions, metav1.ConditionFalse, v1alpha1.ReasonInvalidSettings)
	}))
	if got := len(fakeHelm.installCalls("pgproj-staging", "postgres")); got != callsBeforeInvalid {
		t.Fatalf("Helm was called during InvalidSettings (before=%d, after=%d)", callsBeforeInvalid, got)
	}

	// Deleting the Service uninstalls its ServiceInstance's Helm release cleanly.
	if err := k8s.Delete(ctx, pgSvc); err != nil {
		t.Fatal(err)
	}
	eventually(t, func() error {
		if fakeHelm.uninstallCount("pgproj-staging", "postgres") == 0 {
			return errors.New("waiting for Helm uninstall on postgres deletion")
		}
		return gone(pgSvc)()
	})
}

func TestPluginUpgradeAutomaticSchemaMigration(t *testing.T) {
	ctx := t.Context()
	newProject(t, "migproj", "prod")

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
	refV1 := pushServicePlugin(t, "plugins/migdb:1.0.0", &oci.Manifest{
		Name:             "migdb",
		Version:          "1.0.0",
		PluginAPIVersion: "1.0",
		Backend:          &oci.BackendManifest{Port: 8080},
		ServiceTypes: []oci.ServiceTypeManifest{
			{ID: "db", DisplayName: "DB", SchemaVersion: 1, SettingsSchema: schemaV1},
		},
	}, []string{"db"}, true)

	plugin := installReadyPlugin(t, "migdb", refV1, v1alpha1.PluginScope{
		Type:     v1alpha1.PluginScopeProjects,
		Projects: []string{"migproj"},
	})

	// Read the operator-generated plugin token so our test backend verifies auth.
	var tokenSecret corev1.Secret
	if err := k8s.Get(ctx, client.ObjectKey{
		Namespace: v1alpha1.PluginNamespacePrefix + "migdb",
		Name:      controller.PluginTokenSecretName,
	}, &tokenSecret); err != nil {
		t.Fatalf("get migdb token secret: %v", err)
	}
	expectedToken := string(tokenSecret.Data[controller.PluginTokenSecretKey])

	var calls atomic.Int32
	cleanupBackend := fakePluginBackends.register("migdb.moonrake-plugin-migdb.svc:8080", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != migrate.MigrateSettingsPath {
			http.NotFound(w, r)
			return
		}
		if r.Header.Get(migrate.PluginTokenHeader) != expectedToken {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"code":"unauthenticated","message":"invalid token"}`))
			return
		}
		// Simulate the upgraded plugin backend briefly returning 503 before becoming Ready.
		if calls.Add(1) == 1 {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"code":"unavailable","message":"backend rolling out"}`))
			return
		}
		var req struct {
			ServiceType  string `json:"serviceType"`
			FromVersion  int32  `json:"fromVersion"`
			ToVersion    int32  `json:"toVersion"`
			SettingsJSON string `json:"settingsJson"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		var cur map[string]any
		if err := json.Unmarshal([]byte(req.SettingsJSON), &cur); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		tier := cur["tier"]
		switch tier {
		case "small":
			tier = "starter"
		case "large":
			tier = "enterprise"
		}
		migrated := map[string]any{
			"storageSize":   cur["storage"],
			"tier":          tier,
			"backupEnabled": true,
		}
		outBytes, _ := json.Marshal(migrated)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]string{
			"settingsJson": string(outBytes),
		})
	}))
	defer cleanupBackend()

	svc := &v1alpha1.Service{
		ObjectMeta: metav1.ObjectMeta{Namespace: "migproj", Name: "main-db"},
		Spec: v1alpha1.ServiceSpec{
			Plugin:        "migdb",
			ServiceType:   "db",
			SchemaVersion: 1,
			Settings:      &apiextensionsv1.JSON{Raw: []byte(`{"storage":"25Gi","tier":"small"}`)},
		},
	}
	create(t, svc)

	eventually(t, instanceStatus("migproj-prod", "main-db", func(si *v1alpha1.ServiceInstance) error {
		if si.Status.Phase != v1alpha1.PhaseRunning || si.Status.HelmRelease == nil {
			return fmt.Errorf("phase=%s helm=%+v", si.Status.Phase, si.Status.HelmRelease)
		}
		return nil
	}))

	// Upgrade Plugin to v2.0.0 with schemaVersion 2; the operator calls the
	// plugin backend's MigrateSettings ConnectRPC (retrying past the initial 503).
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
	refV2 := pushServicePlugin(t, "plugins/migdb:2.0.0", &oci.Manifest{
		Name:             "migdb",
		Version:          "2.0.0",
		PluginAPIVersion: "1.0",
		Backend:          &oci.BackendManifest{Port: 8080},
		ServiceTypes: []oci.ServiceTypeManifest{
			{ID: "db", DisplayName: "DB", SchemaVersion: 2, SettingsSchema: schemaV2},
		},
	}, []string{"db"}, true)

	if err := k8s.Get(ctx, client.ObjectKeyFromObject(plugin), plugin); err != nil {
		t.Fatal(err)
	}
	plugin.Spec.Ref = refV2
	if err := k8s.Update(ctx, plugin); err != nil {
		t.Fatal(err)
	}

	// Verify Service automatically migrated v1 -> v2, stored pre-migration backup, and instance redeployed with v2 settings.
	eventually(t, func() error {
		var cur v1alpha1.Service
		if err := k8s.Get(ctx, client.ObjectKeyFromObject(svc), &cur); err != nil {
			return err
		}
		if cur.Spec.SchemaVersion != 2 {
			return fmt.Errorf("service schemaVersion = %d, want 2 (conditions=%+v)", cur.Spec.SchemaVersion, cur.Status.Conditions)
		}
		backup := cur.Annotations[v1alpha1.AnnotationPreMigrationBackup]
		if !strings.Contains(backup, `"storage"`) {
			return fmt.Errorf("pre-migration backup = %q, want original v1 settings", backup)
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

	eventually(t, func() error {
		calls := fakeHelm.installCalls("migproj-prod", "main-db")
		if len(calls) < 2 {
			return fmt.Errorf("expected at least 2 helm deploys (v1 + v2), got %d", len(calls))
		}
		last := calls[len(calls)-1]
		settings, _ := last.Values["settings"].(map[string]any)
		if settings["storageSize"] != "25Gi" || settings["tier"] != "starter" || settings["backupEnabled"] != true {
			return fmt.Errorf("helm v2 settings = %+v", settings)
		}
		return nil
	})

	// Verify PluginNotInScope when a Service in an out-of-scope project references migdb.
	newProject(t, "otherproj", "prod")
	outSvc := &v1alpha1.Service{
		ObjectMeta: metav1.ObjectMeta{Namespace: "otherproj", Name: "blocked-db"},
		Spec: v1alpha1.ServiceSpec{
			Plugin:      "migdb",
			ServiceType: "db",
			Settings:    &apiextensionsv1.JSON{Raw: []byte(`{"storageSize":"10Gi","tier":"starter","backupEnabled":true}`)},
		},
	}
	create(t, outSvc)
	eventually(t, instanceStatus("otherproj-prod", "blocked-db", func(si *v1alpha1.ServiceInstance) error {
		if si.Status.Phase != v1alpha1.PhaseFailed {
			return fmt.Errorf("phase=%s, want Failed", si.Status.Phase)
		}
		return readyIs(si.Status.Conditions, metav1.ConditionFalse, v1alpha1.ReasonPluginNotInScope)
	}))
}
