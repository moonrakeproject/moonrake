package webhook_test

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	utilruntime "k8s.io/apimachinery/pkg/util/runtime"
	clientgoscheme "k8s.io/client-go/kubernetes/scheme"
	"k8s.io/client-go/tools/events"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"

	"github.com/moonrakeproject/moonrake/runtimes/kubernetes/operator/internal/webhook"
	v1alpha1 "github.com/moonrakeproject/moonrake/state/crd/api/v1alpha1"
)

const (
	secret     = "s3cret"
	shopSecret = "shop-s3cret"
	published  = `{"action":"published","repository":{"full_name":"Acme/API"}}`
)

func TestReceiver(t *testing.T) {
	tests := []struct {
		name       string
		event      string
		body       string
		signWith   string // empty sends no signature
		wantStatus int
		// wantAnnotated lists namespace/name of instances that must carry the
		// delivery ID afterwards.
		wantAnnotated []string
		wantEvent     bool
	}{
		{
			name: "registry_package published deploys tracking instances", event: "registry_package",
			body: published, signWith: secret, wantStatus: http.StatusAccepted,
			wantAnnotated: []string{"acme-staging/api"},
		},
		{
			name: "wrong signature is rejected", event: "registry_package",
			body: published, signWith: "wrong", wantStatus: http.StatusUnauthorized, wantEvent: true,
		},
		{
			name: "missing signature is rejected", event: "registry_package",
			body: published, wantStatus: http.StatusUnauthorized, wantEvent: true,
		},
		{
			name: "unknown repository is rejected", event: "registry_package",
			body: `{"action":"published","repository":{"full_name":"other/repo"}}`, signWith: secret,
			wantStatus: http.StatusUnauthorized,
		},
		{
			name: "event the component does not listen to is ignored", event: "workflow_run",
			body:     `{"action":"completed","workflow_run":{"conclusion":"success"},"repository":{"full_name":"acme/api"}}`,
			signWith: secret, wantStatus: http.StatusAccepted,
		},
		{
			name: "other actions are ignored", event: "registry_package",
			body:     `{"action":"updated","repository":{"full_name":"acme/api"}}`,
			signWith: secret, wantStatus: http.StatusAccepted,
		},
		{
			name: "ping answers", event: "ping",
			body: `{"zen":"hi","repository":{"full_name":"acme/api"}}`, signWith: secret, wantStatus: http.StatusOK,
		},
		{
			name: "body without repository is rejected", event: "registry_package",
			body: `{"action":"published"}`, signWith: secret, wantStatus: http.StatusBadRequest,
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			c := fixtures(t)
			rec := events.NewFakeRecorder(10)
			r := &webhook.Receiver{Client: c, APIReader: c, Recorder: rec}

			w := deliver(r, tt.event, "delivery-1", tt.body, tt.signWith)
			if w.Code != tt.wantStatus {
				t.Fatalf("status = %d (%s), want %d", w.Code, strings.TrimSpace(w.Body.String()), tt.wantStatus)
			}
			for _, key := range []string{"acme-staging/api", "acme-production/api", "acme-staging/worker", "shop-staging/api"} {
				got := annotation(t, c, key)
				want := ""
				if slices.Contains(tt.wantAnnotated, key) {
					want = "delivery-1"
				}
				if got != want {
					t.Errorf("%s annotation = %q, want %q", key, got, want)
				}
			}
			if got := len(rec.Events) > 0; got != tt.wantEvent {
				t.Errorf("event recorded = %v, want %v", got, tt.wantEvent)
			}
		})
	}
}

func TestReceiverIgnoresRepeatedDelivery(t *testing.T) {
	c := fixtures(t)
	r := &webhook.Receiver{Client: c, APIReader: c, Recorder: events.NewFakeRecorder(10)}

	if w := deliver(r, "registry_package", "delivery-1", published, secret); !strings.Contains(w.Body.String(), "requested 1") {
		t.Fatalf("first delivery: %s", w.Body.String())
	}
	if w := deliver(r, "registry_package", "delivery-1", published, secret); !strings.Contains(w.Body.String(), "requested 0") {
		t.Fatalf("repeated delivery: %s", w.Body.String())
	}
	if w := deliver(r, "registry_package", "delivery-2", published, secret); !strings.Contains(w.Body.String(), "requested 1") {
		t.Fatalf("new delivery: %s", w.Body.String())
	}
}

// A repo can feed Components in several projects; only the project whose
// secret signed the delivery deploys.
func TestReceiverOnlyDeploysVerifiedProject(t *testing.T) {
	c := fixtures(t)
	r := &webhook.Receiver{Client: c, APIReader: c, Recorder: events.NewFakeRecorder(10)}

	w := deliver(r, "registry_package", "delivery-shop", published, shopSecret)
	if w.Code != http.StatusAccepted || !strings.Contains(w.Body.String(), "requested 1") {
		t.Fatalf("status %d: %s", w.Code, w.Body.String())
	}
	if got := annotation(t, c, "shop-staging/api"); got != "delivery-shop" {
		t.Errorf("shop instance annotation = %q", got)
	}
	if got := annotation(t, c, "acme-staging/api"); got != "" {
		t.Errorf("acme instance with the same name was deployed: %q", got)
	}
}

