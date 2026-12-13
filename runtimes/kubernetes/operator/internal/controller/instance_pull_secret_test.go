package controller

import (
	"context"
	"errors"
	"testing"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/types"
	utilruntime "k8s.io/apimachinery/pkg/util/runtime"
	clientgoscheme "k8s.io/client-go/kubernetes/scheme"
	"k8s.io/utils/ptr"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"

	v1alpha1 "github.com/moonrakeproject/moonrake/state/crd/api/v1alpha1"
)

type failingReader struct {
	client.Reader
	err error
}

func (r failingReader) Get(_ context.Context, _ client.ObjectKey, _ client.Object, _ ...client.GetOption) error {
	return r.err
}

func newPullSecretTestScheme(t *testing.T) *runtime.Scheme {
	t.Helper()
	scheme := runtime.NewScheme()
	utilruntime.Must(clientgoscheme.AddToScheme(scheme))
	utilruntime.Must(v1alpha1.AddToScheme(scheme))
	return scheme
}

func newOwnedPullSecret(inst *v1alpha1.Instance) *corev1.Secret {
	return &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{
			Namespace: inst.Namespace,
			Name:      pullSecretName(inst.Name),
			Labels: map[string]string{
				v1alpha1.LabelManagedBy: v1alpha1.ManagedByValue,
			},
			OwnerReferences: []metav1.OwnerReference{{
				APIVersion:         v1alpha1.GroupVersion.String(),
				Kind:               "Instance",
				Name:               inst.Name,
				UID:                inst.UID,
				Controller:         ptr.To(true),
				BlockOwnerDeletion: ptr.To(true),
			}},
		},
		Type: corev1.SecretTypeDockerConfigJson,
		Data: map[string][]byte{corev1.DockerConfigJsonKey: []byte(`{"auths":{"ghcr.io":{"auth":"dXNlcjpwYXNz"}}}`)},
	}
}

func newPullSecretTestFixtures(pullRef *v1alpha1.PullSecretRef) (*corev1.Namespace, *v1alpha1.Environment, *v1alpha1.Component, *v1alpha1.Instance) {
	ns := &corev1.Namespace{
		ObjectMeta: metav1.ObjectMeta{
			Name: "proj-staging",
			Labels: map[string]string{
				v1alpha1.LabelManagedBy:   v1alpha1.ManagedByValue,
				v1alpha1.LabelProject:     "proj",
				v1alpha1.LabelEnvironment: "staging",
			},
		},
	}
	env := &v1alpha1.Environment{
		ObjectMeta: metav1.ObjectMeta{Namespace: "proj", Name: "staging"},
	}
	comp := &v1alpha1.Component{
		ObjectMeta: metav1.ObjectMeta{Namespace: "proj", Name: "api"},
		Spec: v1alpha1.ComponentSpec{
			Port: 8080,
			Source: v1alpha1.Source{
				Type: v1alpha1.SourceGitHub,
				Config: v1alpha1.SourceConfig{
					Image:      "ghcr.io/acme/api",
					Tag:        "1.0",
					PullSecret: pullRef,
				},
			},
		},
	}
	inst := &v1alpha1.Instance{
		ObjectMeta: metav1.ObjectMeta{
			Namespace:  "proj-staging",
			Name:       "api",
			UID:        types.UID("inst-uid-1"),
			Generation: 1,
			Labels:     instanceLabels("proj", "staging", "api"),
		},
		Spec: v1alpha1.InstanceSpec{
			Component: "api",
			Release:   v1alpha1.Release{Type: v1alpha1.ReleaseTrack},
		},
	}
	return ns, env, comp, inst
}

