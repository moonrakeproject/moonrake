package webhook_test

import (
	"bufio"
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"net"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
	"github.com/moonrakeproject/moonrake/packages/core/webhook"
)

const (
	testSecret     = "s3cret"
	testShopSecret = "shop-s3cret"
	testPublished  = `{"action":"published","repository":{"full_name":"Acme/API"}}`
)

type memStore struct {
	mu         sync.Mutex
	components []spec.Component
	secrets    map[string]map[string][]byte // "<project>/<name>" -> key -> value
	secretErrs map[string]error             // "<project>/<name>" -> lookup error override
	instances  map[string]spec.Instance     // "<project>/<env>/<name>" -> Instance
	updateErr  error
}

func newFixturesStore() *memStore {
	comp := func(project, name, secretName string, events ...spec.WebhookEvent) spec.Component {
		return spec.Component{
			Name:    name,
			Project: project,
			Spec: spec.ComponentSpec{
				Source: &spec.Source{
					Type:   spec.SourceGitHub,
					Config: spec.SourceConfig{Repo: "acme/api", Image: "ghcr.io/acme/api", Tag: "main"},
					Trigger: &spec.Trigger{
						Type: spec.TriggerGitHubWebhook,
						Config: spec.TriggerConfig{
							Events:    events,
							SecretRef: spec.SecretKeyRef{Name: secretName, Key: "secret"},
						},
					},
				},
				Port: 8080,
			},
		}
	}
	inst := func(project, env, name string, rel *spec.Release) spec.Instance {
		return spec.Instance{
			Name:        name,
			Project:     project,
			Environment: env,
			Spec:        spec.InstanceSpec{Component: name, Release: rel},
		}
	}

	track := &spec.Release{Type: spec.ReleaseTrack}
	pin := &spec.Release{
		Type:   spec.ReleasePin,
		Config: &spec.ReleaseConfig{Digest: "sha256:" + strings.Repeat("a", 64)},
	}

	return &memStore{
		components: []spec.Component{
			comp("acme", "api", "github-webhook", spec.EventRegistryPackage),
			comp("acme", "worker", "worker-webhook", spec.EventRegistryPackage, spec.EventWorkflowRun),
			comp("shop", "api", "github-webhook", spec.EventRegistryPackage),
			// Plugin-backed component with nil Source should be ignored cleanly.
			{Name: "postgres", Project: "acme", Spec: spec.ComponentSpec{Plugin: "postgres", ComponentType: "database"}},
		},
		secrets: map[string]map[string][]byte{
			"acme/github-webhook": {"secret": []byte(testSecret)},
			"acme/worker-webhook": {"secret": []byte("another")},
			"shop/github-webhook": {"secret": []byte(testShopSecret)},
		},
		instances: map[string]spec.Instance{
			"acme/staging/api":    inst("acme", "staging", "api", track),
			"acme/production/api": inst("acme", "production", "api", pin),
			"acme/staging/worker": inst("acme", "staging", "worker", track),
			"shop/staging/api":    inst("shop", "staging", "api", track),
		},
	}
}

func (m *memStore) ListComponents(_ context.Context) ([]spec.Component, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return slices.Clone(m.components), nil
}

func (m *memStore) GetWebhookSecret(_ context.Context, project string, ref spec.SecretKeyRef) ([]byte, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	secretKey := project + "/" + ref.Name
	if err, ok := m.secretErrs[secretKey]; ok {
		return nil, err
	}
	sec, ok := m.secrets[secretKey]
	if !ok {
		return nil, driver.ErrNotFound
	}
	v, ok := sec[ref.Key]
	if !ok {
		return nil, driver.ErrNotFound
	}
	return slices.Clone(v), nil
}

func (m *memStore) ListComponentInstances(_ context.Context, project, component string) ([]spec.Instance, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []spec.Instance
	for _, inst := range m.instances {
		if inst.Project == project && inst.Spec.Component == component {
			copyInst := inst
			copyInst.Annotations = maps.Clone(inst.Annotations)
			out = append(out, copyInst)
		}
	}
	return out, nil
}

func (m *memStore) RequestResolve(_ context.Context, inst spec.Instance, delivery string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.updateErr != nil {
		return m.updateErr
	}
	key := inst.Project + "/" + inst.Environment + "/" + inst.Name
	cur, ok := m.instances[key]
	if !ok {
		return driver.ErrNotFound
	}
	if cur.Annotations == nil {
		cur.Annotations = map[string]string{}
	}
	cur.Annotations[webhook.AnnotationResolveRequested] = delivery
	m.instances[key] = cur
	return nil
}

