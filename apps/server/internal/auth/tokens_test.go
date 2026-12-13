package auth

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/rsa"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coreos/go-oidc/v3/oidc/oidctest"

	"github.com/moonrakeproject/moonrake/packages/core/spec"
)

func TestTokenCookiesRoundTripAndChunking(t *testing.T) {
	for _, secure := range []bool{false, true} {
		name := "insecure"
		wantPrefix := "moonrake_token_"
		wantPath := "/api"
		if secure {
			name = "secure"
			wantPrefix = "__Host-moonrake_token_"
			wantPath = "/"
		}
		t.Run(name, func(t *testing.T) {
			c := newCodec(t, secure)
			exp := time.Now().Add(time.Hour).UTC().Truncate(time.Second)

			// >4 KB JWT payload + refresh token to force multi-chunk splitting.
			largeTS := TokenSet{
				SID:           "sid-large-123",
				IDToken:       "eyJhbGciOiJSUzI1NiJ9." + strings.Repeat("a", 5500) + ".sig",
				IDTokenExpiry: exp,
				RefreshToken:  "rt-" + strings.Repeat("b", 1200),
			}

			rec := httptest.NewRecorder()
			if err := c.WriteTokens(rec, nil, largeTS, exp); err != nil {
				t.Fatalf("WriteTokens(large): %v", err)
			}
			cookies := rec.Result().Cookies()
			if len(cookies) < 3 {
				t.Fatalf("expected >= 3 chunked cookies for >6KB payload, got %d", len(cookies))
			}
			for i, ck := range cookies {
				if !strings.HasPrefix(ck.Name, wantPrefix) {
					t.Errorf("cookie[%d].Name = %q, want prefix %q", i, ck.Name, wantPrefix)
				}
				if ck.Path != wantPath || !ck.HttpOnly || ck.Secure != secure || ck.SameSite != http.SameSiteLaxMode {
					t.Errorf("cookie[%d] flags = %+v", i, ck)
				}
				if len(ck.String()) >= 4096 {
					t.Errorf("cookie[%d] serialized length = %d >= 4096", i, len(ck.String()))
				}
			}

			req := httptest.NewRequest(http.MethodGet, "/api/projects", nil)
			for _, ck := range cookies {
				req.AddCookie(ck)
			}
			got, err := c.ReadTokens(req)
			if err != nil {
				t.Fatalf("ReadTokens(large): %v", err)
			}
			if got.SID != largeTS.SID || got.IDToken != largeTS.IDToken || !got.IDTokenExpiry.Equal(largeTS.IDTokenExpiry) || got.RefreshToken != largeTS.RefreshToken {
				t.Fatalf("round-trip mismatch:\ngot  %+v\nwant %+v", got, largeTS)
			}

			// Key rotation: codec with previous key still opens chunked cookies.
			rotated, err := NewCodec(key(2), key(1), time.Hour, secure)
			if err != nil {
				t.Fatal(err)
			}
			if gotRot, err := rotated.ReadTokens(req); err != nil || gotRot.IDToken != largeTS.IDToken {
				t.Fatalf("rotated ReadTokens = %+v, %v", gotRot, err)
			}

			// Tampering any chunk fails GCM authentication.
			tamperReq := httptest.NewRequest(http.MethodGet, "/api/projects", nil)
			for i, ck := range cookies {
				clone := *ck
				if i == 1 {
					b := []byte(clone.Value)
					b[len(b)/2] ^= 1
					clone.Value = string(b)
				}
				tamperReq.AddCookie(&clone)
			}
			if _, err := c.ReadTokens(tamperReq); !errors.Is(err, ErrInvalidTokens) {
				t.Errorf("tampered chunk err = %v, want ErrInvalidTokens", err)
			}

			// Dropping a trailing chunk fails cleanly.
			missingReq := httptest.NewRequest(http.MethodGet, "/api/projects", nil)
			for _, ck := range cookies[:len(cookies)-1] {
				missingReq.AddCookie(ck)
			}
			if _, err := c.ReadTokens(missingReq); !errors.Is(err, ErrInvalidTokens) {
				t.Errorf("missing chunk err = %v, want ErrInvalidTokens", err)
			}

			// Shrinking to a smaller token clears stale higher-index chunks.
			smallTS := TokenSet{
				SID:           "sid-small",
				IDToken:       "eyJ.small.sig",
				IDTokenExpiry: exp,
				RefreshToken:  "rt-small",
			}
			shrinkRec := httptest.NewRecorder()
			if err := c.WriteTokens(shrinkRec, req, smallTS, exp); err != nil {
				t.Fatalf("WriteTokens(small): %v", err)
			}
			var cleared int
			for _, ck := range shrinkRec.Result().Cookies() {
				if ck.MaxAge < 0 {
					cleared++
				}
			}
			if cleared != len(cookies)-1 {
				t.Fatalf("stale chunks cleared = %d, want %d", cleared, len(cookies)-1)
			}
		})
	}
}