func TestInstanceReconcilerDeleteOwnedPullSecret(t *testing.T) {
	t.Parallel()

	scheme := newPullSecretTestScheme(t)
	inst := &v1alpha1.Instance{
		ObjectMeta: metav1.ObjectMeta{
			Namespace: "proj-staging",
			Name:      "api",
			UID:       types.UID("inst-uid-1"),
		},
	}
	key := client.ObjectKey{Namespace: inst.Namespace, Name: pullSecretName(inst.Name)}

	t.Run("deletes secret controlled by instance", func(t *testing.T) {
		t.Parallel()

		c := fake.NewClientBuilder().WithScheme(scheme).WithObjects(newOwnedPullSecret(inst)).Build()
		r := &InstanceReconciler{Client: c}

		if err := r.deleteOwnedPullSecret(t.Context(), inst); err != nil {
			t.Fatalf("deleteOwnedPullSecret() unexpected error: %v", err)
		}
		var sec corev1.Secret
		if err := c.Get(t.Context(), key, &sec); !apierrors.IsNotFound(err) {
			t.Fatalf("expected secret to be deleted, got err=%v", err)
		}
	})

	t.Run("ignores missing secret", func(t *testing.T) {
		t.Parallel()

		c := fake.NewClientBuilder().WithScheme(scheme).Build()
		r := &InstanceReconciler{Client: c}

		if err := r.deleteOwnedPullSecret(t.Context(), inst); err != nil {
			t.Fatalf("deleteOwnedPullSecret() unexpected error: %v", err)
		}
	})

	t.Run("does not delete unowned secret", func(t *testing.T) {
		t.Parallel()

		unowned := &corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{
				Namespace: inst.Namespace,
				Name:      pullSecretName(inst.Name),
				Labels:    map[string]string{v1alpha1.LabelManagedBy: v1alpha1.ManagedByValue},
			},
			Type: corev1.SecretTypeOpaque,
			Data: map[string][]byte{"keep": []byte("yes")},
		}
		c := fake.NewClientBuilder().WithScheme(scheme).WithObjects(unowned).Build()
		r := &InstanceReconciler{Client: c}

		if err := r.deleteOwnedPullSecret(t.Context(), inst); err != nil {
			t.Fatalf("deleteOwnedPullSecret() unexpected error: %v", err)
		}
		var sec corev1.Secret
		if err := c.Get(t.Context(), key, &sec); err != nil {
			t.Fatalf("expected unowned secret to remain, got err=%v", err)
		}
	})

	t.Run("does not delete secret controlled by another instance", func(t *testing.T) {
		t.Parallel()

		otherOwned := newOwnedPullSecret(&v1alpha1.Instance{
			ObjectMeta: metav1.ObjectMeta{
				Namespace: inst.Namespace,
				Name:      inst.Name,
				UID:       types.UID("other-inst-uid"),
			},
		})
		c := fake.NewClientBuilder().WithScheme(scheme).WithObjects(otherOwned).Build()
		r := &InstanceReconciler{Client: c}

		if err := r.deleteOwnedPullSecret(t.Context(), inst); err != nil {
			t.Fatalf("deleteOwnedPullSecret() unexpected error: %v", err)
		}
		var sec corev1.Secret
		if err := c.Get(t.Context(), key, &sec); err != nil {
			t.Fatalf("expected secret owned by another instance to remain, got err=%v", err)
		}
	})
}