func (m *memStore) annotation(key string) string {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.instances[key].Annotations[webhook.AnnotationResolveRequested]
}

func sign(body, key string) string {
	mac := hmac.New(sha256.New, []byte(key))
	mac.Write([]byte(body))
	return "sha256=" + hex.EncodeToString(mac.Sum(nil))
}

func deliver(h http.Handler, event, delivery, body, key string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodPost, webhook.Path, strings.NewReader(body))
	req.Header.Set("X-GitHub-Event", event)
	req.Header.Set("X-GitHub-Delivery", delivery)
	if key != "" {
		req.Header.Set("X-Hub-Signature-256", sign(body, key))
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	return w
}

func TestVerifySignature(t *testing.T) {
	t.Parallel()

	body := []byte(testPublished)
	validSig := sign(testPublished, testSecret)

	if !webhook.VerifySignature(body, validSig, []byte(testSecret)) {
		t.Fatal("expected valid signature to pass")
	}
	if webhook.VerifySignature(body, validSig, []byte("wrong")) {
		t.Fatal("expected wrong secret to fail")
	}
	if webhook.VerifySignature(body, "sha1=deadbeef", []byte(testSecret)) {
		t.Fatal("expected non-sha256 prefix to fail")
	}
	if webhook.VerifySignature(body, "sha256=not-hex", []byte(testSecret)) {
		t.Fatal("expected invalid hex to fail")
	}
	if webhook.VerifySignature(body, validSig, nil) {
		t.Fatal("expected empty secret to fail")
	}
}

func TestParsePayloadAndShouldDeploy(t *testing.T) {
	t.Parallel()

	if _, err := webhook.ParsePayload([]byte(`not json`)); err == nil {
		t.Fatal("expected invalid JSON to fail")
	}
	if _, err := webhook.ParsePayload([]byte(`{"action":"published"}`)); err == nil {
		t.Fatal("expected missing repository to fail")
	}

	p, err := webhook.ParsePayload([]byte(testPublished))
	if err != nil {
		t.Fatalf("ParsePayload: %v", err)
	}
	if p.Repository.FullName != "Acme/API" {
		t.Fatalf("repository = %q, want Acme/API", p.Repository.FullName)
	}
	if !webhook.ShouldDeploy("registry_package", p) {
		t.Fatal("expected registry_package published to deploy")
	}
	if webhook.ShouldDeploy("registry_package", webhook.Payload{Action: "updated"}) {
		t.Fatal("expected registry_package updated not to deploy")
	}

	wfOK, err := webhook.ParsePayload([]byte(`{"action":"completed","workflow_run":{"conclusion":"success"},"repository":{"full_name":"acme/api"}}`))
	if err != nil {
		t.Fatalf("ParsePayload workflow_run: %v", err)
	}
	if !webhook.ShouldDeploy("workflow_run", wfOK) {
		t.Fatal("expected workflow_run completed+success to deploy")
	}
	wfFail, _ := webhook.ParsePayload([]byte(`{"action":"completed","workflow_run":{"conclusion":"failure"},"repository":{"full_name":"acme/api"}}`))
	if webhook.ShouldDeploy("workflow_run", wfFail) {
		t.Fatal("expected failed workflow_run not to deploy")
	}
}