func TestLogoutClearsAllTokenCookies(t *testing.T) {
	s := newService(t)
	exp := time.Now().Add(time.Hour)
	ts := TokenSet{
		SID:           "sid-logout",
		IDToken:       "eyJ." + strings.Repeat("x", 5000) + ".sig",
		IDTokenExpiry: exp,
		RefreshToken:  "rt-logout",
	}

	writeRec := httptest.NewRecorder()
	if err := s.Codec.WriteTokens(writeRec, nil, ts, exp); err != nil {
		t.Fatal(err)
	}
	tokenCookies := writeRec.Result().Cookies()
	if len(tokenCookies) < 2 {
		t.Fatalf("expected >= 2 token cookies, got %d", len(tokenCookies))
	}

	req := httptest.NewRequest(http.MethodPost, "/api/auth/logout", nil)
	for _, ck := range tokenCookies {
		req.AddCookie(ck)
	}
	rec := httptest.NewRecorder()
	s.logout(rec, req)

	cleared := make(map[string]*http.Cookie)
	for _, ck := range rec.Result().Cookies() {
		cleared[ck.Name] = ck
	}
	if ck, ok := cleared[s.Codec.SessionCookie()]; !ok || ck.MaxAge >= 0 {
		t.Errorf("session cookie not cleared: %+v", ck)
	}
	for _, orig := range tokenCookies {
		ck, ok := cleared[orig.Name]
		if !ok || ck.MaxAge >= 0 || ck.Path != "/api" {
			t.Errorf("token cookie %q not cleared properly: %+v", orig.Name, ck)
		}
	}
}

type refreshIDP struct {
	*httptest.Server
	key           *rsa.PrivateKey
	mu            sync.Mutex
	seenScopes    []string
	refreshCalls  atomic.Int64
	refreshDelay  time.Duration
	failRefresh   bool
	issueRT       string
	nextRT        string
	initialTTL    time.Duration
	refreshedTTL  time.Duration
	lastRefreshed string
	nonce         string
}

func newRefreshIDP(t *testing.T) *refreshIDP {
	t.Helper()
	priv, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	idp := &refreshIDP{
		key:          priv,
		issueRT:      "rt-initial",
		nextRT:       "rt-rotated",
		initialTTL:   time.Hour,
		refreshedTTL: time.Hour,
	}
	discovery := &oidctest.Server{
		PublicKeys: []oidctest.PublicKey{{PublicKey: priv.Public(), KeyID: "k1", Algorithm: "RS256"}},
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/auth", func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		idp.mu.Lock()
		idp.seenScopes = strings.Fields(q.Get("scope"))
		idp.nonce = q.Get("nonce")
		idp.mu.Unlock()
		redirect, _ := url.Parse(q.Get("redirect_uri"))
		redirect.RawQuery = url.Values{"code": {"auth-code"}, "state": {q.Get("state")}}.Encode()
		http.Redirect(w, r, redirect.String(), http.StatusFound)
	})
	mux.HandleFunc("/token", func(w http.ResponseWriter, r *http.Request) {
		_ = r.ParseForm()
		grantType := r.Form.Get("grant_type")
		switch grantType {
		case "authorization_code":
			idp.mu.Lock()
			nonce := idp.nonce
			ttl := idp.initialTTL
			rt := idp.issueRT
			idp.mu.Unlock()
			token := idp.signToken(map[string]any{
				"iss":            idp.URL,
				"aud":            "moonrake",
				"sub":            "user-1",
				"email":          "alice@example.com",
				"email_verified": true,
				"groups":         []string{"admins"},
				"nonce":          nonce,
				"iat":            time.Now().Unix(),
				"exp":            time.Now().Add(ttl).Unix(),
			})
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"access_token":  "at-1",
				"token_type":    "Bearer",
				"id_token":      token,
				"refresh_token": rt,
			})
		case "refresh_token":
			idp.refreshCalls.Add(1)
			if idp.refreshDelay > 0 {
				time.Sleep(idp.refreshDelay)
			}
			idp.mu.Lock()
			fail := idp.failRefresh
			ttl := idp.refreshedTTL
			nextRT := idp.nextRT
			idp.mu.Unlock()
			if fail {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusBadRequest)
				_ = json.NewEncoder(w).Encode(map[string]any{"error": "invalid_grant"})
				return
			}
			token := idp.signToken(map[string]any{
				"iss":            idp.URL,
				"aud":            "moonrake",
				"sub":            "user-1",
				"email":          "alice@example.com",
				"email_verified": true,
				"groups":         []string{"admins"},
				"iat":            time.Now().Unix(),
				"exp":            time.Now().Add(ttl).Unix(),
				"jti":            randomToken(),
			})
			idp.mu.Lock()
			idp.lastRefreshed = token
			idp.mu.Unlock()
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"access_token":  "at-2",
				"token_type":    "Bearer",
				"id_token":      token,
				"refresh_token": nextRT,
			})
		default:
			http.Error(w, "unsupported grant_type", http.StatusBadRequest)
		}
	})
	mux.Handle("/", discovery)
	idp.Server = httptest.NewServer(mux)
	discovery.SetIssuer(idp.URL)
	return idp
}

func (idp *refreshIDP) signToken(claims map[string]any) string {
	raw, _ := json.Marshal(claims)
	return oidctest.SignIDToken(idp.key, "k1", "RS256", string(raw))
}

