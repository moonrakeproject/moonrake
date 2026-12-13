package controller

import (
	"context"
	"errors"
	"strings"
	"testing"

	corev1 "k8s.io/api/core/v1"
	rbacv1 "k8s.io/api/rbac/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/types"
	utilruntime "k8s.io/apimachinery/pkg/util/runtime"
	clientgoscheme "k8s.io/client-go/kubernetes/scheme"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"
	"sigs.k8s.io/controller-runtime/pkg/client/interceptor"
	"sigs.k8s.io/controller-runtime/pkg/controller/controllerutil"

	"github.com/moonrakeproject/moonrake/runtimes/kubernetes/operator/internal/workload"
	v1alpha1 "github.com/moonrakeproject/moonrake/state/crd/api/v1alpha1"
)

func newFinalizeTestScheme() *runtime.Scheme {
	scheme := runtime.NewScheme()
	utilruntime.Must(clientgoscheme.AddToScheme(scheme))
	utilruntime.Must(v1alpha1.AddToScheme(scheme))
	return scheme
}

const finalizeTestNamespace = "proj-staging"

func newFinalizeTestInstance(name string, uid types.UID, withFinalizer bool) *v1alpha1.Instance {
	inst := &v1alpha1.Instance{
		ObjectMeta: metav1.ObjectMeta{
			Namespace: finalizeTestNamespace,
			Name:      name,
			UID:       uid,
		},
	}
	if withFinalizer {
		inst.Finalizers = []string{v1alpha1.FinalizerWorkload}
	}
	return inst
}

func TestInstanceFinalizeOutputsSecretGetErrorPreservesFinalizer(t *testing.T) {
	t.Parallel()

	const ns = finalizeTestNamespace
	const name = "db"
	secretName := workload.OutputsSecretName(name)
	scheme := newFinalizeTestScheme()

	inst := newFinalizeTestInstance(name, "inst-uid-1", true)
	sec := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{Namespace: ns, Name: secretName},
		Data:       map[string][]byte{"PASSWORD": []byte("s3cr3t")},
	}
	if err := controllerutil.SetControllerReference(inst, sec, scheme); err != nil {
		t.Fatalf("SetControllerReference: %v", err)
	}

	getErr := apierrors.NewServiceUnavailable("apiserver unavailable")
	c := fake.NewClientBuilder().
		WithScheme(scheme).
		WithObjects(inst, sec).
		WithInterceptorFuncs(interceptor.Funcs{
			Get: func(ctx context.Context, cl client.WithWatch, key client.ObjectKey, obj client.Object, opts ...client.GetOption) error {
				if _, ok := obj.(*corev1.Secret); ok && key.Namespace == ns && key.Name == secretName {
					return getErr
				}
				return cl.Get(ctx, key, obj, opts...)
			},
		}).
		Build()

	var current v1alpha1.Instance
	if err := c.Get(t.Context(), client.ObjectKeyFromObject(inst), &current); err != nil {
		t.Fatalf("get instance: %v", err)
	}

	r := &InstanceReconciler{Client: c, APIReader: c}
	err := r.finalize(t.Context(), &current)
	if err == nil {
		t.Fatal("expected finalize to return error on non-NotFound Secret Get failure, got nil")
	}
	if !errors.Is(err, getErr) {
		t.Fatalf("expected error wrapping %v, got %v", getErr, err)
	}
	if !strings.Contains(err.Error(), "get outputs secret") {
		t.Errorf("expected error to mention getting outputs secret, got %q", err.Error())
	}

	var gotInst v1alpha1.Instance
	if err := c.Get(t.Context(), client.ObjectKeyFromObject(inst), &gotInst); err != nil {
		t.Fatalf("get instance after finalize: %v", err)
	}
	if !controllerutil.ContainsFinalizer(&gotInst, v1alpha1.FinalizerWorkload) {
		t.Fatalf("expected %s finalizer to remain present after transient Secret Get error", v1alpha1.FinalizerWorkload)
	}

	var secList corev1.SecretList
	if err := c.List(t.Context(), &secList, client.InNamespace(ns)); err != nil {
		t.Fatalf("list secrets: %v", err)
	}
	if len(secList.Items) != 1 || secList.Items[0].Name != secretName {
		t.Fatalf("expected outputs secret %q to still exist, got %v", secretName, secList.Items)
	}
}