func TestReceiver(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name          string
		event         string
		body          string
		signWith      string
		wantStatus    int
		wantAnnotated []string
		wantInvalid   int
	}{
		{
			name:          "registry_package published deploys tracking instances",
			event:         "registry_package",
			body:          testPublished,
			signWith:      testSecret,
			wantStatus:    http.StatusAccepted,
			wantAnnotated: []string{"acme/staging/api"},
		},
		{
			name:          "workflow_run completed success deploys subscribed component",
			event:         "workflow_run",
			body:          `{"action":"completed","workflow_run":{"conclusion":"success"},"repository":{"full_name":"acme/api"}}`,
			signWith:      "another",
			wantStatus:    http.StatusAccepted,
			wantAnnotated: []string{"acme/staging/worker"},
		},
		{
			name:        "wrong signature is rejected",
			event:       "registry_package",
			body:        testPublished,
			signWith:    "wrong",
			wantStatus:  http.StatusUnauthorized,
			wantInvalid: 3,
		},
		{
			name:        "missing signature is rejected",
			event:       "registry_package",
			body:        testPublished,
			wantStatus:  http.StatusUnauthorized,
			wantInvalid: 3,
		},
		{
			name:       "unknown repository is rejected",
			event:      "registry_package",
			body:       `{"action":"published","repository":{"full_name":"other/repo"}}`,
			signWith:   testSecret,
			wantStatus: http.StatusUnauthorized,
		},
		{
			name:       "event the component does not listen to is ignored",
			event:      "workflow_run",
			body:       `{"action":"completed","workflow_run":{"conclusion":"success"},"repository":{"full_name":"acme/api"}}`,
			signWith:   testSecret,
			wantStatus: http.StatusAccepted,
		},
		{
			name:       "other actions are ignored",
			event:      "registry_package",
			body:       `{"action":"updated","repository":{"full_name":"acme/api"}}`,
			signWith:   testSecret,
			wantStatus: http.StatusAccepted,
		},
		{
			name:       "ping answers pong",
			event:      "ping",
			body:       `{"zen":"hi","repository":{"full_name":"acme/api"}}`,
			signWith:   testSecret,
			wantStatus: http.StatusOK,
		},
		{
			name:       "body without repository is rejected",
			event:      "registry_package",
			body:       `{"action":"published"}`,
			signWith:   testSecret,
			wantStatus: http.StatusBadRequest,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			store := newFixturesStore()
			invalidCalls := 0
			r := &webhook.Receiver{
				Store: store,
				OnInvalidSignature: func(context.Context, spec.Component, string) {
					invalidCalls++
				},
			}

			w := deliver(r, tt.event, "delivery-1", tt.body, tt.signWith)
			if w.Code != tt.wantStatus {
				t.Fatalf("status = %d (%s), want %d", w.Code, strings.TrimSpace(w.Body.String()), tt.wantStatus)
			}
			for _, key := range []string{"acme/staging/api", "acme/production/api", "acme/staging/worker", "shop/staging/api"} {
				got := store.annotation(key)
				want := ""
				if slices.Contains(tt.wantAnnotated, key) {
					want = "delivery-1"
				}
				if got != want {
					t.Errorf("%s annotation = %q, want %q", key, got, want)
				}
			}
			if invalidCalls != tt.wantInvalid {
				t.Errorf("OnInvalidSignature calls = %d, want %d", invalidCalls, tt.wantInvalid)
			}
		})
	}
}

func TestReceiverMethodNotAllowed(t *testing.T) {
	t.Parallel()
	r := webhook.NewReceiver(newFixturesStore())
	req := httptest.NewRequest(http.MethodGet, webhook.Path, nil)
	w := httptest.NewRecorder()
	r.ServeHTTP(w, req)
	if w.Code != http.StatusMethodNotAllowed {
		t.Fatalf("status = %d, want %d", w.Code, http.StatusMethodNotAllowed)
	}
}

func TestReceiverDeduplicatesDelivery(t *testing.T) {
	t.Parallel()
	store := newFixturesStore()
	r := webhook.NewReceiver(store)

	if w := deliver(r, "registry_package", "delivery-1", testPublished, testSecret); !strings.Contains(w.Body.String(), "requested 1") {
		t.Fatalf("first delivery: %s", w.Body.String())
	}
	if w := deliver(r, "registry_package", "delivery-1", testPublished, testSecret); !strings.Contains(w.Body.String(), "requested 0") {
		t.Fatalf("repeated delivery: %s", w.Body.String())
	}
	if w := deliver(r, "registry_package", "delivery-2", testPublished, testSecret); !strings.Contains(w.Body.String(), "requested 1") {
		t.Fatalf("new delivery: %s", w.Body.String())
	}
}

func TestReceiverOnlyDeploysVerifiedProject(t *testing.T) {
	t.Parallel()
	store := newFixturesStore()
	r := webhook.NewReceiver(store)

	w := deliver(r, "registry_package", "delivery-shop", testPublished, testShopSecret)
	if w.Code != http.StatusAccepted || !strings.Contains(w.Body.String(), "requested 1") {
		t.Fatalf("status %d: %s", w.Code, w.Body.String())
	}
	if got := store.annotation("shop/staging/api"); got != "delivery-shop" {
		t.Errorf("shop instance annotation = %q", got)
	}
	if got := store.annotation("acme/staging/api"); got != "" {
		t.Errorf("acme instance with same name was deployed: %q", got)
	}
}

func TestReceiverPropagatesUpdateError(t *testing.T) {
	t.Parallel()
	store := newFixturesStore()
	store.updateErr = errors.New("boom")
	r := webhook.NewReceiver(store)

	w := deliver(r, "registry_package", "delivery-err", testPublished, testSecret)
	if w.Code != http.StatusInternalServerError {
		t.Fatalf("status = %d, want %d", w.Code, http.StatusInternalServerError)
	}
}

