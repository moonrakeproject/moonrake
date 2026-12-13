package workload

import (
	"context"
	"slices"
	"strings"
	"testing"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/types"
	clientgoscheme "k8s.io/client-go/kubernetes/scheme"
	"k8s.io/utils/ptr"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"
	gatewayv1 "sigs.k8s.io/gateway-api/apis/v1"

	"github.com/moonrakeproject/moonrake/packages/core/oci"
	coreworkload "github.com/moonrakeproject/moonrake/packages/core/workload"
	v1alpha1 "github.com/moonrakeproject/moonrake/state/crd/api/v1alpha1"
)

func testScheme(t *testing.T) *runtime.Scheme {
	t.Helper()
	s := runtime.NewScheme()
	if err := clientgoscheme.AddToScheme(s); err != nil {
		t.Fatalf("add clientgo scheme: %v", err)
	}
	if err := v1alpha1.AddToScheme(s); err != nil {
		t.Fatalf("add v1alpha1 scheme: %v", err)
	}
	return s
}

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

func TestReconcileSecrets(t *testing.T) {
	t.Parallel()

	scheme := testScheme(t)
	newInst := func() *v1alpha1.Instance {
		return &v1alpha1.Instance{
			ObjectMeta: metav1.ObjectMeta{
				Name:      "db",
				Namespace: "proj-prod",
				UID:       types.UID("inst-uid-1"),
			},
		}
	}
	labels := Labels("proj", "prod", "db", "db", "postgres")

	t.Run("no-op when specs empty and secret missing", func(t *testing.T) {
		t.Parallel()
		inst := newInst()
		c := fake.NewClientBuilder().WithScheme(scheme).WithObjects(inst).Build()

		got, err := ReconcileSecrets(context.Background(), ReconcileSecretsArgs{
			Client:   c,
			Scheme:   scheme,
			Instance: inst,
			Labels:   labels,
		})
		if err != nil {
			t.Fatalf("ReconcileSecrets: %v", err)
		}
		if len(got) != 0 {
			t.Fatalf("got %v, want empty map", got)
		}
		var sec corev1.Secret
		err = c.Get(context.Background(), client.ObjectKey{Namespace: inst.Namespace, Name: SecretsSecretName(inst.Name)}, &sec)
		if !apierrors.IsNotFound(err) {
			t.Fatalf("expected secret not found, got err=%v", err)
		}
	})

	t.Run("creates immutable secrets, preserves existing values, adds new keys, and syncs labels", func(t *testing.T) {
		t.Parallel()
		inst := newInst()
		c := fake.NewClientBuilder().WithScheme(scheme).WithObjects(inst).Build()

		first, err := ReconcileSecrets(context.Background(), ReconcileSecretsArgs{
			Client:    c,
			APIReader: c,
			Scheme:    scheme,
			Instance:  inst,
			Labels:    labels,
			Specs: map[string]oci.WorkloadSecretSpec{
				"password": {Generate: oci.SecretGenerateAlphanumeric, Length: 24},
			},
		})
		if err != nil {
			t.Fatalf("ReconcileSecrets pass 1: %v", err)
		}
		if len(first["password"]) != 24 {
			t.Fatalf("password length = %d, want 24", len(first["password"]))
		}

		var sec corev1.Secret
		if err := c.Get(context.Background(), client.ObjectKey{Namespace: inst.Namespace, Name: SecretsSecretName(inst.Name)}, &sec); err != nil {
			t.Fatalf("get secret: %v", err)
		}
		if !metav1.IsControlledBy(&sec, inst) {
			t.Fatal("expected secret to be controlled by instance")
		}
		if string(sec.Data["password"]) != first["password"] {
			t.Fatalf("stored password = %q, want %q", string(sec.Data["password"]), first["password"])
		}

		updatedLabels := Labels("proj", "prod", "db", "db", "postgres-v2")
		second, err := ReconcileSecrets(context.Background(), ReconcileSecretsArgs{
			Client:    c,
			APIReader: c,
			Scheme:    scheme,
			Instance:  inst,
			Labels:    updatedLabels,
			Specs: map[string]oci.WorkloadSecretSpec{
				"password": {Generate: oci.SecretGenerateAlphanumeric, Length: 24},
				"token":    {Generate: oci.SecretGenerateAlphanumeric, Length: 16},
			},
		})
		if err != nil {
			t.Fatalf("ReconcileSecrets pass 2: %v", err)
		}
		if second["password"] != first["password"] {
			t.Fatalf("existing password rotated: got %q, want %q", second["password"], first["password"])
		}
		if len(second["token"]) != 16 {
			t.Fatalf("token length = %d, want 16", len(second["token"]))
		}

		if err := c.Get(context.Background(), client.ObjectKey{Namespace: inst.Namespace, Name: SecretsSecretName(inst.Name)}, &sec); err != nil {
			t.Fatalf("get updated secret: %v", err)
		}
		if sec.Labels[v1alpha1.LabelPlugin] != "postgres-v2" {
			t.Fatalf("secret plugin label = %q, want postgres-v2", sec.Labels[v1alpha1.LabelPlugin])
		}
		if string(sec.Data["token"]) != second["token"] {
			t.Fatalf("stored token = %q, want %q", string(sec.Data["token"]), second["token"])
		}
	})

	t.Run("rejects updating secret not owned by instance", func(t *testing.T) {
		t.Parallel()
		inst := newInst()
		foreign := &corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{
				Name:      SecretsSecretName(inst.Name),
				Namespace: inst.Namespace,
			},
			Data: map[string][]byte{"existing": []byte("keep")},
		}
		c := fake.NewClientBuilder().WithScheme(scheme).WithObjects(inst, foreign).Build()

		_, err := ReconcileSecrets(context.Background(), ReconcileSecretsArgs{
			Client:   c,
			Scheme:   scheme,
			Instance: inst,
			Labels:   labels,
			Specs: map[string]oci.WorkloadSecretSpec{
				"password": {Generate: oci.SecretGenerateAlphanumeric, Length: 16},
			},
		})
		if err == nil || !strings.Contains(err.Error(), "not owned by instance") {
			t.Fatalf("got err=%v, want ownership error", err)
		}
	})
}