func TestInstanceFinalizeOutputsSecretNotFoundRemovesFinalizer(t *testing.T) {
	t.Parallel()

	const name = "db"
	scheme := newFinalizeTestScheme()

	inst := newFinalizeTestInstance(name, "inst-uid-2", true)
	c := fake.NewClientBuilder().WithScheme(scheme).WithObjects(inst).Build()

	var current v1alpha1.Instance
	if err := c.Get(t.Context(), client.ObjectKeyFromObject(inst), &current); err != nil {
		t.Fatalf("get instance: %v", err)
	}

	r := &InstanceReconciler{Client: c, APIReader: c}
	if err := r.finalize(t.Context(), &current); err != nil {
		t.Fatalf("finalize with missing outputs secret: %v", err)
	}

	var gotInst v1alpha1.Instance
	if err := c.Get(t.Context(), client.ObjectKeyFromObject(inst), &gotInst); err != nil {
		t.Fatalf("get instance after finalize: %v", err)
	}
	if controllerutil.ContainsFinalizer(&gotInst, v1alpha1.FinalizerWorkload) {
		t.Fatalf("expected %s finalizer to be removed when outputs secret is NotFound", v1alpha1.FinalizerWorkload)
	}
}

func TestInstanceFinalizeDeletesControlledOutputsSecretAndRBAC(t *testing.T) {
	t.Parallel()

	const ns = finalizeTestNamespace
	const name = "db"
	secretName := workload.OutputsSecretName(name)
	rbacName := OutputsUIRBACName(name)
	scheme := newFinalizeTestScheme()

	inst := newFinalizeTestInstance(name, "inst-uid-3", true)
	sec := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{Namespace: ns, Name: secretName},
		Data:       map[string][]byte{"PASSWORD": []byte("s3cr3t")},
	}
	role := &rbacv1.Role{
		ObjectMeta: metav1.ObjectMeta{Namespace: ns, Name: rbacName},
	}
	rb := &rbacv1.RoleBinding{
		ObjectMeta: metav1.ObjectMeta{Namespace: ns, Name: rbacName},
	}
	for _, owned := range []client.Object{sec, role, rb} {
		if err := controllerutil.SetControllerReference(inst, owned, scheme); err != nil {
			t.Fatalf("SetControllerReference(%T): %v", owned, err)
		}
	}

	c := fake.NewClientBuilder().WithScheme(scheme).WithObjects(inst, sec, role, rb).Build()

	var current v1alpha1.Instance
	if err := c.Get(t.Context(), client.ObjectKeyFromObject(inst), &current); err != nil {
		t.Fatalf("get instance: %v", err)
	}

	r := &InstanceReconciler{Client: c, APIReader: c}
	if err := r.finalize(t.Context(), &current); err != nil {
		t.Fatalf("finalize controlled outputs secret: %v", err)
	}

	var gotSec corev1.Secret
	if err := c.Get(t.Context(), client.ObjectKeyFromObject(sec), &gotSec); !apierrors.IsNotFound(err) {
		t.Fatalf("expected controlled outputs secret to be deleted, got err=%v", err)
	}
	var gotRole rbacv1.Role
	if err := c.Get(t.Context(), client.ObjectKeyFromObject(role), &gotRole); !apierrors.IsNotFound(err) {
		t.Fatalf("expected controlled outputs role to be deleted, got err=%v", err)
	}
	var gotRB rbacv1.RoleBinding
	if err := c.Get(t.Context(), client.ObjectKeyFromObject(rb), &gotRB); !apierrors.IsNotFound(err) {
		t.Fatalf("expected controlled outputs rolebinding to be deleted, got err=%v", err)
	}

	var gotInst v1alpha1.Instance
	if err := c.Get(t.Context(), client.ObjectKeyFromObject(inst), &gotInst); err != nil {
		t.Fatalf("get instance after finalize: %v", err)
	}
	if controllerutil.ContainsFinalizer(&gotInst, v1alpha1.FinalizerWorkload) {
		t.Fatalf("expected %s finalizer to be removed", v1alpha1.FinalizerWorkload)
	}
}