func TestOIDCLoginCapturesTokensAndOfflineScope(t *testing.T) {
	idp := newRefreshIDP(t)
	defer idp.Close()

	s := newService(t)
	mux := http.NewServeMux()
	app := httptest.NewServer(mux)
	defer app.Close()

	oidcLogin, err := NewOIDC(OIDCConfig{
		IssuerURL:    idp.URL,
		ClientID:     "moonrake",
		ClientSecret: "secret",
		RedirectURL:  app.URL + "/api/auth/oidc/callback",
		Claims:       ClaimMapping{UsernameClaim: "email", GroupsClaim: "groups", UsernamePrefix: "oidc:", GroupsPrefix: "oidc:"},
	}, s.Codec)
	if err != nil {
		t.Fatal(err)
	}
	s.OIDC = oidcLogin
	s.Register(mux)
	var seenBearer string
	mux.Handle("GET /api/check", s.Require(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenBearer, _ = spec.BearerTokenFromContext(r.Context())
		w.WriteHeader(http.StatusOK)
	})))

	jar, _ := cookiejar.New(nil)
	client := &http.Client{
		Jar: jar,
		CheckRedirect: func(req *http.Request, _ []*http.Request) error {
			if req.URL.Path == "/" {
				return http.ErrUseLastResponse
			}
			return nil
		},
	}
	res, err := client.Get(app.URL + "/api/auth/oidc/login")
	if err != nil {
		t.Fatal(err)
	}
	_ = res.Body.Close()
	if res.StatusCode != http.StatusFound {
		t.Fatalf("login status = %d, want 302", res.StatusCode)
	}

	idp.mu.Lock()
	scopes := append([]string(nil), idp.seenScopes...)
	idp.mu.Unlock()
	foundOffline := false
	for _, sc := range scopes {
		if sc == "offline_access" {
			foundOffline = true
		}
	}
	if !foundOffline {
		t.Fatalf("OIDC auth request scopes = %v, expected offline_access", scopes)
	}

	checkRes, err := client.Get(app.URL + "/api/check")
	if err != nil {
		t.Fatal(err)
	}
	_ = checkRes.Body.Close()
	if checkRes.StatusCode != http.StatusOK {
		t.Fatalf("/api/check status = %d", checkRes.StatusCode)
	}
	if seenBearer == "" {
		t.Fatal("expected raw OIDC bearer token in request context")
	}
}

func TestSingleflightConcurrentTokenRefresh(t *testing.T) {
	idp := newRefreshIDP(t)
	defer idp.Close()
	idp.refreshDelay = 50 * time.Millisecond

	s := newService(t)
	oidcLogin, err := NewOIDC(OIDCConfig{
		IssuerURL:    idp.URL,
		ClientID:     "moonrake",
		ClientSecret: "secret",
		RedirectURL:  "http://moonrake.test/api/auth/oidc/callback",
		Claims:       ClaimMapping{UsernameClaim: "email", GroupsClaim: "groups", UsernamePrefix: "oidc:", GroupsPrefix: "oidc:"},
	}, s.Codec)
	if err != nil {
		t.Fatal(err)
	}
	s.OIDC = oidcLogin
	s.TokenForwardingActive = func(context.Context) bool { return true }

	session := s.Codec.NewSession(spec.Identity{
		User:   "oidc:alice@example.com",
		Groups: []string{"oidc:admins", spec.GroupAuthenticated},
		Method: "oidc",
	}, "")

	// Seed cookies with an ID token expiring in 20 seconds (< 60s refresh window).
	seedRec := httptest.NewRecorder()
	if err := s.Codec.WriteSession(seedRec, session); err != nil {
		t.Fatal(err)
	}
	expiringTS := TokenSet{
		SID:           session.SID,
		IDToken:       "eyJ.expiring.token",
		IDTokenExpiry: time.Now().Add(20 * time.Second),
		RefreshToken:  "rt-single-use",
	}
	if err := s.Codec.WriteTokens(seedRec, nil, expiringTS, session.Expiry); err != nil {
		t.Fatal(err)
	}
	initialCookies := seedRec.Result().Cookies()

	handler := s.Require(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		tok, ok := spec.BearerTokenFromContext(r.Context())
		if !ok || tok == "" {
			http.Error(w, "missing token", http.StatusInternalServerError)
			return
		}
		_, _ = w.Write([]byte(tok))
	}))

	const concurrency = 16
	start := make(chan struct{})
	var wg sync.WaitGroup
	results := make([]string, concurrency)
	statuses := make([]int, concurrency)
	rotatedCookies := make([][]*http.Cookie, concurrency)

	for i := range concurrency {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			req := httptest.NewRequest(http.MethodGet, "/api/projects", nil)
			for _, ck := range initialCookies {
				req.AddCookie(ck)
			}
			rec := httptest.NewRecorder()
			<-start
			handler.ServeHTTP(rec, req)
			statuses[idx] = rec.Code
			results[idx] = rec.Body.String()
			rotatedCookies[idx] = rec.Result().Cookies()
		}(i)
	}
	close(start)
	wg.Wait()

	if calls := idp.refreshCalls.Load(); calls != 1 {
		t.Fatalf("OIDC token endpoint called %d times for %d concurrent requests, want exactly 1", calls, concurrency)
	}
	idp.mu.Lock()
	wantToken := idp.lastRefreshed
	idp.mu.Unlock()
	if wantToken == "" {
		t.Fatal("expected IDP to issue a refreshed token")
	}

	for i := range concurrency {
		if statuses[i] != http.StatusOK {
			t.Errorf("req[%d] status = %d, want 200", i, statuses[i])
		}
		if results[i] != wantToken {
			t.Errorf("req[%d] got token %q, want %q", i, results[i], wantToken)
		}
		// Verify rotated cookie decrypts to the refreshed token + rotated refresh token.
		verifyReq := httptest.NewRequest(http.MethodGet, "/api/projects", nil)
		for _, ck := range rotatedCookies[i] {
			verifyReq.AddCookie(ck)
		}
		gotTS, err := s.Codec.ReadTokens(verifyReq)
		if err != nil {
			t.Errorf("req[%d] ReadTokens on rotated cookie: %v", i, err)
			continue
		}
		if gotTS.IDToken != wantToken || gotTS.RefreshToken != "rt-rotated" {
			t.Errorf("req[%d] rotated TokenSet = %+v", i, gotTS)
		}
	}
}