type errOnKeyReader struct {
	client.Reader
	failKey client.ObjectKey
	err     error
}

func (e errOnKeyReader) Get(ctx context.Context, key client.ObjectKey, obj client.Object, opts ...client.GetOption) error {
	if key == e.failKey {
		return e.err
	}
	return e.Reader.Get(ctx, key, obj, opts...)
}

func TestReceiverIsolatesForbiddenKubeSecret(t *testing.T) {
	c := fixtures(t)
	r := &webhook.Receiver{
		Client: c,
		APIReader: errOnKeyReader{
			Reader:  c,
			failKey: client.ObjectKey{Namespace: "acme", Name: "github-webhook"},
			err:     apierrors.NewForbidden(schema.GroupResource{Resource: "secrets"}, "github-webhook", nil),
		},
		Recorder: events.NewFakeRecorder(10),
	}

	w := deliver(r, "registry_package", "delivery-shop", published, shopSecret)
	if w.Code != http.StatusAccepted || !strings.Contains(w.Body.String(), "requested 1") {
		t.Fatalf("status %d: %s", w.Code, w.Body.String())
	}
	if got := annotation(t, c, "shop-staging/api"); got != "delivery-shop" {
		t.Errorf("shop instance annotation = %q", got)
	}
}

func deliver(r http.Handler, event, delivery, body, key string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodPost, webhook.Path, strings.NewReader(body))
	req.Header.Set("X-GitHub-Event", event)
	req.Header.Set("X-GitHub-Delivery", delivery)
	if key != "" {
		mac := hmac.New(sha256.New, []byte(key))
		mac.Write([]byte(body))
		req.Header.Set("X-Hub-Signature-256", "sha256="+hex.EncodeToString(mac.Sum(nil)))
	}
	w := httptest.NewRecorder()
	r.ServeHTTP(w, req)
	return w
}

// fixtures: in project acme, api tracks in staging and is pinned in
// production, and worker uses the same repo with a different secret. Project
// shop has its own api Component on the same repo with its own secret.
func fixtures(t *testing.T) client.Client {
	t.Helper()
	scheme := runtime.NewScheme()
	utilruntime.Must(clientgoscheme.AddToScheme(scheme))
	utilruntime.Must(v1alpha1.AddToScheme(scheme))

	component := func(project, name, secretName string) *v1alpha1.Component {
		return &v1alpha1.Component{
			ObjectMeta: metav1.ObjectMeta{Namespace: project, Name: name},
			Spec: v1alpha1.ComponentSpec{
				Source: v1alpha1.Source{
					Type:   v1alpha1.SourceGitHub,
					Config: v1alpha1.SourceConfig{Repo: "acme/api", Image: "ghcr.io/acme/api", Tag: "main"},
					Trigger: &v1alpha1.Trigger{
						Type: v1alpha1.TriggerGitHubWebhook,
						Config: v1alpha1.TriggerConfig{
							Events:    []v1alpha1.WebhookEvent{v1alpha1.EventRegistryPackage},
							SecretRef: v1alpha1.SecretKeyRef{Name: secretName, Key: "secret"},
						},
					},
				},
				Port: 8080,
			},
		}
	}
	instance := func(project, env, name string, release v1alpha1.Release) *v1alpha1.Instance {
		return &v1alpha1.Instance{
			ObjectMeta: metav1.ObjectMeta{
				Namespace: v1alpha1.EnvironmentNamespace(project, env),
				Name:      name,
				Labels: map[string]string{
					v1alpha1.LabelProject:     project,
					v1alpha1.LabelEnvironment: env,
					v1alpha1.LabelComponent:   name,
				},
			},
			Spec: v1alpha1.InstanceSpec{Component: name, Release: release},
		}
	}
	webhookSecret := func(project, name, value string) *corev1.Secret {
		return &corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{Namespace: project, Name: name},
			Data:       map[string][]byte{"secret": []byte(value)},
		}
	}

	track := v1alpha1.Release{Type: v1alpha1.ReleaseTrack}
	pin := v1alpha1.Release{Type: v1alpha1.ReleasePin, Config: &v1alpha1.ReleaseConfig{Digest: "sha256:" + strings.Repeat("a", 64)}}
	return fake.NewClientBuilder().WithScheme(scheme).WithObjects(
		component("acme", "api", "github-webhook"),
		component("acme", "worker", "worker-webhook"),
		component("shop", "api", "github-webhook"),
		webhookSecret("acme", "github-webhook", secret),
		webhookSecret("acme", "worker-webhook", "another"),
		webhookSecret("shop", "github-webhook", shopSecret),
		instance("acme", "staging", "api", track),
		instance("acme", "production", "api", pin),
		instance("acme", "staging", "worker", track),
		instance("shop", "staging", "api", track),
	).Build()
}

func annotation(t *testing.T, c client.Client, key string) string {
	t.Helper()
	ns, name, _ := strings.Cut(key, "/")
	var inst v1alpha1.Instance
	if err := c.Get(t.Context(), client.ObjectKey{Namespace: ns, Name: name}, &inst); err != nil {
		t.Fatal(err)
	}
	return inst.Annotations[v1alpha1.AnnotationResolveRequested]
}