func TestInstanceFinalizePreservesUnownedOutputsSecret(t *testing.T) {
	t.Parallel()

	const ns = finalizeTestNamespace
	const name = "db"
	secretName := workload.OutputsSecretName(name)
	scheme := newFinalizeTestScheme()

	otherInst := newFinalizeTestInstance("other", "other-uid", false)

	tests := []struct {
		name      string
		makeOwner func(t *testing.T, sec *corev1.Secret)
	}{
		{
			name:      "no owner reference",
			makeOwner: func(*testing.T, *corev1.Secret) {},
		},
		{
			name: "controlled by different instance",
			makeOwner: func(t *testing.T, sec *corev1.Secret) {
				t.Helper()
				if err := controllerutil.SetControllerReference(otherInst, sec, scheme); err != nil {
					t.Fatalf("SetControllerReference: %v", err)
				}
			},
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()

			inst := newFinalizeTestInstance(name, "inst-uid-4", true)
			sec := &corev1.Secret{
				ObjectMeta: metav1.ObjectMeta{Namespace: ns, Name: secretName},
				Data:       map[string][]byte{"USER_KEY": []byte("keep-me")},
			}
			tc.makeOwner(t, sec)

			c := fake.NewClientBuilder().WithScheme(scheme).WithObjects(inst, sec).Build()

			var current v1alpha1.Instance
			if err := c.Get(t.Context(), client.ObjectKeyFromObject(inst), &current); err != nil {
				t.Fatalf("get instance: %v", err)
			}

			r := &InstanceReconciler{Client: c, APIReader: c}
			if err := r.finalize(t.Context(), &current); err != nil {
				t.Fatalf("finalize with unowned outputs secret: %v", err)
			}

			var gotSec corev1.Secret
			if err := c.Get(t.Context(), client.ObjectKeyFromObject(sec), &gotSec); err != nil {
				t.Fatalf("expected unowned outputs secret to be preserved, got err=%v", err)
			}
			if string(gotSec.Data["USER_KEY"]) != "keep-me" {
				t.Errorf("unexpected secret data: %q", string(gotSec.Data["USER_KEY"]))
			}

			var gotInst v1alpha1.Instance
			if err := c.Get(t.Context(), client.ObjectKeyFromObject(inst), &gotInst); err != nil {
				t.Fatalf("get instance after finalize: %v", err)
			}
			if controllerutil.ContainsFinalizer(&gotInst, v1alpha1.FinalizerWorkload) {
				t.Fatalf("expected %s finalizer to be removed", v1alpha1.FinalizerWorkload)
			}
		})
	}
}

func TestInstanceFinalizeOutputsSecretDeleteErrorPreservesFinalizer(t *testing.T) {
	t.Parallel()

	const ns = finalizeTestNamespace
	const name = "db"
	secretName := workload.OutputsSecretName(name)
	scheme := newFinalizeTestScheme()

	inst := newFinalizeTestInstance(name, "inst-uid-5", true)
	sec := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{Namespace: ns, Name: secretName},
		Data:       map[string][]byte{"PASSWORD": []byte("s3cr3t")},
	}
	if err := controllerutil.SetControllerReference(inst, sec, scheme); err != nil {
		t.Fatalf("SetControllerReference: %v", err)
	}

	delErr := apierrors.NewInternalError(errors.New("delete failed"))
	c := fake.NewClientBuilder().
		WithScheme(scheme).
		WithObjects(inst, sec).
		WithInterceptorFuncs(interceptor.Funcs{
			Delete: func(ctx context.Context, cl client.WithWatch, obj client.Object, opts ...client.DeleteOption) error {
				if s, ok := obj.(*corev1.Secret); ok && s.Namespace == ns && s.Name == secretName {
					return delErr
				}
				return cl.Delete(ctx, obj, opts...)
			},
		}).
		Build()

	var current v1alpha1.Instance
	if err := c.Get(t.Context(), client.ObjectKeyFromObject(inst), &current); err != nil {
		t.Fatalf("get instance: %v", err)
	}

	r := &InstanceReconciler{Client: c, APIReader: c}
	err := r.finalize(t.Context(), &current)
	if err == nil {
		t.Fatal("expected finalize to return error on Secret Delete failure, got nil")
	}
	if !errors.Is(err, delErr) {
		t.Fatalf("expected error wrapping %v, got %v", delErr, err)
	}

	var gotInst v1alpha1.Instance
	if err := c.Get(t.Context(), client.ObjectKeyFromObject(inst), &gotInst); err != nil {
		t.Fatalf("get instance after finalize: %v", err)
	}
	if !controllerutil.ContainsFinalizer(&gotInst, v1alpha1.FinalizerWorkload) {
		t.Fatalf("expected %s finalizer to remain present after Secret Delete error", v1alpha1.FinalizerWorkload)
	}
}