func TestTokenRefreshFailureAndExpiryHandling(t *testing.T) {
	idp := newRefreshIDP(t)
	defer idp.Close()
	idp.failRefresh = true

	s := newService(t)
	oidcLogin, err := NewOIDC(OIDCConfig{
		IssuerURL:    idp.URL,
		ClientID:     "moonrake",
		ClientSecret: "secret",
		RedirectURL:  "http://moonrake.test/api/auth/oidc/callback",
		Claims:       ClaimMapping{UsernameClaim: "email", GroupsClaim: "groups", UsernamePrefix: "oidc:", GroupsPrefix: "oidc:"},
	}, s.Codec)
	if err != nil {
		t.Fatal(err)
	}
	s.OIDC = oidcLogin

	session := s.Codec.NewSession(spec.Identity{
		User:   "oidc:alice@example.com",
		Groups: []string{spec.GroupAuthenticated},
		Method: "oidc",
	}, "")

	buildReq := func(ts TokenSet) *http.Request {
		rec := httptest.NewRecorder()
		if err := s.Codec.WriteSession(rec, session); err != nil {
			t.Fatal(err)
		}
		if err := s.Codec.WriteTokens(rec, nil, ts, session.Expiry); err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest(http.MethodGet, "/api/projects", nil)
		for _, ck := range rec.Result().Cookies() {
			req.AddCookie(ck)
		}
		return req
	}

	okHandler := s.Require(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if tok, ok := spec.BearerTokenFromContext(r.Context()); ok {
			_, _ = w.Write([]byte(tok))
		}
		w.WriteHeader(http.StatusOK)
	}))

	// 1. Revoked refresh token in tokenForwarding mode -> 401 Unauthorized.
	s.TokenForwardingActive = func(context.Context) bool { return true }
	rec := httptest.NewRecorder()
	okHandler.ServeHTTP(rec, buildReq(TokenSet{
		SID:           session.SID,
		IDToken:       "eyJ.expired",
		IDTokenExpiry: time.Now().Add(-time.Minute),
		RefreshToken:  "rt-revoked",
	}))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("revoked refresh in tokenForwarding mode = %d, want 401", rec.Code)
	}

	// 2. Expired token with no refresh token in tokenForwarding mode -> 401 Unauthorized.
	rec = httptest.NewRecorder()
	okHandler.ServeHTTP(rec, buildReq(TokenSet{
		SID:           session.SID,
		IDToken:       "eyJ.expired",
		IDTokenExpiry: time.Now().Add(-time.Minute),
	}))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("expired token without RT in tokenForwarding mode = %d, want 401", rec.Code)
	}

	// 3. Mismatched SID between session cookie and token cookie -> 401 Unauthorized in tokenForwarding mode.
	rec = httptest.NewRecorder()
	okHandler.ServeHTTP(rec, buildReq(TokenSet{
		SID:           "some-other-session-id",
		IDToken:       "eyJ.valid",
		IDTokenExpiry: time.Now().Add(time.Hour),
	}))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("mismatched SID in tokenForwarding mode = %d, want 401", rec.Code)
	}

	// 4. Same expired token in impersonation mode does not kick the user out.
	s.TokenForwardingActive = func(context.Context) bool { return false }
	rec = httptest.NewRecorder()
	okHandler.ServeHTTP(rec, buildReq(TokenSet{
		SID:           session.SID,
		IDToken:       "eyJ.expired",
		IDTokenExpiry: time.Now().Add(-time.Minute),
	}))
	if rec.Code != http.StatusOK || rec.Body.String() != "" {
		t.Fatalf("impersonation mode with expired token = %d %q, want 200 with no bearer token", rec.Code, rec.Body.String())
	}
}

