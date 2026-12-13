package auth

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"errors"
	"net/http"
	"net/http/httptest"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coreos/go-oidc/v3/oidc"
	"github.com/coreos/go-oidc/v3/oidc/oidctest"
	"golang.org/x/oauth2"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) {
	return f(r)
}

func testOIDCClaims() ClaimMapping {
	return ClaimMapping{
		UsernameClaim:  "sub",
		UsernamePrefix: "oidc:",
		GroupsPrefix:   "oidc:",
	}
}

func TestOIDCContextHTTPClient(t *testing.T) {
	codec := newCodec(t, false)

	t.Run("nil HTTPClient falls back to default 15s timeout client", func(t *testing.T) {
		o, err := NewOIDC(OIDCConfig{
			IssuerURL:   "https://idp.example.com",
			ClientID:    "moonrake",
			RedirectURL: "https://moonrake.example.com/callback",
			Claims:      testOIDCClaims(),
		}, codec)
		if err != nil {
			t.Fatal(err)
		}

		ctx := o.context(context.Background())
		client, ok := ctx.Value(oauth2.HTTPClient).(*http.Client)
		if !ok || client == nil {
			t.Fatalf("expected *http.Client in oauth2.HTTPClient context value, got %T", ctx.Value(oauth2.HTTPClient))
		}
		if client != defaultOIDCHTTPClient {
			t.Fatalf("got client %p, want defaultOIDCHTTPClient %p", client, defaultOIDCHTTPClient)
		}
		if client.Timeout != 15*time.Second {
			t.Fatalf("default OIDC HTTP client timeout = %v, want 15s", client.Timeout)
		}
	})

	t.Run("custom HTTPClient is preserved", func(t *testing.T) {
		custom := &http.Client{Timeout: 3 * time.Second}
		o, err := NewOIDC(OIDCConfig{
			IssuerURL:   "https://idp.example.com",
			ClientID:    "moonrake",
			RedirectURL: "https://moonrake.example.com/callback",
			Claims:      testOIDCClaims(),
			HTTPClient:  custom,
		}, codec)
		if err != nil {
			t.Fatal(err)
		}

		ctx := o.context(context.Background())
		client, ok := ctx.Value(oauth2.HTTPClient).(*http.Client)
		if !ok || client != custom {
			t.Fatalf("got client %p, want custom client %p", client, custom)
		}
	})
}

func TestOIDCEnsureDiscoverySetsTimeoutDeadline(t *testing.T) {
	codec := newCodec(t, false)
	var gotDeadline time.Time
	var hasDeadline bool

	custom := &http.Client{
		Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			gotDeadline, hasDeadline = r.Context().Deadline()
			return nil, errors.New("stop after inspecting deadline")
		}),
	}

	o, err := NewOIDC(OIDCConfig{
		IssuerURL:   "https://idp.example.com",
		ClientID:    "moonrake",
		RedirectURL: "https://moonrake.example.com/callback",
		Claims:      testOIDCClaims(),
		HTTPClient:  custom,
	}, codec)
	if err != nil {
		t.Fatal(err)
	}

	before := time.Now()
	_, _, err = o.ensure(context.Background())
	if err == nil {
		t.Fatal("expected discovery error from stub transport")
	}
	if !hasDeadline {
		t.Fatal("expected discovery request context to carry a deadline")
	}
	remaining := gotDeadline.Sub(before)
	if remaining <= 0 || remaining > oidcHTTPTimeout+time.Second {
		t.Fatalf("discovery deadline offset = %v, want within (0, %v]", remaining, oidcHTTPTimeout)
	}
}

