package auth

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/rsa"
	"encoding/json"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/url"
	"os"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/coreos/go-oidc/v3/oidc/oidctest"

	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
)

const strong = "correct-horse-battery"

func TestMain(m *testing.M) {
	if defaultPBKDF2Iterations < 210_000 || pbkdf2Iterations != defaultPBKDF2Iterations {
		panic("auth: unexpected default PBKDF2 iteration count")
	}
	pbkdf2Iterations = 1_000
	os.Exit(m.Run())
}

func key(b byte) []byte { return bytes.Repeat([]byte{b}, 32) }

func newCodec(t *testing.T, secure bool) *Codec {
	t.Helper()
	c, err := NewCodec(key(1), nil, time.Hour, secure)
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func TestCredentials(t *testing.T) {
	for _, tc := range []struct{ user, password string }{
		{"", strong}, {"admin", ""}, {"admin", "admin"}, {"admin", "fifteen-chars!!"},
	} {
		if _, err := NewCredentials(tc.user, tc.password); err == nil {
			t.Errorf("NewCredentials(%q, %q) accepted", tc.user, tc.password)
		}
	}
	c, err := NewCredentials("admin", strong)
	if err != nil {
		t.Fatal(err)
	}
	if !c.Verify("admin", strong) || c.Verify("admin", "admin") || c.Verify("root", strong) {
		t.Error("Verify gave the wrong answer")
	}
	if (Credentials{}).Verify("", "") {
		t.Error("zero Credentials matched")
	}
	same, err := NewCredentials("admin", strong)
	if err != nil {
		t.Fatal(err)
	}
	if c.Tag() != same.Tag() {
		t.Error("password tag changed for identical password")
	}
	other, _ := NewCredentials("admin", strong+"x")
	if c.Tag() == other.Tag() {
		t.Error("password tag does not change with the password")
	}

	t.Run("production cost", func(t *testing.T) {
		prev := pbkdf2Iterations
		pbkdf2Iterations = defaultPBKDF2Iterations
		defer func() { pbkdf2Iterations = prev }()

		prod, err := NewCredentials("admin", strong)
		if err != nil {
			t.Fatal(err)
		}
		if !prod.Verify("admin", strong) {
			t.Error("production-cost Verify rejected valid credentials")
		}
	})
}

func TestSessionRoundTripAndCookieFlags(t *testing.T) {
	for _, secure := range []bool{false, true} {
		c := newCodec(t, secure)
		s := c.NewSession(spec.Identity{User: "oidc:alice", Groups: []string{"oidc:dev"}, Method: "oidc"}, "")
		rec := httptest.NewRecorder()
		if err := c.WriteSession(rec, s); err != nil {
			t.Fatal(err)
		}
		cookie := rec.Result().Cookies()[0]
		if !cookie.HttpOnly || cookie.SameSite != http.SameSiteLaxMode || cookie.Secure != secure || cookie.Path != "/" {
			t.Errorf("secure=%v: cookie flags %+v", secure, cookie)
		}
		if secure != strings.HasPrefix(cookie.Name, "__Host-") {
			t.Errorf("secure=%v: cookie name %s", secure, cookie.Name)
		}

		req := httptest.NewRequest(http.MethodGet, "/", nil)
		req.AddCookie(cookie)
		got, err := c.ReadSession(req)
		if err != nil || got.User != "oidc:alice" || !slices.Equal(got.Groups, []string{"oidc:dev"}) {
			t.Errorf("round trip = %+v, %v", got, err)
		}
	}
}

func TestSessionRejectsTamperingExpiryAndOtherKeys(t *testing.T) {
	c := newCodec(t, false)
	s := c.NewSession(spec.Identity{User: "moonrake:admin", Method: "admin"}, "tag")
	value, err := c.seal(c.SessionCookie(), s)
	if err != nil {
		t.Fatal(err)
	}
	read := func(c *Codec, v string) error {
		req := httptest.NewRequest(http.MethodGet, "/", nil)
		req.AddCookie(&http.Cookie{Name: c.SessionCookie(), Value: v})
		_, err := c.ReadSession(req)
		return err
	}

	tampered := []byte(value)
	tampered[len(tampered)/2] ^= 1
	if read(c, string(tampered)) == nil {
		t.Error("tampered cookie accepted")
	}

	other, _ := NewCodec(key(2), nil, time.Hour, false)
	if read(other, value) == nil {
		t.Error("cookie sealed with another key accepted")
	}

	rotated, _ := NewCodec(key(2), key(1), time.Hour, false)
	if err := read(rotated, value); err != nil {
		t.Errorf("cookie sealed with the previous key rejected: %v", err)
	}

	c.now = func() time.Time { return time.Now().Add(2 * time.Hour) }
	if err := read(c, value); err != ErrSessionExpired {
		t.Errorf("expired session error = %v", err)
	}
}

func TestSessionTooLarge(t *testing.T) {
	c := newCodec(t, false)
	groups := make([]string, 400)
	for i := range groups {
		groups[i] = "oidc:a-rather-long-group-name"
	}
	s := c.NewSession(spec.Identity{User: "oidc:a", Groups: groups, Method: "oidc"}, "")
	if err := c.WriteSession(httptest.NewRecorder(), s); err != ErrSessionTooLarge {
		t.Fatalf("error = %v, want ErrSessionTooLarge", err)
	}
}

func TestClaimMapping(t *testing.T) {
	m := ClaimMapping{
		UsernameClaim: "email", GroupsClaim: "realm.roles",
		GroupsFilter:   regexp.MustCompile(`^team-`),
		UsernamePrefix: "oidc:", GroupsPrefix: "oidc:",
	}
	id, err := m.Identity(map[string]any{
		"email": "alice@example.com", "email_verified": true, "name": "Alice",
		"realm": map[string]any{"roles": []any{"team-a", "offline_access", "team-b"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"oidc:team-a", "oidc:team-b", spec.GroupAuthenticated}
	if id.User != "oidc:alice@example.com" || !slices.Equal(id.Groups, want) || id.Name != "Alice" || id.Method != "oidc" {
		t.Fatalf("identity = %+v", id)
	}

	if _, err := m.Identity(map[string]any{"email": "a@example.com", "email_verified": false}); err == nil {
		t.Error("unverified email accepted")
	}
	if _, err := m.Identity(map[string]any{"sub": "x"}); err == nil {
		t.Error("missing username claim accepted")
	}
	single, _ := ClaimMapping{UsernameClaim: "sub", GroupsClaim: "groups", UsernamePrefix: "o:", GroupsPrefix: "o:"}.
		Identity(map[string]any{"sub": "x", "groups": "admins"})
	if !slices.Equal(single.Groups, []string{"o:admins", spec.GroupAuthenticated}) {
		t.Errorf("string groups claim = %v", single.Groups)
	}
	for _, bad := range []ClaimMapping{
		{UsernameClaim: "sub", UsernamePrefix: "", GroupsPrefix: "o:"},
		{UsernameClaim: "sub", UsernamePrefix: "o:", GroupsPrefix: "system:"},
	} {
		if bad.Validate() == nil {
			t.Errorf("Validate accepted %+v", bad)
		}
	}
}

func TestSafeRedirect(t *testing.T) {
	for in, want := range map[string]string{
		"/projects/a":           "/projects/a",
		"/":                     "/",
		"":                      "/",
		"https://evil.example":  "/",
		"//evil.example":        "/",
		`/\evil.example`:        "/",
		"javascript:alert(1)":   "/",
		"/projects?env=staging": "/projects?env=staging",
	} {
		if got := SafeRedirect(in); got != want {
			t.Errorf("SafeRedirect(%q) = %q, want %q", in, got, want)
		}
	}
}

type memSecretStore struct {
	driver.SystemSecretStore
	system map[string]map[string][]byte
}

func (m *memSecretStore) LoadOrCreateSystemSecret(_ context.Context, name string, generate func() (map[string][]byte, error)) (map[string][]byte, error) {
	if m.system == nil {
		m.system = map[string]map[string][]byte{}
	}
	if data, ok := m.system[name]; ok {
		return data, nil
	}
	data, err := generate()
	if err != nil {
		return nil, err
	}
	m.system[name] = data
	return data, nil
}

func TestLoadOrCreateSecrets(t *testing.T) {
	ctx := context.Background()
	store := &memSecretStore{}

	first, err := LoadOrCreatePassword(ctx, store, "moonrake-ui-auth")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := NewCredentials("admin", first); err != nil {
		t.Fatalf("generated password rejected: %v", err)
	}
	second, _ := LoadOrCreatePassword(ctx, store, "moonrake-ui-auth")
	if first != second {
		t.Error("password changed between calls")
	}

	cur, prev, err := LoadOrCreateSessionKeys(ctx, store, "moonrake-ui-session")
	if err != nil || len(cur) != 32 || prev != nil {
		t.Fatalf("session keys = %d bytes, %v, %v", len(cur), prev, err)
	}

	bad := &memSecretStore{
		system: map[string]map[string][]byte{
			"moonrake-ui-session": {CurrentKey: []byte("short")},
			"moonrake-ui-auth":    {},
		},
	}
	if _, _, err := LoadOrCreateSessionKeys(ctx, bad, "moonrake-ui-session"); err == nil {
		t.Error("short session key accepted")
	}
	if _, err := LoadOrCreatePassword(ctx, bad, "moonrake-ui-auth"); err == nil {
		t.Error("secret without a password accepted")
	}
}

func newService(t *testing.T) *Service {
	t.Helper()
	creds, err := NewCredentials("admin", strong)
	if err != nil {
		t.Fatal(err)
	}
	return &Service{Codec: newCodec(t, false), Admin: &creds, AdminUser: "admin"}
}

func TestLoginAndRequire(t *testing.T) {
	s := newService(t)
	mux := http.NewServeMux()
	s.Register(mux)
	mux.Handle("GET /api/private", s.Require(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id, _ := spec.IdentityFromContext(r.Context())
		if _, ok := r.Context().Deadline(); !ok {
			t.Error("request context has no session deadline")
		}
		_, _ = w.Write([]byte(id.User + " " + strings.Join(id.Groups, ",")))
	})))
	srv := httptest.NewServer(mux)
	defer srv.Close()
	jar, _ := cookiejar.New(nil)
	client := &http.Client{Jar: jar}

	get := func() *http.Response {
		res, err := client.Get(srv.URL + "/api/private")
		if err != nil {
			t.Fatal(err)
		}
		return res
	}
	login := func(password string) int {
		body, _ := json.Marshal(loginRequest{Username: "admin", Password: password})
		res, err := client.Post(srv.URL+"/api/auth/login", "application/json", bytes.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		_ = res.Body.Close()
		return res.StatusCode
	}

	if res := get(); res.StatusCode != http.StatusUnauthorized {
		t.Fatalf("no session: %d", res.StatusCode)
	}
	if code := login("admin"); code != http.StatusUnauthorized {
		t.Fatalf("wrong password: %d", code)
	}
	if code := login(strong); code != http.StatusOK {
		t.Fatalf("login: %d", code)
	}
	res := get()
	buf := new(bytes.Buffer)
	_, _ = buf.ReadFrom(res.Body)
	if res.StatusCode != http.StatusOK || buf.String() != "moonrake:admin moonrake:admins,moonrake:authenticated" {
		t.Fatalf("after login: %d %q", res.StatusCode, buf.String())
	}

	// A changed admin password ends existing admin sessions.
	changed, _ := NewCredentials("admin", strong+"-rotated")
	s.Admin = &changed
	if res := get(); res.StatusCode != http.StatusUnauthorized {
		t.Fatalf("session survived a password change: %d", res.StatusCode)
	}
	s.Admin = nil
	if res := get(); res.StatusCode != http.StatusUnauthorized {
		t.Fatalf("admin session survived disabling the admin: %d", res.StatusCode)
	}
}

func TestLogoutClearsCookie(t *testing.T) {
	s := newService(t)
	rec := httptest.NewRecorder()
	s.logout(rec, httptest.NewRequest(http.MethodPost, "/api/auth/logout", nil))
	c := rec.Result().Cookies()
	if len(c) != 1 || c[0].MaxAge >= 0 {
		t.Fatalf("logout cookies = %+v", c)
	}
}

func TestLoginRateLimit(t *testing.T) {
	s := newService(t)
	body, _ := json.Marshal(loginRequest{Username: "admin", Password: "nope"})
	var last int
	for range maxFailures + 1 {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/api/auth/login", bytes.NewReader(body))
		req.RemoteAddr = "10.0.0.1:1234"
		s.login(rec, req)
		last = rec.Code
	}
	if last != http.StatusTooManyRequests {
		t.Fatalf("status after %d failures = %d", maxFailures+1, last)
	}
}

// fakeIDP is an OpenID provider: discovery and keys from oidctest, plus an
// authorization endpoint that redirects straight back and a token endpoint
// that checks the PKCE verifier.
type fakeIDP struct {
	*httptest.Server
	key       *rsa.PrivateKey
	claims    map[string]any
	challenge string
	nonce     string
	badNonce  bool
}

func newFakeIDP(t *testing.T) *fakeIDP {
	t.Helper()
	priv, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	idp := &fakeIDP{key: priv}
	discovery := &oidctest.Server{PublicKeys: []oidctest.PublicKey{{PublicKey: priv.Public(), KeyID: "k1", Algorithm: "RS256"}}}
	mux := http.NewServeMux()
	mux.HandleFunc("/auth", func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		idp.challenge = q.Get("code_challenge")
		idp.nonce = q.Get("nonce")
		if q.Get("code_challenge_method") != "S256" || idp.challenge == "" {
			t.Error("authorization request without PKCE")
		}
		redirect, _ := url.Parse(q.Get("redirect_uri"))
		redirect.RawQuery = url.Values{"code": {"the-code"}, "state": {q.Get("state")}}.Encode()
		http.Redirect(w, r, redirect.String(), http.StatusFound)
	})
	mux.HandleFunc("/token", func(w http.ResponseWriter, r *http.Request) {
		_ = r.ParseForm()
		if r.Form.Get("code") != "the-code" || r.Form.Get("code_verifier") == "" {
			http.Error(w, "bad request", http.StatusBadRequest)
			return
		}
		claims := map[string]any{
			"iss": idp.URL, "aud": "moonrake", "sub": "123",
			"iat": time.Now().Unix(), "exp": time.Now().Add(time.Hour).Unix(),
			"nonce": idp.nonce,
		}
		if idp.badNonce {
			claims["nonce"] = "something-else"
		}
		for k, v := range idp.claims {
			claims[k] = v
		}
		raw, _ := json.Marshal(claims)
		token := oidctest.SignIDToken(idp.key, "k1", "RS256", string(raw))
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"access_token": "at", "token_type": "Bearer", "id_token": token})
	})
	mux.Handle("/", discovery)
	idp.Server = httptest.NewServer(mux)
	discovery.SetIssuer(idp.URL)
	return idp
}