func TestCurrentOIDCTokensCoalescesWithEnsureFreshToken(t *testing.T) {
	idp := newRefreshIDP(t)
	defer idp.Close()
	idp.refreshDelay = 50 * time.Millisecond

	s := newService(t)
	oidcLogin, err := NewOIDC(OIDCConfig{
		IssuerURL:    idp.URL,
		ClientID:     "moonrake",
		ClientSecret: "secret",
		RedirectURL:  "http://moonrake.test/api/auth/oidc/callback",
		Claims:       ClaimMapping{UsernameClaim: "email", GroupsClaim: "groups", UsernamePrefix: "oidc:", GroupsPrefix: "oidc:"},
	}, s.Codec)
	if err != nil {
		t.Fatal(err)
	}
	s.OIDC = oidcLogin
	s.TokenForwardingActive = func(context.Context) bool { return true }

	mux := http.NewServeMux()
	s.Register(mux)
	mux.Handle("GET /api/projects", s.Require(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		tok, ok := spec.BearerTokenFromContext(r.Context())
		if !ok || tok == "" {
			http.Error(w, "missing token", http.StatusInternalServerError)
			return
		}
		_, _ = w.Write([]byte(tok))
	})))

	session := s.Codec.NewSession(spec.Identity{
		User:   "oidc:alice@example.com",
		Groups: []string{"oidc:admins", spec.GroupAuthenticated},
		Method: "oidc",
	}, "")

	seedRec := httptest.NewRecorder()
	if err := s.Codec.WriteSession(seedRec, session); err != nil {
		t.Fatal(err)
	}
	expiringTS := TokenSet{
		SID:           session.SID,
		IDToken:       "eyJ.expiring.token",
		IDTokenExpiry: time.Now().Add(20 * time.Second),
		RefreshToken:  "rt-single-use",
	}
	if err := s.Codec.WriteTokens(seedRec, nil, expiringTS, session.Expiry); err != nil {
		t.Fatal(err)
	}
	initialCookies := seedRec.Result().Cookies()

	// Start a pending CLI device login to approve concurrently with browser requests.
	verifier, challenge := makePKCE()
	startBody, _ := json.Marshal(map[string]string{"challenge": challenge})
	startReq := httptest.NewRequest(http.MethodPost, "http://moonrake.test/api/auth/cli/start", bytes.NewReader(startBody))
	startReq.Header.Set("Content-Type", "application/json")
	startRec := httptest.NewRecorder()
	mux.ServeHTTP(startRec, startReq)
	if startRec.Code != http.StatusOK {
		t.Fatalf("POST /api/auth/cli/start = %d %s", startRec.Code, startRec.Body.String())
	}
	var started cliStartPostResponse
	if err := json.NewDecoder(startRec.Body).Decode(&started); err != nil {
		t.Fatal(err)
	}

	const browserConcurrency = 6
	start := make(chan struct{})
	var wg sync.WaitGroup

	browserStatuses := make([]int, browserConcurrency)
	browserTokens := make([]string, browserConcurrency)
	for i := range browserConcurrency {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			req := httptest.NewRequest(http.MethodGet, "/api/projects", nil)
			for _, ck := range initialCookies {
				req.AddCookie(ck)
			}
			rec := httptest.NewRecorder()
			<-start
			mux.ServeHTTP(rec, req)
			browserStatuses[idx] = rec.Code
			browserTokens[idx] = rec.Body.String()
		}(i)
	}

	var approveRec *httptest.ResponseRecorder
	wg.Add(1)
	go func() {
		defer wg.Done()
		body, _ := json.Marshal(map[string]string{"userCode": started.UserCode})
		req := httptest.NewRequest(http.MethodPost, "/api/auth/cli/approve", bytes.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		for _, ck := range initialCookies {
			req.AddCookie(ck)
		}
		rec := httptest.NewRecorder()
		<-start
		mux.ServeHTTP(rec, req)
		approveRec = rec
	}()

	var directTS TokenSet
	var directOK bool
	var directRec *httptest.ResponseRecorder
	wg.Add(1)
	go func() {
		defer wg.Done()
		req := httptest.NewRequest(http.MethodPost, "/api/auth/cli/approve", nil)
		for _, ck := range initialCookies {
			req.AddCookie(ck)
		}
		rec := httptest.NewRecorder()
		<-start
		directTS, directOK = s.currentOIDCTokens(context.Background(), rec, req, session)
		directRec = rec
	}()

	close(start)
	wg.Wait()

	if calls := idp.refreshCalls.Load(); calls != 1 {
		t.Fatalf("OIDC refresh called %d times across concurrent browser + CLI approve requests, want exactly 1", calls)
	}
	idp.mu.Lock()
	wantToken := idp.lastRefreshed
	idp.mu.Unlock()
	if wantToken == "" {
		t.Fatal("expected IDP to issue a refreshed token")
	}

	for i := range browserConcurrency {
		if browserStatuses[i] != http.StatusOK {
			t.Errorf("browser[%d] status = %d, want 200", i, browserStatuses[i])
		}
		if browserTokens[i] != wantToken {
			t.Errorf("browser[%d] token = %q, want %q", i, browserTokens[i], wantToken)
		}
	}

	if approveRec.Code != http.StatusOK {
		t.Fatalf("POST /api/auth/cli/approve = %d %s, want 200", approveRec.Code, approveRec.Body.String())
	}
	// Verify approve response wrote rotated cookies.
	approveVerifyReq := httptest.NewRequest(http.MethodGet, "/api/projects", nil)
	for _, ck := range approveRec.Result().Cookies() {
		approveVerifyReq.AddCookie(ck)
	}
	if gotTS, err := s.Codec.ReadTokens(approveVerifyReq); err != nil || gotTS.IDToken != wantToken || gotTS.RefreshToken != "rt-rotated" {
		t.Fatalf("approve rotated cookie = %+v, err=%v, want id=%q rt=rt-rotated", gotTS, err, wantToken)
	}

	// Verify the CLI token exchanged from the approved device code carries the refreshed tokens.
	pollBody, _ := json.Marshal(map[string]string{"deviceCode": started.DeviceCode, "verifier": verifier})
	pollReq := httptest.NewRequest(http.MethodPost, "/api/auth/cli/token", bytes.NewReader(pollBody))
	pollReq.Header.Set("Content-Type", "application/json")
	pollRec := httptest.NewRecorder()
	mux.ServeHTTP(pollRec, pollReq)
	if pollRec.Code != http.StatusOK {
		t.Fatalf("POST /api/auth/cli/token = %d %s, want 200", pollRec.Code, pollRec.Body.String())
	}
	var tokResp cliTokenResponse
	if err := json.NewDecoder(pollRec.Body).Decode(&tokResp); err != nil {
		t.Fatal(err)
	}
	var cliAccess cliTokenPayload
	if err := s.Codec.open(cliTokenAAD, tokResp.AccessToken, &cliAccess); err != nil {
		t.Fatalf("open cli access token: %v", err)
	}
	if cliAccess.IDToken != wantToken {
		t.Fatalf("CLI access token IDToken = %q, want %q", cliAccess.IDToken, wantToken)
	}
	var cliRefresh cliRefreshPayload
	if err := s.Codec.open(cliRefreshAAD, tokResp.RefreshToken, &cliRefresh); err != nil {
		t.Fatalf("open cli refresh token: %v", err)
	}
	if cliRefresh.OIDCRefreshToken != "rt-rotated" {
		t.Fatalf("CLI refresh token OIDCRefreshToken = %q, want rt-rotated", cliRefresh.OIDCRefreshToken)
	}

	if !directOK || directTS.IDToken != wantToken || directTS.RefreshToken != "rt-rotated" {
		t.Fatalf("direct currentOIDCTokens = (%+v, %v), want id=%q rt=rt-rotated ok=true", directTS, directOK, wantToken)
	}
	directVerifyReq := httptest.NewRequest(http.MethodGet, "/api/projects", nil)
	for _, ck := range directRec.Result().Cookies() {
		directVerifyReq.AddCookie(ck)
	}
	if gotTS, err := s.Codec.ReadTokens(directVerifyReq); err != nil || gotTS.IDToken != wantToken || gotTS.RefreshToken != "rt-rotated" {
		t.Fatalf("direct rotated cookie = %+v, err=%v, want id=%q rt=rt-rotated", gotTS, err, wantToken)
	}
}

