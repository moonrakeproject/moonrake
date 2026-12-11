package auth

import (
	"bytes"
	"crypto/rand"
	"crypto/rsa"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/coreos/go-oidc/v3/oidc/oidctest"

	"github.com/moonrakeproject/moonrake/apps/backend/internal/authz"
)

func newTestCLIService(t *testing.T) (*Service, *http.ServeMux, *http.Cookie) {
	t.Helper()
	codec := newCodec(t, false)
	creds, err := NewCredentials("admin", strong)
	if err != nil {
		t.Fatal(err)
	}
	svc := &Service{Codec: codec, Admin: &creds, AdminUser: "admin"}
	mux := http.NewServeMux()
	svc.Register(mux)

	// Log in via admin login to obtain a valid browser session cookie.
	loginReq := httptest.NewRequest(http.MethodPost, "/api/auth/login", strings.NewReader(`{"username":"admin","password":"`+strong+`"}`))
	loginReq.Header.Set("Content-Type", "application/json")
	loginRec := httptest.NewRecorder()
	mux.ServeHTTP(loginRec, loginReq)
	if loginRec.Code != http.StatusOK {
		t.Fatalf("admin login = %d %s", loginRec.Code, loginRec.Body.String())
	}
	cookies := loginRec.Result().Cookies()
	if len(cookies) == 0 {
		t.Fatal("expected session cookie after login")
	}
	return svc, mux, cookies[0]
}

func makePKCE() (verifier, challenge string) {
	v := base64.RawURLEncoding.EncodeToString(randomBytes(32))
	return v, pkceS256(v)
}