func TestOIDCEnsureDoesNotHoldMutexAcrossDiscoveryIO(t *testing.T) {
	priv, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	discovery := &oidctest.Server{
		PublicKeys: []oidctest.PublicKey{{PublicKey: priv.Public(), KeyID: "k1", Algorithm: "RS256"}},
	}

	var requests atomic.Int32
	firstStarted := make(chan struct{})
	releaseFirst := make(chan struct{})

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := requests.Add(1)
		if n == 1 {
			close(firstStarted)
			select {
			case <-releaseFirst:
			case <-r.Context().Done():
				return
			}
		}
		discovery.ServeHTTP(w, r)
	}))
	defer srv.Close()
	discovery.SetIssuer(srv.URL)

	o, err := NewOIDC(OIDCConfig{
		IssuerURL:   srv.URL,
		ClientID:    "moonrake",
		RedirectURL: "https://moonrake.example.com/callback",
		Claims:      testOIDCClaims(),
		HTTPClient:  srv.Client(),
	}, newCodec(t, false))
	if err != nil {
		t.Fatal(err)
	}

	type result struct {
		verifier *oidc.IDTokenVerifier
		oauth    oauth2.Config
		err      error
	}

	firstDone := make(chan result, 1)
	go func() {
		v, conf, err := o.ensure(context.Background())
		firstDone <- result{verifier: v, oauth: conf, err: err}
	}()

	// Wait until the first caller is blocked inside discovery network I/O.
	select {
	case <-firstStarted:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for first discovery request to start")
	}

	// A concurrent second caller must not block on o.mu while the first is in I/O.
	secondCtx, cancelSecond := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancelSecond()
	v2, conf2, err := o.ensure(secondCtx)
	if err != nil {
		close(releaseFirst)
		t.Fatalf("second ensure() failed while first was blocked: %v", err)
	}

	// A third caller should hit the cached verifier without making another HTTP call.
	v3, conf3, err := o.ensure(context.Background())
	if err != nil {
		close(releaseFirst)
		t.Fatalf("third ensure() failed: %v", err)
	}
	if v3 != v2 || conf3.Endpoint != conf2.Endpoint {
		close(releaseFirst)
		t.Fatalf("cached ensure() mismatch: v3=%p v2=%p", v3, v2)
	}
	if got := requests.Load(); got != 2 {
		close(releaseFirst)
		t.Fatalf("expected 2 discovery requests (first in-flight + second), got %d", got)
	}

	// Release the first caller; it must return the already-stored verifier/config.
	close(releaseFirst)
	select {
	case res1 := <-firstDone:
		if res1.err != nil {
			t.Fatalf("first ensure() failed after release: %v", res1.err)
		}
		if res1.verifier != v2 {
			t.Fatalf("first ensure() returned a different verifier (%p != %p); expected single stored instance", res1.verifier, v2)
		}
		if res1.oauth.Endpoint != conf2.Endpoint || !slices.Equal(res1.oauth.Scopes, conf2.Scopes) {
			t.Fatalf("first ensure() oauth mismatch: got %+v, want %+v", res1.oauth, conf2)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for first ensure() to finish after release")
	}
}

func TestOIDCEnsureHangingDiscoveryDoesNotBlockOtherCallers(t *testing.T) {
	firstStarted := make(chan struct{})
	var firstOnce sync.Once
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		firstOnce.Do(func() { close(firstStarted) })
		<-r.Context().Done()
	}))
	defer srv.Close()

	o, err := NewOIDC(OIDCConfig{
		IssuerURL:   srv.URL,
		ClientID:    "moonrake",
		RedirectURL: "https://moonrake.example.com/callback",
		Claims:      testOIDCClaims(),
		HTTPClient:  srv.Client(),
	}, newCodec(t, false))
	if err != nil {
		t.Fatal(err)
	}

	ctx1, cancel1 := context.WithCancel(context.Background())
	firstDone := make(chan error, 1)
	go func() {
		_, _, err := o.ensure(ctx1)
		firstDone <- err
	}()
	defer func() {
		cancel1()
		<-firstDone
	}()

	select {
	case <-firstStarted:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for first hanging discovery request")
	}

	// Second caller with a short timeout must fail promptly instead of blocking on o.mu.
	ctx2, cancel2 := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel2()
	start := time.Now()
	_, _, err = o.ensure(ctx2)
	elapsed := time.Since(start)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("second ensure() error = %v, want context.DeadlineExceeded", err)
	}
	if elapsed > 2*time.Second {
		t.Fatalf("second ensure() blocked for %v while first was hanging", elapsed)
	}
}

func TestOIDCEnsureConcurrentInitializationConsistency(t *testing.T) {
	idp := newFakeIDP(t)
	defer idp.Close()

	o, err := NewOIDC(OIDCConfig{
		IssuerURL:   idp.URL,
		ClientID:    "moonrake",
		RedirectURL: "https://moonrake.example.com/callback",
		Claims:      testOIDCClaims(),
		HTTPClient:  idp.Client(),
	}, newCodec(t, false))
	if err != nil {
		t.Fatal(err)
	}

	const goroutines = 16
	start := make(chan struct{})
	verifiers := make([]*oidc.IDTokenVerifier, goroutines)
	oauths := make([]oauth2.Config, goroutines)
	errs := make([]error, goroutines)

	var wg sync.WaitGroup
	wg.Add(goroutines)
	for i := range goroutines {
		go func(idx int) {
			defer wg.Done()
			<-start
			verifiers[idx], oauths[idx], errs[idx] = o.ensure(context.Background())
		}(i)
	}
	close(start)
	wg.Wait()

	for i := range goroutines {
		if errs[i] != nil {
			t.Fatalf("goroutine %d failed: %v", i, errs[i])
		}
		if verifiers[i] == nil {
			t.Fatalf("goroutine %d returned nil verifier", i)
		}
		if verifiers[i] != verifiers[0] {
			t.Fatalf("goroutine %d verifier = %p, want %p", i, verifiers[i], verifiers[0])
		}
		if oauths[i].Endpoint != oauths[0].Endpoint || !slices.Equal(oauths[i].Scopes, oauths[0].Scopes) {
			t.Fatalf("goroutine %d oauth = %+v, want %+v", i, oauths[i], oauths[0])
		}
	}
}