func TestCurrentOIDCTokensUsesRecentRefreshesGraceCache(t *testing.T) {
	t.Run("EnsureFreshTokenThenCurrentOIDCTokens", func(t *testing.T) {
		idp := newRefreshIDP(t)
		defer idp.Close()

		s := newService(t)
		oidcLogin, err := NewOIDC(OIDCConfig{
			IssuerURL:    idp.URL,
			ClientID:     "moonrake",
			ClientSecret: "secret",
			RedirectURL:  "http://moonrake.test/api/auth/oidc/callback",
			Claims:       ClaimMapping{UsernameClaim: "email", GroupsClaim: "groups", UsernamePrefix: "oidc:", GroupsPrefix: "oidc:"},
		}, s.Codec)
		if err != nil {
			t.Fatal(err)
		}
		s.OIDC = oidcLogin

		session := s.Codec.NewSession(spec.Identity{
			User:   "oidc:alice@example.com",
			Groups: []string{spec.GroupAuthenticated},
			Method: "oidc",
		}, "")
		expiringTS := TokenSet{
			SID:           session.SID,
			IDToken:       "eyJ.expiring.token",
			IDTokenExpiry: time.Now().Add(20 * time.Second),
			RefreshToken:  "rt-single-use",
		}
		seedRec := httptest.NewRecorder()
		if err := s.Codec.WriteTokens(seedRec, nil, expiringTS, session.Expiry); err != nil {
			t.Fatal(err)
		}
		preRotationCookies := seedRec.Result().Cookies()

		// 1. Browser request refreshes the expiring cookie via EnsureFreshToken.
		req1 := httptest.NewRequest(http.MethodGet, "/api/projects", nil)
		for _, ck := range preRotationCookies {
			req1.AddCookie(ck)
		}
		rec1 := httptest.NewRecorder()
		tok1, err := s.EnsureFreshToken(context.Background(), rec1, req1, session)
		if err != nil || tok1 == "" {
			t.Fatalf("EnsureFreshToken = (%q, %v)", tok1, err)
		}
		if calls := idp.refreshCalls.Load(); calls != 1 {
			t.Fatalf("refresh calls after EnsureFreshToken = %d, want 1", calls)
		}

		// 2. Subsequent currentOIDCTokens arriving with the pre-rotation cookie within
		// refreshGraceTTL reuses recentRefreshes without re-spending the refresh token.
		req2 := httptest.NewRequest(http.MethodPost, "/api/auth/cli/approve", nil)
		for _, ck := range preRotationCookies {
			req2.AddCookie(ck)
		}
		rec2 := httptest.NewRecorder()
		ts2, ok := s.currentOIDCTokens(context.Background(), rec2, req2, session)
		if !ok {
			t.Fatal("currentOIDCTokens returned ok=false, want true")
		}
		if calls := idp.refreshCalls.Load(); calls != 1 {
			t.Fatalf("refresh calls after grace-cached currentOIDCTokens = %d, want 1", calls)
		}
		if ts2.IDToken != tok1 || ts2.RefreshToken != "rt-rotated" {
			t.Fatalf("grace-cached TokenSet = %+v, want id=%q rt=rt-rotated", ts2, tok1)
		}
		verifyReq := httptest.NewRequest(http.MethodGet, "/api/projects", nil)
		for _, ck := range rec2.Result().Cookies() {
			verifyReq.AddCookie(ck)
		}
		if gotTS, err := s.Codec.ReadTokens(verifyReq); err != nil || gotTS.IDToken != tok1 || gotTS.RefreshToken != "rt-rotated" {
			t.Fatalf("grace-cached rotated cookie = %+v, err=%v", gotTS, err)
		}
	})

	t.Run("CurrentOIDCTokensThenEnsureFreshToken", func(t *testing.T) {
		idp := newRefreshIDP(t)
		defer idp.Close()

		s := newService(t)
		oidcLogin, err := NewOIDC(OIDCConfig{
			IssuerURL:    idp.URL,
			ClientID:     "moonrake",
			ClientSecret: "secret",
			RedirectURL:  "http://moonrake.test/api/auth/oidc/callback",
			Claims:       ClaimMapping{UsernameClaim: "email", GroupsClaim: "groups", UsernamePrefix: "oidc:", GroupsPrefix: "oidc:"},
		}, s.Codec)
		if err != nil {
			t.Fatal(err)
		}
		s.OIDC = oidcLogin

		session := s.Codec.NewSession(spec.Identity{
			User:   "oidc:alice@example.com",
			Groups: []string{spec.GroupAuthenticated},
			Method: "oidc",
		}, "")
		expiringTS := TokenSet{
			SID:           session.SID,
			IDToken:       "eyJ.expiring.token",
			IDTokenExpiry: time.Now().Add(20 * time.Second),
			RefreshToken:  "rt-single-use",
		}
		seedRec := httptest.NewRecorder()
		if err := s.Codec.WriteTokens(seedRec, nil, expiringTS, session.Expiry); err != nil {
			t.Fatal(err)
		}
		preRotationCookies := seedRec.Result().Cookies()

		// 1. CLI approve refreshes first via currentOIDCTokens (even with a cancelled caller context,
		// ensuring context.WithoutCancel detaches the outbound refresh).
		cancelledCtx, cancel := context.WithCancel(context.Background())
		cancel()
		req1 := httptest.NewRequest(http.MethodPost, "/api/auth/cli/approve", nil)
		for _, ck := range preRotationCookies {
			req1.AddCookie(ck)
		}
		rec1 := httptest.NewRecorder()
		ts1, ok := s.currentOIDCTokens(cancelledCtx, rec1, req1, session)
		if !ok || ts1.IDToken == "" || ts1.RefreshToken != "rt-rotated" {
			t.Fatalf("currentOIDCTokens = (%+v, %v), want refreshed token", ts1, ok)
		}
		if calls := idp.refreshCalls.Load(); calls != 1 {
			t.Fatalf("refresh calls after currentOIDCTokens = %d, want 1", calls)
		}

		// 2. Subsequent EnsureFreshToken with the pre-rotation cookie hits recentRefreshes.
		req2 := httptest.NewRequest(http.MethodGet, "/api/projects", nil)
		for _, ck := range preRotationCookies {
			req2.AddCookie(ck)
		}
		rec2 := httptest.NewRecorder()
		tok2, err := s.EnsureFreshToken(context.Background(), rec2, req2, session)
		if err != nil || tok2 != ts1.IDToken {
			t.Fatalf("EnsureFreshToken after currentOIDCTokens = (%q, %v), want %q", tok2, err, ts1.IDToken)
		}
		if calls := idp.refreshCalls.Load(); calls != 1 {
			t.Fatalf("refresh calls after grace-cached EnsureFreshToken = %d, want 1", calls)
		}
	})
}