func TestCLIPKCELoopbackFlowReplayAndVerifierRejection(t *testing.T) {
	svc, mux, sessionCookie := newTestCLIService(t)
	verifier, challenge := makePKCE()
	state := "state-abc-123"
	startPath := "/api/auth/cli/start?port=45678&state=" + url.QueryEscape(state) + "&challenge=" + url.QueryEscape(challenge)

	// Reject invalid port (<1024) and missing challenge.
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/auth/cli/start?port=80&state=s&challenge="+challenge, nil))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("low port = %d, want 400", rec.Code)
	}
	rec = httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/auth/cli/start?port=45678&state=s&challenge=short", nil))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("short challenge = %d, want 400", rec.Code)
	}

	// Unauthenticated GET /api/auth/cli/start redirects to /login?redirect=...
	rec = httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, startPath, nil))
	if rec.Code != http.StatusFound {
		t.Fatalf("unauthenticated start = %d, want 302", rec.Code)
	}
	loc := rec.Header().Get("Location")
	if !strings.HasPrefix(loc, "/login?redirect=") {
		t.Fatalf("redirect = %q, want /login?redirect=...", loc)
	}

	// Authenticated GET /api/auth/cli/start renders approval HTML form.
	req := httptest.NewRequest(http.MethodGet, startPath, nil)
	req.AddCookie(sessionCookie)
	rec = httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `action="/api/auth/cli/approve"`) {
		t.Fatalf("authenticated start = %d %s", rec.Code, rec.Body.String())
	}

	// Unauthenticated POST /api/auth/cli/approve is rejected.
	form := url.Values{"port": {"45678"}, "state": {state}, "challenge": {challenge}}
	unauthApprove := httptest.NewRequest(http.MethodPost, "/api/auth/cli/approve", strings.NewReader(form.Encode()))
	unauthApprove.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	rec = httptest.NewRecorder()
	mux.ServeHTTP(rec, unauthApprove)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated approve = %d, want 401", rec.Code)
	}

	// Authenticated POST /api/auth/cli/approve redirects to loopback callback.
	approveReq := httptest.NewRequest(http.MethodPost, "/api/auth/cli/approve", strings.NewReader(form.Encode()))
	approveReq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	approveReq.AddCookie(sessionCookie)
	rec = httptest.NewRecorder()
	mux.ServeHTTP(rec, approveReq)
	if rec.Code != http.StatusFound {
		t.Fatalf("approve = %d %s, want 302", rec.Code, rec.Body.String())
	}
	cbURL, err := url.Parse(rec.Header().Get("Location"))
	if err != nil {
		t.Fatalf("parse callback url: %v", err)
	}
	if cbURL.Scheme != "http" || cbURL.Host != "127.0.0.1:45678" || cbURL.Path != "/callback" {
		t.Fatalf("unexpected callback url %q", cbURL.String())
	}
	if cbURL.Query().Get("state") != state {
		t.Fatalf("callback state = %q, want %q", cbURL.Query().Get("state"), state)
	}
	code := cbURL.Query().Get("code")
	if code == "" {
		t.Fatal("callback missing code")
	}

	// Wrong PKCE verifier is rejected (and does not consume the code).
	wrongVerifier, _ := makePKCE()
	tokReq := func(body map[string]any) *httptest.ResponseRecorder {
		var buf bytes.Buffer
		_ = json.NewEncoder(&buf).Encode(body)
		r := httptest.NewRequest(http.MethodPost, "/api/auth/cli/token", &buf)
		r.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, r)
		return w
	}
	if w := tokReq(map[string]any{
		"code":        code,
		"verifier":    wrongVerifier,
		"redirectUri": "http://127.0.0.1:45678/callback",
	}); w.Code != http.StatusBadRequest {
		t.Fatalf("wrong verifier = %d %s, want 400", w.Code, w.Body.String())
	}

	// Mismatched redirectUri is rejected.
	if w := tokReq(map[string]any{
		"code":        code,
		"verifier":    verifier,
		"redirectUri": "http://127.0.0.1:9999/callback",
	}); w.Code != http.StatusBadRequest {
		t.Fatalf("wrong redirectUri = %d %s, want 400", w.Code, w.Body.String())
	}

	// Valid exchange succeeds.
	w := tokReq(map[string]any{
		"code":        code,
		"verifier":    verifier,
		"redirectUri": "http://127.0.0.1:45678/callback",
	})
	if w.Code != http.StatusOK {
		t.Fatalf("token exchange = %d %s, want 200", w.Code, w.Body.String())
	}
	var tokResp cliTokenResponse
	if err := json.NewDecoder(w.Body).Decode(&tokResp); err != nil {
		t.Fatalf("decode token response: %v", err)
	}
	if tokResp.AccessToken == "" || tokResp.RefreshToken == "" || tokResp.User != authz.AdminUser || tokResp.Method != "admin" {
		t.Fatalf("unexpected token response: %+v", tokResp)
	}

	// Replaying the exact same authorization code must be rejected.
	if w := tokReq(map[string]any{
		"code":        code,
		"verifier":    verifier,
		"redirectUri": "http://127.0.0.1:45678/callback",
	}); w.Code != http.StatusBadRequest {
		t.Fatalf("replayed code = %d %s, want 400", w.Code, w.Body.String())
	}

	// Bearer token authenticates /api/auth/me without any cookie.
	meReq := httptest.NewRequest(http.MethodGet, "/api/auth/me", nil)
	meReq.Header.Set("Authorization", "Bearer "+tokResp.AccessToken)
	meRec := httptest.NewRecorder()
	mux.ServeHTTP(meRec, meReq)
	if meRec.Code != http.StatusOK {
		t.Fatalf("GET /api/auth/me with bearer = %d %s, want 200", meRec.Code, meRec.Body.String())
	}
	var me meResponse
	if err := json.NewDecoder(meRec.Body).Decode(&me); err != nil {
		t.Fatalf("decode /me: %v", err)
	}
	if me.User != authz.AdminUser || me.Method != "admin" || me.ExpiresAt.IsZero() {
		t.Fatalf("unexpected /me response: %+v", me)
	}

	// Refresh returns a new access token & refresh token.
	refBody, _ := json.Marshal(map[string]string{"refreshToken": tokResp.RefreshToken})
	refReq := httptest.NewRequest(http.MethodPost, "/api/auth/cli/refresh", bytes.NewReader(refBody))
	refReq.Header.Set("Content-Type", "application/json")
	refRec := httptest.NewRecorder()
	mux.ServeHTTP(refRec, refReq)
	if refRec.Code != http.StatusOK {
		t.Fatalf("POST /api/auth/cli/refresh = %d %s, want 200", refRec.Code, refRec.Body.String())
	}
	var refResp cliRefreshResponse
	if err := json.NewDecoder(refRec.Body).Decode(&refResp); err != nil {
		t.Fatalf("decode refresh: %v", err)
	}
	if refResp.AccessToken == "" || refResp.RefreshToken == "" || refResp.ExpiresAt.IsZero() {
		t.Fatalf("unexpected refresh response: %+v", refResp)
	}

	// Rotating the admin password immediately invalidates CLI Bearer and refresh tokens.
	rotatedCreds, err := NewCredentials("admin", strong+"-rotated")
	if err != nil {
		t.Fatal(err)
	}
	svc.Admin = &rotatedCreds

	meReq2 := httptest.NewRequest(http.MethodGet, "/api/auth/me", nil)
	meReq2.Header.Set("Authorization", "Bearer "+refResp.AccessToken)
	meRec2 := httptest.NewRecorder()
	mux.ServeHTTP(meRec2, meReq2)
	if meRec2.Code != http.StatusUnauthorized {
		t.Fatalf("bearer after password rotation = %d, want 401", meRec2.Code)
	}

	refReq2 := httptest.NewRequest(http.MethodPost, "/api/auth/cli/refresh", bytes.NewReader(refBody))
	refReq2.Header.Set("Content-Type", "application/json")
	refRec2 := httptest.NewRecorder()
	mux.ServeHTTP(refRec2, refReq2)
	if refRec2.Code != http.StatusUnauthorized {
		t.Fatalf("refresh after password rotation = %d, want 401", refRec2.Code)
	}
}