func TestOIDCLoginFlow(t *testing.T) {
	idp := newFakeIDP(t)
	defer idp.Close()
	idp.claims = map[string]any{"email": "alice@example.com", "email_verified": true, "groups": []any{"dev"}}

	s := newService(t)
	mux := http.NewServeMux()
	app := httptest.NewServer(mux)
	defer app.Close()
	oidcLogin, err := NewOIDC(OIDCConfig{
		IssuerURL: idp.URL, ClientID: "moonrake", ClientSecret: "secret",
		RedirectURL: app.URL + "/api/auth/oidc/callback",
		Claims:      ClaimMapping{UsernameClaim: "email", GroupsClaim: "groups", UsernamePrefix: "oidc:", GroupsPrefix: "oidc:"},
	}, s.Codec)
	if err != nil {
		t.Fatal(err)
	}
	s.OIDC = oidcLogin
	s.Register(mux)
	mux.Handle("GET /whoami", s.Require(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id, _ := spec.IdentityFromContext(r.Context())
		_, _ = w.Write([]byte(id.User + " " + strings.Join(id.Groups, ",")))
	})))

	run := func() (*http.Client, *http.Response) {
		jar, _ := cookiejar.New(nil)
		client := &http.Client{Jar: jar, CheckRedirect: func(req *http.Request, _ []*http.Request) error {
			if req.URL.Path == "/projects/x" || req.URL.Path == "/login" {
				return http.ErrUseLastResponse
			}
			return nil
		}}
		res, err := client.Get(app.URL + "/api/auth/oidc/login?redirect=/projects/x")
		if err != nil {
			t.Fatal(err)
		}
		return client, res
	}

	client, res := run()
	if res.StatusCode != http.StatusFound || res.Header.Get("Location") != "/projects/x" {
		t.Fatalf("callback: %d → %s", res.StatusCode, res.Header.Get("Location"))
	}
	who, err := client.Get(app.URL + "/whoami")
	if err != nil {
		t.Fatal(err)
	}
	buf := new(bytes.Buffer)
	_, _ = buf.ReadFrom(who.Body)
	if buf.String() != "oidc:alice@example.com oidc:dev,moonrake:authenticated" {
		t.Fatalf("identity after login = %q", buf.String())
	}

	idp.badNonce = true
	_, res = run()
	if loc := res.Header.Get("Location"); loc != "/login?error=nonce" {
		t.Fatalf("bad nonce redirected to %q", loc)
	}
	idp.badNonce = false

	idp.claims["email_verified"] = false
	_, res = run()
	if loc := res.Header.Get("Location"); loc != "/login?error=claims" {
		t.Fatalf("unverified email redirected to %q", loc)
	}
}

func TestOIDCCallbackRejectsWrongState(t *testing.T) {
	s := newService(t)
	o, err := NewOIDC(OIDCConfig{
		IssuerURL: "https://idp.invalid", ClientID: "moonrake", RedirectURL: "https://moonrake.invalid/cb",
		Claims: ClaimMapping{UsernameClaim: "sub", UsernamePrefix: "oidc:", GroupsPrefix: "oidc:"},
	}, s.Codec)
	if err != nil {
		t.Fatal(err)
	}
	rec := httptest.NewRecorder()
	if err := s.Codec.writeValue(rec, o.flowCookie(), oidcFlow{State: "expected", Redirect: "/"}, time.Minute); err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodGet, "/api/auth/oidc/callback?code=x&state=forged", nil)
	req.AddCookie(rec.Result().Cookies()[0])
	out := httptest.NewRecorder()
	o.Callback(out, req)
	if loc := out.Header().Get("Location"); loc != "/login?error=state" {
		t.Fatalf("forged state redirected to %q", loc)
	}
}