func TestReceiverIsolatesSecretLookupErrors(t *testing.T) {
	t.Parallel()

	t.Run("forbidden secret in one project does not block another project", func(t *testing.T) {
		t.Parallel()
		store := newFixturesStore()
		store.secretErrs = map[string]error{
			"acme/github-webhook": fmt.Errorf("%w: cannot access operator-managed secret", driver.ErrForbidden),
		}
		var logBuf bytes.Buffer
		r := &webhook.Receiver{
			Store:  store,
			Logger: slog.New(slog.NewTextHandler(&logBuf, nil)),
		}

		w := deliver(r, "registry_package", "delivery-shop", testPublished, testShopSecret)
		if w.Code != http.StatusAccepted || !strings.Contains(w.Body.String(), "requested 1") {
			t.Fatalf("status = %d (%s), want 202 requested 1", w.Code, strings.TrimSpace(w.Body.String()))
		}
		if got := store.annotation("shop/staging/api"); got != "delivery-shop" {
			t.Errorf("shop/staging/api annotation = %q, want delivery-shop", got)
		}
		if got := store.annotation("acme/staging/api"); got != "" {
			t.Errorf("acme/staging/api annotation = %q, want empty", got)
		}
		if strings.Contains(logBuf.String(), "partial webhook secret lookup errors") {
			t.Errorf("unexpected warning log for ErrForbidden: %s", logBuf.String())
		}
	})

	t.Run("invalid secret ref in one project does not block another project", func(t *testing.T) {
		t.Parallel()
		store := newFixturesStore()
		store.secretErrs = map[string]error{
			"acme/github-webhook": fmt.Errorf("%w: invalid secret name", driver.ErrInvalid),
		}
		r := webhook.NewReceiver(store)

		w := deliver(r, "registry_package", "delivery-shop", testPublished, testShopSecret)
		if w.Code != http.StatusAccepted || !strings.Contains(w.Body.String(), "requested 1") {
			t.Fatalf("status = %d (%s), want 202 requested 1", w.Code, strings.TrimSpace(w.Body.String()))
		}
		if got := store.annotation("shop/staging/api"); got != "delivery-shop" {
			t.Errorf("shop/staging/api annotation = %q, want delivery-shop", got)
		}
	})

	t.Run("transient lookup error in one project does not block another project", func(t *testing.T) {
		t.Parallel()
		store := newFixturesStore()
		store.secretErrs = map[string]error{
			"acme/github-webhook": errors.New("apiserver timeout"),
		}
		var logBuf bytes.Buffer
		r := &webhook.Receiver{
			Store:  store,
			Logger: slog.New(slog.NewTextHandler(&logBuf, nil)),
		}

		w := deliver(r, "registry_package", "delivery-shop", testPublished, testShopSecret)
		if w.Code != http.StatusAccepted || !strings.Contains(w.Body.String(), "requested 1") {
			t.Fatalf("status = %d (%s), want 202 requested 1", w.Code, strings.TrimSpace(w.Body.String()))
		}
		if got := store.annotation("shop/staging/api"); got != "delivery-shop" {
			t.Errorf("shop/staging/api annotation = %q, want delivery-shop", got)
		}
		if !strings.Contains(logBuf.String(), "partial webhook secret lookup errors") || !strings.Contains(logBuf.String(), "acme/api") {
			t.Errorf("expected warning log for partial transient error, got: %s", logBuf.String())
		}
	})

	t.Run("transient lookup error with no verified component returns 500", func(t *testing.T) {
		t.Parallel()
		store := newFixturesStore()
		store.secretErrs = map[string]error{
			"acme/github-webhook": errors.New("apiserver timeout"),
		}
		invalidCalls := 0
		r := &webhook.Receiver{
			Store: store,
			OnInvalidSignature: func(context.Context, spec.Component, string) {
				invalidCalls++
			},
		}

		w := deliver(r, "registry_package", "delivery-err", testPublished, testSecret)
		if w.Code != http.StatusInternalServerError {
			t.Fatalf("status = %d (%s), want %d", w.Code, strings.TrimSpace(w.Body.String()), http.StatusInternalServerError)
		}
		if invalidCalls != 0 {
			t.Errorf("OnInvalidSignature calls = %d, want 0", invalidCalls)
		}
	})

	t.Run("all components skipped with not found forbidden or invalid returns 401", func(t *testing.T) {
		t.Parallel()
		store := newFixturesStore()
		store.secretErrs = map[string]error{
			"acme/github-webhook": fmt.Errorf("%w: operator-managed", driver.ErrForbidden),
			"acme/worker-webhook": driver.ErrNotFound,
			"shop/github-webhook": fmt.Errorf("%w: empty secret name", driver.ErrInvalid),
		}
		invalidCalls := 0
		r := &webhook.Receiver{
			Store: store,
			OnInvalidSignature: func(context.Context, spec.Component, string) {
				invalidCalls++
			},
		}

		w := deliver(r, "registry_package", "delivery-unauth", testPublished, testSecret)
		if w.Code != http.StatusUnauthorized {
			t.Fatalf("status = %d (%s), want %d", w.Code, strings.TrimSpace(w.Body.String()), http.StatusUnauthorized)
		}
		if invalidCalls != 3 {
			t.Errorf("OnInvalidSignature calls = %d, want 3", invalidCalls)
		}
	})
}