func TestCurrentOIDCTokensValidationAndErrorHandling(t *testing.T) {
	idp := newRefreshIDP(t)
	defer idp.Close()
	idp.failRefresh = true

	s := newService(t)
	oidcLogin, err := NewOIDC(OIDCConfig{
		IssuerURL:    idp.URL,
		ClientID:     "moonrake",
		ClientSecret: "secret",
		RedirectURL:  "http://moonrake.test/api/auth/oidc/callback",
		Claims:       ClaimMapping{UsernameClaim: "email", GroupsClaim: "groups", UsernamePrefix: "oidc:", GroupsPrefix: "oidc:"},
	}, s.Codec)
	if err != nil {
		t.Fatal(err)
	}
	s.OIDC = oidcLogin

	session := s.Codec.NewSession(spec.Identity{
		User:   "oidc:alice@example.com",
		Groups: []string{spec.GroupAuthenticated},
		Method: "oidc",
	}, "")

	buildReq := func(ts *TokenSet) *http.Request {
		req := httptest.NewRequest(http.MethodPost, "/api/auth/cli/approve", nil)
		if ts != nil {
			rec := httptest.NewRecorder()
			if err := s.Codec.WriteTokens(rec, nil, *ts, session.Expiry); err != nil {
				t.Fatal(err)
			}
			for _, ck := range rec.Result().Cookies() {
				req.AddCookie(ck)
			}
		}
		return req
	}

	// 1. Missing token cookie -> false.
	rec := httptest.NewRecorder()
	if ts, ok := s.currentOIDCTokens(context.Background(), rec, buildReq(nil), session); ok || ts != (TokenSet{}) {
		t.Fatalf("missing cookie = (%+v, %v), want (zero, false)", ts, ok)
	}

	// 2. SID mismatch -> false, never invokes OIDC.Refresh.
	rec = httptest.NewRecorder()
	if ts, ok := s.currentOIDCTokens(context.Background(), rec, buildReq(&TokenSet{
		SID:           "different-session-id",
		IDToken:       "eyJ.other",
		IDTokenExpiry: time.Now().Add(10 * time.Second),
		RefreshToken:  "rt-other",
	}), session); ok || ts != (TokenSet{}) {
		t.Fatalf("mismatched SID = (%+v, %v), want (zero, false)", ts, ok)
	}
	if calls := idp.refreshCalls.Load(); calls != 0 {
		t.Fatalf("mismatched SID triggered %d refresh calls, want 0", calls)
	}

	// 3. Fresh token beyond tokenRefreshWindow -> returns token without refreshing.
	freshTS := TokenSet{
		SID:           session.SID,
		IDToken:       "eyJ.fresh",
		IDTokenExpiry: time.Now().Add(30 * time.Minute).UTC().Truncate(time.Second),
		RefreshToken:  "rt-fresh",
	}
	rec = httptest.NewRecorder()
	got, ok := s.currentOIDCTokens(context.Background(), rec, buildReq(&freshTS), session)
	if !ok || got.IDToken != freshTS.IDToken || got.RefreshToken != freshTS.RefreshToken {
		t.Fatalf("fresh token = (%+v, %v), want (%+v, true)", got, ok, freshTS)
	}
	if calls := idp.refreshCalls.Load(); calls != 0 {
		t.Fatalf("fresh token triggered %d refresh calls, want 0", calls)
	}

	// 4. Unexpired token within refresh window with no refresh token -> returns token.
	shortTS := TokenSet{
		SID:           session.SID,
		IDToken:       "eyJ.short",
		IDTokenExpiry: time.Now().Add(20 * time.Second).UTC().Truncate(time.Second),
	}
	rec = httptest.NewRecorder()
	got, ok = s.currentOIDCTokens(context.Background(), rec, buildReq(&shortTS), session)
	if !ok || got.IDToken != shortTS.IDToken {
		t.Fatalf("unexpired token without RT = (%+v, %v), want (%+v, true)", got, ok, shortTS)
	}

	// 5. Expired token with no refresh token -> false.
	rec = httptest.NewRecorder()
	if ts, ok := s.currentOIDCTokens(context.Background(), rec, buildReq(&TokenSet{
		SID:           session.SID,
		IDToken:       "eyJ.expired",
		IDTokenExpiry: time.Now().Add(-time.Minute),
	}), session); ok || ts != (TokenSet{}) {
		t.Fatalf("expired token without RT = (%+v, %v), want (zero, false)", ts, ok)
	}

	// 6. Failed OIDC refresh -> false and no rotated cookies written.
	rec = httptest.NewRecorder()
	if ts, ok := s.currentOIDCTokens(context.Background(), rec, buildReq(&TokenSet{
		SID:           session.SID,
		IDToken:       "eyJ.expiring",
		IDTokenExpiry: time.Now().Add(20 * time.Second),
		RefreshToken:  "rt-revoked",
	}), session); ok || ts != (TokenSet{}) {
		t.Fatalf("failed refresh = (%+v, %v), want (zero, false)", ts, ok)
	}
	if len(rec.Result().Cookies()) != 0 {
		t.Fatalf("failed refresh unexpectedly wrote cookies: %+v", rec.Result().Cookies())
	}
}