func TestReconcilePopulatesSecretsOnResult(t *testing.T) {
	t.Parallel()

	scheme := testScheme(t)
	inst := &v1alpha1.Instance{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "cache",
			Namespace: "proj-prod",
			UID:       types.UID("inst-uid-cache"),
		},
		Spec: v1alpha1.InstanceSpec{Component: "cache"},
	}
	comp := &v1alpha1.Component{
		ObjectMeta: metav1.ObjectMeta{Name: "cache", Namespace: "proj"},
	}
	c := fake.NewClientBuilder().WithScheme(scheme).WithObjects(inst).Build()

	res, err := Reconcile(context.Background(), ReconcileArgs{
		Client:      c,
		APIReader:   c,
		Scheme:      scheme,
		Instance:    inst,
		Component:   comp,
		Environment: "prod",
		Project:     "proj",
		Plugin:      "valkey",
		Spec: oci.WorkloadSpec{
			Kind:  oci.WorkloadKindStateful,
			Image: "valkey/valkey:8-alpine",
			Ports: []oci.WorkloadPort{{Name: "valkey", Port: "6379"}},
			Secrets: map[string]oci.WorkloadSecretSpec{
				"password": {Generate: oci.SecretGenerateAlphanumeric, Length: 32},
			},
			Env: map[string]oci.WorkloadEnvValue{
				"VALKEY_PASSWORD": {Value: "{{ .secrets.password }}"},
			},
		},
	})
	if err != nil {
		t.Fatalf("Reconcile: %v", err)
	}
	pw := res.Secrets["password"]
	if len(pw) != 32 {
		t.Fatalf("res.Secrets[password] length = %d, want 32", len(pw))
	}

	var sec corev1.Secret
	if err := c.Get(context.Background(), client.ObjectKey{Namespace: inst.Namespace, Name: SecretsSecretName(inst.Name)}, &sec); err != nil {
		t.Fatalf("get managed secret: %v", err)
	}
	if string(sec.Data["password"]) != pw {
		t.Fatalf("Secret data password = %q, want %q", string(sec.Data["password"]), pw)
	}

	var sts appsv1.StatefulSet
	if err := c.Get(context.Background(), client.ObjectKey{Namespace: inst.Namespace, Name: inst.Name}, &sts); err != nil {
		t.Fatalf("get StatefulSet: %v", err)
	}
	var pwEnv *corev1.EnvVar
	for i := range sts.Spec.Template.Spec.Containers[0].Env {
		if sts.Spec.Template.Spec.Containers[0].Env[i].Name == "VALKEY_PASSWORD" {
			pwEnv = &sts.Spec.Template.Spec.Containers[0].Env[i]
			break
		}
	}
	if pwEnv == nil || pwEnv.ValueFrom == nil || pwEnv.ValueFrom.SecretKeyRef == nil {
		t.Fatalf("expected VALKEY_PASSWORD SecretKeyRef, got %+v", pwEnv)
	}
	if pwEnv.ValueFrom.SecretKeyRef.Name != SecretsSecretName(inst.Name) || pwEnv.ValueFrom.SecretKeyRef.Key != "password" {
		t.Fatalf("VALKEY_PASSWORD SecretKeyRef = %+v, want %s/password", pwEnv.ValueFrom.SecretKeyRef, SecretsSecretName(inst.Name))
	}
}