func TestStateStoreGetWebhookSecretRejectsEmptyRef(t *testing.T) {
	t.Parallel()

	s := webhook.NewStateStore(nil)
	for _, ref := range []spec.SecretKeyRef{
		{Name: "", Key: "secret"},
		{Name: "   ", Key: "secret"},
		{Name: "github-webhook", Key: ""},
		{Name: "github-webhook", Key: "   "},
	} {
		_, err := s.GetWebhookSecret(t.Context(), "acme", ref)
		if !errors.Is(err, driver.ErrInvalid) {
			t.Errorf("GetWebhookSecret(%+v) err = %v, want driver.ErrInvalid", ref, err)
		}
	}
}

type errReader struct {
	err error
}

func (e errReader) Read([]byte) (int, error) {
	return 0, e.err
}

func TestReceiverBodyTooLarge(t *testing.T) {
	t.Parallel()
	r := webhook.NewReceiver(newFixturesStore())
	req := httptest.NewRequest(http.MethodPost, webhook.Path, errReader{err: &http.MaxBytesError{Limit: 10}})
	w := httptest.NewRecorder()
	r.ServeHTTP(w, req)
	if w.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("status = %d (%s), want %d", w.Code, strings.TrimSpace(w.Body.String()), http.StatusRequestEntityTooLarge)
	}
}

func TestReceiverSlowBodyTimesOut(t *testing.T) {
	t.Parallel()

	r := &webhook.Receiver{
		Store:   newFixturesStore(),
		Timeout: 80 * time.Millisecond,
	}
	ts := httptest.NewServer(r)
	t.Cleanup(ts.Close)

	tests := []struct {
		name    string
		trickle bool
	}{
		{name: "stalled body after headers", trickle: false},
		{name: "trickling body bytes", trickle: true},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()

			conn, err := net.DialTimeout("tcp", ts.Listener.Addr().String(), time.Second)
			if err != nil {
				t.Fatalf("dial: %v", err)
			}
			defer func() { _ = conn.Close() }()

			if err := conn.SetDeadline(time.Now().Add(2 * time.Second)); err != nil {
				t.Fatalf("set deadline: %v", err)
			}

			rawReq := fmt.Sprintf("POST %s HTTP/1.1\r\nHost: %s\r\nContent-Length: 1024\r\n\r\n{\"action\":", webhook.Path, ts.Listener.Addr().String())
			if _, err := conn.Write([]byte(rawReq)); err != nil {
				t.Fatalf("write headers: %v", err)
			}

			stopTrickle := make(chan struct{})
			trickleDone := make(chan struct{})
			if tt.trickle {
				go func() {
					defer close(trickleDone)
					ticker := time.NewTicker(15 * time.Millisecond)
					defer ticker.Stop()
					for {
						select {
						case <-stopTrickle:
							return
						case <-ticker.C:
							if _, err := conn.Write([]byte(" ")); err != nil {
								return
							}
						}
					}
				}()
			} else {
				close(trickleDone)
			}

			start := time.Now()
			resp, err := http.ReadResponse(bufio.NewReader(conn), nil)
			elapsed := time.Since(start)
			close(stopTrickle)
			<-trickleDone

			if err != nil {
				t.Fatalf("ReadResponse: %v (elapsed %v)", err, elapsed)
			}
			defer func() { _ = resp.Body.Close() }()

			if resp.StatusCode != http.StatusRequestTimeout {
				t.Fatalf("status = %d, want %d", resp.StatusCode, http.StatusRequestTimeout)
			}
			if elapsed > time.Second {
				t.Fatalf("slow body took %v to time out, expected prompt abort", elapsed)
			}
		})
	}
}