func TestInstanceReconcilerReconcileDeletesStalePullSecret(t *testing.T) {
	t.Parallel()

	scheme := newPullSecretTestScheme(t)
	pullKey := client.ObjectKey{Namespace: "proj-staging", Name: "api-pull"}

	t.Run("removing pullSecret from component deletes owned pull secret and clears deployment imagePullSecrets", func(t *testing.T) {
		t.Parallel()

		ns, env, comp, inst := newPullSecretTestFixtures(&v1alpha1.PullSecretRef{Name: "project-pull"})
		projectPull := &corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{Namespace: "proj", Name: "project-pull"},
			Type:       corev1.SecretTypeDockerConfigJson,
			Data:       map[string][]byte{corev1.DockerConfigJsonKey: []byte(`{"auths":{"ghcr.io":{"auth":"dXNlcjpwYXNz"}}}`)},
		}

		c := fake.NewClientBuilder().WithScheme(scheme).WithObjects(ns, env, comp, inst, projectPull).Build()
		r := &InstanceReconciler{
			Client:    c,
			APIReader: c,
			Resolver:  &recordingResolver{digest: testPluginDigest},
			Options:   Options{OperatorNamespace: "moonrake"},
		}

		// First reconcile creates <instance>-pull and attaches it to the Deployment.
		st := &instanceStatus{InstanceStatus: &v1alpha1.InstanceStatus{}, generation: inst.Generation}
		if _, err := r.reconcile(t.Context(), inst, st); err != nil {
			t.Fatalf("initial reconcile() unexpected error: %v", err)
		}
		var sec corev1.Secret
		if err := c.Get(t.Context(), pullKey, &sec); err != nil {
			t.Fatalf("expected owned pull secret to be created, got err=%v", err)
		}
		var deploy appsv1.Deployment
		if err := c.Get(t.Context(), client.ObjectKeyFromObject(inst), &deploy); err != nil {
			t.Fatalf("get deployment: %v", err)
		}
		if len(deploy.Spec.Template.Spec.ImagePullSecrets) != 1 || deploy.Spec.Template.Spec.ImagePullSecrets[0].Name != pullKey.Name {
			t.Fatalf("initial imagePullSecrets = %+v, want [%s]", deploy.Spec.Template.Spec.ImagePullSecrets, pullKey.Name)
		}

		// Clearing pullSecret removes <instance>-pull and clears imagePullSecrets.
		comp.Spec.Source.Config.PullSecret = nil
		if err := c.Update(t.Context(), comp); err != nil {
			t.Fatalf("update component: %v", err)
		}
		st = &instanceStatus{InstanceStatus: st.InstanceStatus.DeepCopy(), generation: inst.Generation}
		res, err := r.reconcile(t.Context(), inst, st)
		if err != nil {
			t.Fatalf("reconcile() after clearing pullSecret unexpected error: %v", err)
		}
		if res.RequeueAfter != 0 {
			t.Fatalf("RequeueAfter = %v, want 0", res.RequeueAfter)
		}
		if err := c.Get(t.Context(), pullKey, &sec); !apierrors.IsNotFound(err) {
			t.Fatalf("expected owned pull secret to be deleted, got err=%v", err)
		}
		deploy = appsv1.Deployment{}
		if err := c.Get(t.Context(), client.ObjectKeyFromObject(inst), &deploy); err != nil {
			t.Fatalf("get deployment after clearing pullSecret: %v", err)
		}
		if len(deploy.Spec.Template.Spec.ImagePullSecrets) != 0 {
			t.Fatalf("imagePullSecrets after clearing pullSecret = %+v, want empty", deploy.Spec.Template.Spec.ImagePullSecrets)
		}
	})

	t.Run("revoking project access on cluster pull secret deletes owned pull secret", func(t *testing.T) {
		t.Parallel()

		ns, env, comp, inst := newPullSecretTestFixtures(&v1alpha1.PullSecretRef{
			Name:  "shared-pull",
			Scope: v1alpha1.RegistryCluster,
		})
		shared := &corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{
				Namespace:   "moonrake",
				Name:        "shared-pull",
				Annotations: map[string]string{v1alpha1.AnnotationAllowedProjects: "other-project"},
			},
			Type: corev1.SecretTypeDockerConfigJson,
			Data: map[string][]byte{corev1.DockerConfigJsonKey: []byte(`{"auths":{}}`)},
		}
		ownedPull := newOwnedPullSecret(inst)

		c := fake.NewClientBuilder().WithScheme(scheme).WithObjects(ns, env, comp, inst, shared, ownedPull).Build()
		r := &InstanceReconciler{
			Client:    c,
			APIReader: c,
			Resolver:  &recordingResolver{digest: testPluginDigest},
			Options:   Options{OperatorNamespace: "moonrake"},
		}
		st := &instanceStatus{InstanceStatus: &v1alpha1.InstanceStatus{}, generation: inst.Generation}

		res, err := r.reconcile(t.Context(), inst, st)
		if err != nil {
			t.Fatalf("reconcile() unexpected error: %v", err)
		}
		if res.RequeueAfter != retryAfter {
			t.Fatalf("RequeueAfter = %v, want %v", res.RequeueAfter, retryAfter)
		}
		ready := meta.FindStatusCondition(st.Conditions, v1alpha1.ConditionReady)
		if ready == nil || ready.Status != metav1.ConditionFalse || ready.Reason != v1alpha1.ReasonPullSecretNotAllowed {
			t.Fatalf("Ready condition = %+v, want False/%s", ready, v1alpha1.ReasonPullSecretNotAllowed)
		}

		var sec corev1.Secret
		if err := c.Get(t.Context(), pullKey, &sec); !apierrors.IsNotFound(err) {
			t.Fatalf("expected owned pull secret to be deleted on revocation, got err=%v", err)
		}
	})

	t.Run("deleting source pull secret deletes owned pull secret", func(t *testing.T) {
		t.Parallel()

		ns, env, comp, inst := newPullSecretTestFixtures(&v1alpha1.PullSecretRef{
			Name:  "deleted-pull",
			Scope: v1alpha1.RegistryCluster,
		})
		ownedPull := newOwnedPullSecret(inst)

		c := fake.NewClientBuilder().WithScheme(scheme).WithObjects(ns, env, comp, inst, ownedPull).Build()
		r := &InstanceReconciler{
			Client:    c,
			APIReader: c,
			Resolver:  &recordingResolver{digest: testPluginDigest},
			Options:   Options{OperatorNamespace: "moonrake"},
		}
		st := &instanceStatus{InstanceStatus: &v1alpha1.InstanceStatus{}, generation: inst.Generation}

		res, err := r.reconcile(t.Context(), inst, st)
		if err != nil {
			t.Fatalf("reconcile() unexpected error: %v", err)
		}
		if res.RequeueAfter != retryAfter {
			t.Fatalf("RequeueAfter = %v, want %v", res.RequeueAfter, retryAfter)
		}
		ready := meta.FindStatusCondition(st.Conditions, v1alpha1.ConditionReady)
		if ready == nil || ready.Status != metav1.ConditionFalse || ready.Reason != v1alpha1.ReasonPullSecretNotFound {
			t.Fatalf("Ready condition = %+v, want False/%s", ready, v1alpha1.ReasonPullSecretNotFound)
		}

		var sec corev1.Secret
		if err := c.Get(t.Context(), pullKey, &sec); !apierrors.IsNotFound(err) {
			t.Fatalf("expected owned pull secret to be deleted when source secret is missing, got err=%v", err)
		}
	})

	t.Run("unowned secret with pull secret name is preserved when pullSecret is nil or revoked", func(t *testing.T) {
		t.Parallel()

		for _, tc := range []struct {
			name    string
			pullRef *v1alpha1.PullSecretRef
			extra   []client.Object
		}{
			{
				name:    "pullSecret cleared",
				pullRef: nil,
			},
			{
				name:    "project access revoked",
				pullRef: &v1alpha1.PullSecretRef{Name: "shared-pull", Scope: v1alpha1.RegistryCluster},
				extra: []client.Object{&corev1.Secret{
					ObjectMeta: metav1.ObjectMeta{
						Namespace:   "moonrake",
						Name:        "shared-pull",
						Annotations: map[string]string{v1alpha1.AnnotationAllowedProjects: "other"},
					},
					Type: corev1.SecretTypeDockerConfigJson,
					Data: map[string][]byte{corev1.DockerConfigJsonKey: []byte(`{"auths":{}}`)},
				}},
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()

				ns, env, comp, inst := newPullSecretTestFixtures(tc.pullRef)
				unowned := &corev1.Secret{
					ObjectMeta: metav1.ObjectMeta{
						Namespace: inst.Namespace,
						Name:      pullSecretName(inst.Name),
					},
					Type: corev1.SecretTypeOpaque,
					Data: map[string][]byte{"user": []byte("data")},
				}
				objs := append([]client.Object{ns, env, comp, inst, unowned}, tc.extra...)
				c := fake.NewClientBuilder().WithScheme(scheme).WithObjects(objs...).Build()
				r := &InstanceReconciler{
					Client:    c,
					APIReader: c,
					Resolver:  &recordingResolver{digest: testPluginDigest},
					Options:   Options{OperatorNamespace: "moonrake"},
				}
				st := &instanceStatus{InstanceStatus: &v1alpha1.InstanceStatus{}, generation: inst.Generation}

				if _, err := r.reconcile(t.Context(), inst, st); err != nil {
					t.Fatalf("reconcile() unexpected error: %v", err)
				}

				var sec corev1.Secret
				if err := c.Get(t.Context(), pullKey, &sec); err != nil {
					t.Fatalf("expected unowned secret to remain untouched, got err=%v", err)
				}
			})
		}
	})

	t.Run("transient API error reading source pull secret preserves owned pull secret", func(t *testing.T) {
		t.Parallel()

		ns, env, comp, inst := newPullSecretTestFixtures(&v1alpha1.PullSecretRef{
			Name:  "shared-pull",
			Scope: v1alpha1.RegistryCluster,
		})
		ownedPull := newOwnedPullSecret(inst)

		c := fake.NewClientBuilder().WithScheme(scheme).WithObjects(ns, env, comp, inst, ownedPull).Build()
		r := &InstanceReconciler{
			Client:    c,
			APIReader: failingReader{Reader: c, err: errors.New("apiserver temporarily unavailable")},
			Resolver:  &recordingResolver{digest: testPluginDigest},
			Options:   Options{OperatorNamespace: "moonrake"},
		}
		st := &instanceStatus{InstanceStatus: &v1alpha1.InstanceStatus{}, generation: inst.Generation}

		if _, err := r.reconcile(t.Context(), inst, st); err == nil {
			t.Fatalf("reconcile() expected transient error, got nil")
		}

		var sec corev1.Secret
		if err := c.Get(t.Context(), pullKey, &sec); err != nil {
			t.Fatalf("expected owned pull secret to remain on transient API error, got err=%v", err)
		}
	})
}