func TestCLIDeviceCodeFlow(t *testing.T) {
	_, mux, sessionCookie := newTestCLIService(t)
	verifier, challenge := makePKCE()

	// POST /api/auth/cli/start initiates a headless device flow.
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
		t.Fatalf("decode start response: %v", err)
	}
	if started.DeviceCode == "" || started.UserCode == "" || !strings.Contains(started.VerificationURL, started.UserCode) || started.ExpiresIn <= 0 {
		t.Fatalf("unexpected start response: %+v", started)
	}

	poll := func(ver string) *httptest.ResponseRecorder {
		body, _ := json.Marshal(map[string]string{
			"deviceCode": started.DeviceCode,
			"verifier":   ver,
		})
		r := httptest.NewRequest(http.MethodPost, "/api/auth/cli/token", bytes.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, r)
		return w
	}

	// Polling before approval returns 202 authorization_pending.
	if w := poll(verifier); w.Code != http.StatusAccepted || !strings.Contains(w.Body.String(), "authorization_pending") {
		t.Fatalf("poll before approve = %d %s, want 202 authorization_pending", w.Code, w.Body.String())
	}

	// Polling with wrong verifier returns 400.
	wrongVerifier, _ := makePKCE()
	if w := poll(wrongVerifier); w.Code != http.StatusBadRequest {
		t.Fatalf("poll wrong verifier = %d %s, want 400", w.Code, w.Body.String())
	}

	// Authenticated browser approves via userCode.
	approveBody, _ := json.Marshal(map[string]string{"userCode": started.UserCode})
	approveReq := httptest.NewRequest(http.MethodPost, "/api/auth/cli/approve", bytes.NewReader(approveBody))
	approveReq.Header.Set("Content-Type", "application/json")
	approveReq.AddCookie(sessionCookie)
	approveRec := httptest.NewRecorder()
	mux.ServeHTTP(approveRec, approveReq)
	if approveRec.Code != http.StatusOK {
		t.Fatalf("approve device = %d %s, want 200", approveRec.Code, approveRec.Body.String())
	}

	// Polling after approval returns 200 with tokens.
	w := poll(verifier)
	if w.Code != http.StatusOK {
		t.Fatalf("poll after approve = %d %s, want 200", w.Code, w.Body.String())
	}
	var tokResp cliTokenResponse
	if err := json.NewDecoder(w.Body).Decode(&tokResp); err != nil || tokResp.AccessToken == "" {
		t.Fatalf("decode polled token = %+v, err=%v", tokResp, err)
	}

	// Polling again after consumption must fail (no replay).
	if w := poll(verifier); w.Code != http.StatusBadRequest {
		t.Fatalf("second poll after consume = %d %s, want 400", w.Code, w.Body.String())
	}
}