func TestSchemeFor(t *testing.T) {
	t.Parallel()

	gw := &gatewayv1.Gateway{
		Spec: gatewayv1.GatewaySpec{
			Listeners: []gatewayv1.Listener{
				{
					Name:     "http",
					Protocol: gatewayv1.HTTPProtocolType,
				},
				{
					Name:     "https-exact",
					Protocol: gatewayv1.HTTPSProtocolType,
					Hostname: ptr.To(gatewayv1.Hostname("exact.example.com")),
				},
				{
					Name:     "https-wild",
					Protocol: gatewayv1.HTTPSProtocolType,
					Hostname: ptr.To(gatewayv1.Hostname("*.apps.example.com")),
				},
				{
					Name:     "https-empty-host",
					Protocol: gatewayv1.HTTPSProtocolType,
					Hostname: ptr.To(gatewayv1.Hostname("")),
				},
			},
		},
	}

	gwNoCatchAll := &gatewayv1.Gateway{
		Spec: gatewayv1.GatewaySpec{
			Listeners: []gatewayv1.Listener{
				{
					Name:     "http",
					Protocol: gatewayv1.HTTPProtocolType,
				},
				{
					Name:     "https-exact",
					Protocol: gatewayv1.HTTPSProtocolType,
					Hostname: ptr.To(gatewayv1.Hostname("exact.example.com")),
				},
				{
					Name:     "https-wild",
					Protocol: gatewayv1.HTTPSProtocolType,
					Hostname: ptr.To(gatewayv1.Hostname("*.apps.example.com")),
				},
			},
		},
	}

	gwNilHostname := &gatewayv1.Gateway{
		Spec: gatewayv1.GatewaySpec{
			Listeners: []gatewayv1.Listener{
				{
					Name:     "https",
					Protocol: gatewayv1.HTTPSProtocolType,
				},
			},
		},
	}

	tests := []struct {
		name     string
		gw       *gatewayv1.Gateway
		listener string
		host     string
		want     string
	}{
		{
			name: "nil gateway returns http",
			gw:   nil,
			host: "api.apps.example.com",
			want: "http",
		},
		{
			name: "http-only listener returns http",
			gw: &gatewayv1.Gateway{
				Spec: gatewayv1.GatewaySpec{
					Listeners: []gatewayv1.Listener{{Name: "http", Protocol: gatewayv1.HTTPProtocolType}},
				},
			},
			host: "api.example.com",
			want: "http",
		},
		{
			name: "nil hostname on https listener matches any host",
			gw:   gwNilHostname,
			host: "anything.example.org",
			want: "https",
		},
		{
			name:     "empty hostname on https listener matches any host",
			gw:       gw,
			listener: "https-empty-host",
			host:     "anything.example.org",
			want:     "https",
		},
		{
			name: "exact hostname matches https listener",
			gw:   gwNoCatchAll,
			host: "exact.example.com",
			want: "https",
		},
		{
			name: "wildcard hostname matches subdomain",
			gw:   gwNoCatchAll,
			host: "api.apps.example.com",
			want: "https",
		},
		{
			name: "wildcard hostname does not match apex domain",
			gw:   gwNoCatchAll,
			host: "apps.example.com",
			want: "http",
		},
		{
			name: "wildcard hostname does not match bare suffix",
			gw:   gwNoCatchAll,
			host: ".apps.example.com",
			want: "http",
		},
		{
			name: "non-matching host falls back to http",
			gw:   gwNoCatchAll,
			host: "other.example.com",
			want: "http",
		},
		{
			name:     "listener filter restricts to http listener",
			gw:       gw,
			listener: "http",
			host:     "exact.example.com",
			want:     "http",
		},
		{
			name:     "listener filter matches named https listener",
			gw:       gwNoCatchAll,
			listener: "https-wild",
			host:     "web.apps.example.com",
			want:     "https",
		},
		{
			name:     "listener filter rejects non-matching host on named listener",
			gw:       gwNoCatchAll,
			listener: "https-exact",
			host:     "web.apps.example.com",
			want:     "http",
		},
		{
			name:     "unknown listener returns http",
			gw:       gw,
			listener: "nonexistent",
			host:     "exact.example.com",
			want:     "http",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got := SchemeFor(tc.gw, tc.listener, tc.host)
			if got != tc.want {
				t.Fatalf("SchemeFor(..., %q, %q) = %q, want %q", tc.listener, tc.host, got, tc.want)
			}
		})
	}
}