func TestCLIOIDCRefreshAndBearerTokenForwarding(t *testing.T) {
	priv, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC().Truncate(time.Second)

	var idpURL string
	signIDToken := func(sub string, exp time.Time) string {
		rawClaims, _ := json.Marshal(map[string]any{
			"iss":   idpURL,
			"sub":   sub,
			"aud":   "moonrake-cli-test",
			"exp":   exp.Unix(),
			"iat":   now.Unix(),
			"email": "alice@example.com",
		})
		return oidctest.SignIDToken(priv, "k1", "RS256", string(rawClaims))
	}

	idp := &oidctest.Server{
		PublicKeys: []oidctest.PublicKey{{PublicKey: priv.Public(), KeyID: "k1", Algorithm: "RS256"}},
	}
	var refreshedIDToken string
	muxIdp := http.NewServeMux()
	muxIdp.HandleFunc("/token", func(w http.ResponseWriter, r *http.Request) {
		_ = r.ParseForm()
		if r.Form.Get("grant_type") != "refresh_token" || r.Form.Get("refresh_token") != "oidc-rt-1" {
			http.Error(w, "invalid grant", http.StatusBadRequest)
			return
		}
		refreshedIDToken = signIDToken("alice", now.Add(2*time.Hour))
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"access_token":  "at-2",
			"token_type":    "Bearer",
			"id_token":      refreshedIDToken,
			"refresh_token": "oidc-rt-2",
			"expires_in":    7200,
		})
	})
	muxIdp.Handle("/", idp)

	idpSrv := httptest.NewServer(muxIdp)
	defer idpSrv.Close()
	idpURL = idpSrv.URL
	idp.SetIssuer(idpURL)

	codec := newCodec(t, false)
	codec.now = func() time.Time { return now }
	oidcClient, err := NewOIDC(OIDCConfig{
		IssuerURL:   idpURL,
		ClientID:    "moonrake-cli-test",
		RedirectURL: "http://moonrake.test/api/auth/oidc/callback",
		Claims: ClaimMapping{
			UsernameClaim:  "email",
			GroupsClaim:    "groups",
			UsernamePrefix: "oidc:",
			GroupsPrefix:   "oidc:",
		},
		HTTPClient: idpSrv.Client(),
	}, codec)
	if err != nil {
		t.Fatal(err)
	}

	svc := &Service{Codec: codec, OIDC: oidcClient}
	mux := http.NewServeMux()
	svc.Register(mux)
	var seenBearer string
	mux.Handle("GET /api/test-oidc", svc.Require(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenBearer, _ = authz.BearerTokenFromContext(r.Context())
		w.WriteHeader(http.StatusOK)
	})))

	// Issue an initial CLI token pair with an OIDC session + refresh token.
	initialIDToken := signIDToken("alice", now.Add(30*time.Minute))
	sess := codec.NewSession(authz.Identity{
		User:   "oidc:alice",
		Groups: []string{authz.GroupAuthenticated},
		Method: "oidc",
	}, "")
	issued, err := svc.issueCLITokens(sess, initialIDToken, now.Add(30*time.Minute), "oidc-rt-1")
	if err != nil {
		t.Fatal(err)
	}

	// Verify initial CLI Bearer token attaches the OIDC ID token onto request context.
	req := httptest.NewRequest(http.MethodGet, "/api/test-oidc", nil)
	req.Header.Set("Authorization", "Bearer "+issued.AccessToken)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || seenBearer != initialIDToken {
		t.Fatalf("initial bearer check = %d, bearer match=%v", rec.Code, seenBearer == initialIDToken)
	}

	// Refresh via /api/auth/cli/refresh and verify the new CLI token carries the refreshed OIDC ID token.
	refBody, _ := json.Marshal(map[string]string{"refreshToken": issued.RefreshToken})
	refReq := httptest.NewRequest(http.MethodPost, "/api/auth/cli/refresh", bytes.NewReader(refBody))
	refReq.Header.Set("Content-Type", "application/json")
	refRec := httptest.NewRecorder()
	mux.ServeHTTP(refRec, refReq)
	if refRec.Code != http.StatusOK {
		t.Fatalf("OIDC CLI refresh = %d %s", refRec.Code, refRec.Body.String())
	}
	var refResp cliRefreshResponse
	if err := json.NewDecoder(refRec.Body).Decode(&refResp); err != nil {
		t.Fatal(err)
	}

	seenBearer = ""
	req2 := httptest.NewRequest(http.MethodGet, "/api/test-oidc", nil)
	req2.Header.Set("Authorization", "Bearer "+refResp.AccessToken)
	rec2 := httptest.NewRecorder()
	mux.ServeHTTP(rec2, req2)
	if rec2.Code != http.StatusOK || seenBearer != refreshedIDToken || refreshedIDToken == "" {
		t.Fatalf("refreshed bearer check = %d, bearer match=%v", rec2.Code, seenBearer == refreshedIDToken)
	}
}