func TestRouteRejection(t *testing.T) {
	t.Parallel()

	gw := GatewayConfig{Namespace: "gateway-system", Name: "public"}

	tests := []struct {
		name  string
		route *gatewayv1.HTTPRoute
		want  string
	}{
		{
			name:  "nil route returns empty",
			route: nil,
			want:  "",
		},
		{
			name:  "no parent statuses returns empty",
			route: &gatewayv1.HTTPRoute{},
			want:  "",
		},
		{
			name: "accepted parent returns empty",
			route: &gatewayv1.HTTPRoute{
				Status: gatewayv1.HTTPRouteStatus{
					RouteStatus: gatewayv1.RouteStatus{
						Parents: []gatewayv1.RouteParentStatus{{
							ParentRef: gatewayv1.ParentReference{
								Namespace: ptr.To(gatewayv1.Namespace("gateway-system")),
								Name:      "public",
							},
							Conditions: []metav1.Condition{{
								Type:    string(gatewayv1.RouteConditionAccepted),
								Status:  metav1.ConditionTrue,
								Reason:  "Accepted",
								Message: "route accepted",
							}},
						}},
					},
				},
			},
			want: "",
		},
		{
			name: "rejected parent returns reason and message",
			route: &gatewayv1.HTTPRoute{
				Status: gatewayv1.HTTPRouteStatus{
					RouteStatus: gatewayv1.RouteStatus{
						Parents: []gatewayv1.RouteParentStatus{{
							ParentRef: gatewayv1.ParentReference{
								Namespace: ptr.To(gatewayv1.Namespace("gateway-system")),
								Name:      "public",
							},
							Conditions: []metav1.Condition{{
								Type:    string(gatewayv1.RouteConditionAccepted),
								Status:  metav1.ConditionFalse,
								Reason:  "NotAllowedByListeners",
								Message: "namespace not allowed",
							}},
						}},
					},
				},
			},
			want: "NotAllowedByListeners: namespace not allowed",
		},
		{
			name: "rejection on different gateway name is ignored",
			route: &gatewayv1.HTTPRoute{
				Status: gatewayv1.HTTPRouteStatus{
					RouteStatus: gatewayv1.RouteStatus{
						Parents: []gatewayv1.RouteParentStatus{{
							ParentRef: gatewayv1.ParentReference{
								Namespace: ptr.To(gatewayv1.Namespace("gateway-system")),
								Name:      "other",
							},
							Conditions: []metav1.Condition{{
								Type:    string(gatewayv1.RouteConditionAccepted),
								Status:  metav1.ConditionFalse,
								Reason:  "NotAllowedByListeners",
								Message: "other gateway",
							}},
						}},
					},
				},
			},
			want: "",
		},
		{
			name: "rejection on different gateway namespace is ignored",
			route: &gatewayv1.HTTPRoute{
				Status: gatewayv1.HTTPRouteStatus{
					RouteStatus: gatewayv1.RouteStatus{
						Parents: []gatewayv1.RouteParentStatus{{
							ParentRef: gatewayv1.ParentReference{
								Namespace: ptr.To(gatewayv1.Namespace("other-ns")),
								Name:      "public",
							},
							Conditions: []metav1.Condition{{
								Type:    string(gatewayv1.RouteConditionAccepted),
								Status:  metav1.ConditionFalse,
								Reason:  "NotAllowedByListeners",
								Message: "wrong namespace",
							}},
						}},
					},
				},
			},
			want: "",
		},
		{
			name: "nil parent namespace is ignored",
			route: &gatewayv1.HTTPRoute{
				Status: gatewayv1.HTTPRouteStatus{
					RouteStatus: gatewayv1.RouteStatus{
						Parents: []gatewayv1.RouteParentStatus{{
							ParentRef: gatewayv1.ParentReference{
								Name: "public",
							},
							Conditions: []metav1.Condition{{
								Type:    string(gatewayv1.RouteConditionAccepted),
								Status:  metav1.ConditionFalse,
								Reason:  "NotAllowedByListeners",
								Message: "no namespace",
							}},
						}},
					},
				},
			},
			want: "",
		},
		{
			name: "non-Accepted false condition is ignored",
			route: &gatewayv1.HTTPRoute{
				Status: gatewayv1.HTTPRouteStatus{
					RouteStatus: gatewayv1.RouteStatus{
						Parents: []gatewayv1.RouteParentStatus{{
							ParentRef: gatewayv1.ParentReference{
								Namespace: ptr.To(gatewayv1.Namespace("gateway-system")),
								Name:      "public",
							},
							Conditions: []metav1.Condition{{
								Type:    string(gatewayv1.RouteConditionResolvedRefs),
								Status:  metav1.ConditionFalse,
								Reason:  "BackendNotFound",
								Message: "service missing",
							}},
						}},
					},
				},
			},
			want: "",
		},
		{
			name: "matches rejected parent among multiple parents",
			route: &gatewayv1.HTTPRoute{
				Status: gatewayv1.HTTPRouteStatus{
					RouteStatus: gatewayv1.RouteStatus{
						Parents: []gatewayv1.RouteParentStatus{
							{
								ParentRef: gatewayv1.ParentReference{
									Namespace: ptr.To(gatewayv1.Namespace("gateway-system")),
									Name:      "internal",
								},
								Conditions: []metav1.Condition{{
									Type:   string(gatewayv1.RouteConditionAccepted),
									Status: metav1.ConditionTrue,
									Reason: "Accepted",
								}},
							},
							{
								ParentRef: gatewayv1.ParentReference{
									Namespace: ptr.To(gatewayv1.Namespace("gateway-system")),
									Name:      "public",
								},
								Conditions: []metav1.Condition{{
									Type:    string(gatewayv1.RouteConditionAccepted),
									Status:  metav1.ConditionFalse,
									Reason:  "NoMatchingListenerHostname",
									Message: "hostname not allowed",
								}},
							},
						},
					},
				},
			},
			want: "NoMatchingListenerHostname: hostname not allowed",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got := RouteRejection(tc.route, gw)
			if got != tc.want {
				t.Fatalf("RouteRejection(...) = %q, want %q", got, tc.want)
			}
		})
	}
}
