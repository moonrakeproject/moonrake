package auth

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/rsa"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coreos/go-oidc/v3/oidc/oidctest"

	"github.com/moonrakeproject/moonrake/packages/core/spec"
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
	if tokResp.AccessToken == "" || tokResp.RefreshToken == "" || tokResp.User != spec.AdminUser || tokResp.Method != "admin" {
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
	if me.User != spec.AdminUser || me.Method != "admin" || me.ExpiresAt.IsZero() {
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
		seenBearer, _ = spec.BearerTokenFromContext(r.Context())
		w.WriteHeader(http.StatusOK)
	})))

	// Issue an initial CLI token pair with an OIDC session + refresh token.
	initialIDToken := signIDToken("alice", now.Add(30*time.Minute))
	sess := codec.NewSession(spec.Identity{
		User:   "oidc:alice@example.com",
		Groups: []string{spec.GroupAuthenticated},
		Method: "oidc",
	}, "")
	issued, err := svc.issueCLITokens(sess, initialIDToken, now.Add(30*time.Minute), "oidc-rt-1", time.Time{})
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

func TestCLIRefreshMaxLifetime(t *testing.T) {
	svc, mux, _ := newTestCLIService(t)
	start := time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC)
	now := start
	svc.Codec.now = func() time.Time { return now }

	sess := svc.Codec.NewSession(spec.Identity{
		User:   spec.AdminUser,
		Groups: []string{spec.GroupAdmins, spec.GroupAuthenticated},
		Name:   "admin",
		Method: "admin",
	}, svc.Admin.Tag())

	issued, err := svc.issueCLITokens(sess, "", time.Time{}, "", time.Time{})
	if err != nil {
		t.Fatal(err)
	}

	openRefresh := func(raw string) cliRefreshPayload {
		t.Helper()
		var p cliRefreshPayload
		if err := svc.Codec.open(cliRefreshAAD, raw, &p); err != nil {
			t.Fatalf("open refresh token: %v", err)
		}
		return p
	}
	doRefresh := func(rt string) *httptest.ResponseRecorder {
		body, _ := json.Marshal(map[string]string{"refreshToken": rt})
		req := httptest.NewRequest(http.MethodPost, "/api/auth/cli/refresh", bytes.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		return rec
	}

	wantMaxExp := start.Add(cliRefreshMaxTTL)
	p0 := openRefresh(issued.RefreshToken)
	if !p0.Exp.Equal(start.Add(cliRefreshTTL)) || !p0.MaxExp.Equal(wantMaxExp) {
		t.Fatalf("initial refresh payload Exp=%v MaxExp=%v, want Exp=%v MaxExp=%v",
			p0.Exp, p0.MaxExp, start.Add(cliRefreshTTL), wantMaxExp)
	}

	// Sliding refresh at day 5 extends Exp to day 12 while keeping MaxExp fixed at day 30.
	currentRT := issued.RefreshToken
	for _, day := range []int{5, 11, 17, 23} {
		now = start.Add(time.Duration(day) * 24 * time.Hour)
		rec := doRefresh(currentRT)
		if rec.Code != http.StatusOK {
			t.Fatalf("refresh at day %d = %d %s, want 200", day, rec.Code, rec.Body.String())
		}
		var resp cliRefreshResponse
		if err := json.NewDecoder(rec.Body).Decode(&resp); err != nil {
			t.Fatal(err)
		}
		p := openRefresh(resp.RefreshToken)
		if !p.MaxExp.Equal(wantMaxExp) {
			t.Fatalf("day %d MaxExp = %v, want %v", day, p.MaxExp, wantMaxExp)
		}
		wantExp := now.Add(cliRefreshTTL)
		if wantExp.After(wantMaxExp) {
			wantExp = wantMaxExp
		}
		if !p.Exp.Equal(wantExp) {
			t.Fatalf("day %d Exp = %v, want %v", day, p.Exp, wantExp)
		}
		currentRT = resp.RefreshToken
	}

	// At day 25, now+7d (day 32) exceeds MaxExp (day 30), so Exp must be capped at MaxExp.
	now = start.Add(25 * 24 * time.Hour)
	rec := doRefresh(currentRT)
	if rec.Code != http.StatusOK {
		t.Fatalf("refresh at day 25 = %d %s, want 200", rec.Code, rec.Body.String())
	}
	var resp25 cliRefreshResponse
	if err := json.NewDecoder(rec.Body).Decode(&resp25); err != nil {
		t.Fatal(err)
	}
	p25 := openRefresh(resp25.RefreshToken)
	if !p25.Exp.Equal(wantMaxExp) || !p25.MaxExp.Equal(wantMaxExp) {
		t.Fatalf("day 25 refresh payload Exp=%v MaxExp=%v, want both %v", p25.Exp, p25.MaxExp, wantMaxExp)
	}
	currentRT = resp25.RefreshToken

	// At day 29 + 20h (4h before MaxExp), access token expiry is also capped at MaxExp.
	now = wantMaxExp.Add(-4 * time.Hour)
	rec = doRefresh(currentRT)
	if rec.Code != http.StatusOK {
		t.Fatalf("refresh 4h before maxExp = %d %s, want 200", rec.Code, rec.Body.String())
	}
	var respNear cliRefreshResponse
	if err := json.NewDecoder(rec.Body).Decode(&respNear); err != nil {
		t.Fatal(err)
	}
	if !respNear.ExpiresAt.Equal(wantMaxExp) {
		t.Fatalf("access ExpiresAt 4h before maxExp = %v, want %v", respNear.ExpiresAt, wantMaxExp)
	}
	currentRT = respNear.RefreshToken

	// At MaxExp (day 30), refresh must fail with 401.
	now = wantMaxExp
	if rec := doRefresh(currentRT); rec.Code != http.StatusUnauthorized {
		t.Fatalf("refresh at maxExp = %d %s, want 401", rec.Code, rec.Body.String())
	}

	// Even if a token has Exp > MaxExp, reaching MaxExp still rejects with 401.
	skewedRT, err := svc.Codec.sealRaw(cliRefreshAAD, cliRefreshPayload{
		Session: sess,
		Exp:     wantMaxExp.Add(24 * time.Hour),
		MaxExp:  wantMaxExp,
	})
	if err != nil {
		t.Fatal(err)
	}
	if rec := doRefresh(skewedRT); rec.Code != http.StatusUnauthorized {
		t.Fatalf("refresh past maxExp with longer exp = %d %s, want 401", rec.Code, rec.Body.String())
	}

	// Legacy token without MaxExp cannot slide past its original Exp.
	now = start.Add(3 * 24 * time.Hour)
	legacyExp := start.Add(cliRefreshTTL)
	legacyRT, err := svc.Codec.sealRaw(cliRefreshAAD, cliRefreshPayload{
		Session: sess,
		Exp:     legacyExp,
	})
	if err != nil {
		t.Fatal(err)
	}
	rec = doRefresh(legacyRT)
	if rec.Code != http.StatusOK {
		t.Fatalf("legacy refresh before exp = %d %s, want 200", rec.Code, rec.Body.String())
	}
	var legacyResp cliRefreshResponse
	if err := json.NewDecoder(rec.Body).Decode(&legacyResp); err != nil {
		t.Fatal(err)
	}
	pLegacy := openRefresh(legacyResp.RefreshToken)
	if !pLegacy.Exp.Equal(legacyExp) || !pLegacy.MaxExp.Equal(legacyExp) {
		t.Fatalf("legacy rotated payload Exp=%v MaxExp=%v, want both %v", pLegacy.Exp, pLegacy.MaxExp, legacyExp)
	}
	now = legacyExp
	if rec := doRefresh(legacyResp.RefreshToken); rec.Code != http.StatusUnauthorized {
		t.Fatalf("legacy refresh at original exp = %d %s, want 401", rec.Code, rec.Body.String())
	}
}

func TestCLIOIDCRefreshRequiresRefreshTokenAndProvider(t *testing.T) {
	codec := newCodec(t, false)
	oidcClient, err := NewOIDC(OIDCConfig{
		IssuerURL:   "https://idp.invalid",
		ClientID:    "moonrake-cli-test",
		RedirectURL: "http://moonrake.test/api/auth/oidc/callback",
		Claims: ClaimMapping{
			UsernameClaim:  "email",
			GroupsClaim:    "groups",
			UsernamePrefix: "oidc:",
			GroupsPrefix:   "oidc:",
		},
	}, codec)
	if err != nil {
		t.Fatal(err)
	}

	svc := &Service{Codec: codec, OIDC: oidcClient}
	mux := http.NewServeMux()
	svc.Register(mux)

	sess := codec.NewSession(spec.Identity{
		User:   "oidc:alice@example.com",
		Groups: []string{"oidc:admins", spec.GroupAuthenticated},
		Method: "oidc",
	}, "")

	// 1. OIDC CLI refresh token without an upstream OIDC refresh token fails closed with 401.
	issuedNoRT, err := svc.issueCLITokens(sess, "id-token-1", time.Now().Add(30*time.Minute), "", time.Time{})
	if err != nil {
		t.Fatal(err)
	}
	bodyNoRT, _ := json.Marshal(map[string]string{"refreshToken": issuedNoRT.RefreshToken})
	req := httptest.NewRequest(http.MethodPost, "/api/auth/cli/refresh", bytes.NewReader(bodyNoRT))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("OIDC refresh with empty oidcRT = %d %s, want 401", rec.Code, rec.Body.String())
	}

	// 2. OIDC CLI refresh when s.OIDC == nil fails closed with 401.
	issuedWithRT, err := svc.issueCLITokens(sess, "id-token-1", time.Now().Add(30*time.Minute), "oidc-rt-1", time.Time{})
	if err != nil {
		t.Fatal(err)
	}
	svc.OIDC = nil
	bodyWithRT, _ := json.Marshal(map[string]string{"refreshToken": issuedWithRT.RefreshToken})
	req2 := httptest.NewRequest(http.MethodPost, "/api/auth/cli/refresh", bytes.NewReader(bodyWithRT))
	req2.Header.Set("Content-Type", "application/json")
	rec2 := httptest.NewRecorder()
	mux.ServeHTTP(rec2, req2)
	if rec2.Code != http.StatusUnauthorized {
		t.Fatalf("OIDC refresh with nil OIDC provider = %d %s, want 401", rec2.Code, rec2.Body.String())
	}
}

func TestCLIOIDCRefreshRemapsClaimsAndRejectsSubjectMismatch(t *testing.T) {
	priv, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC().Truncate(time.Second)

	var idpURL string
	nextClaims := map[string]any{}
	nextRT := "oidc-rt-2"

	idp := &oidctest.Server{
		PublicKeys: []oidctest.PublicKey{{PublicKey: priv.Public(), KeyID: "k1", Algorithm: "RS256"}},
	}
	muxIdp := http.NewServeMux()
	muxIdp.HandleFunc("/token", func(w http.ResponseWriter, r *http.Request) {
		_ = r.ParseForm()
		if r.Form.Get("grant_type") != "refresh_token" {
			http.Error(w, "invalid grant", http.StatusBadRequest)
			return
		}
		claims := map[string]any{
			"iss": idpURL,
			"aud": "moonrake-cli-test",
			"sub": "sub-1",
			"iat": now.Unix(),
			"exp": now.Add(2 * time.Hour).Unix(),
		}
		for k, v := range nextClaims {
			claims[k] = v
		}
		raw, _ := json.Marshal(claims)
		idTok := oidctest.SignIDToken(priv, "k1", "RS256", string(raw))
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"access_token":  "at-next",
			"token_type":    "Bearer",
			"id_token":      idTok,
			"refresh_token": nextRT,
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

	doRefresh := func(rt string) *httptest.ResponseRecorder {
		body, _ := json.Marshal(map[string]string{"refreshToken": rt})
		req := httptest.NewRequest(http.MethodPost, "/api/auth/cli/refresh", bytes.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		return rec
	}

	sess := codec.NewSession(spec.Identity{
		User:   "oidc:alice@example.com",
		Groups: []string{"oidc:admins", spec.GroupAuthenticated},
		Name:   "Alice Original",
		Email:  "alice@example.com",
		Method: "oidc",
	}, "")
	issued, err := svc.issueCLITokens(sess, "initial-id-token", now.Add(30*time.Minute), "oidc-rt-1", time.Time{})
	if err != nil {
		t.Fatal(err)
	}

	// 1. Refresh updates Groups, Name, and Email from refreshed ID token claims (revoking oidc:admins).
	nextClaims = map[string]any{
		"email":          "alice@example.com",
		"email_verified": true,
		"name":           "Alice Updated",
		"groups":         []string{"viewers"},
	}
	rec := doRefresh(issued.RefreshToken)
	if rec.Code != http.StatusOK {
		t.Fatalf("refresh with updated claims = %d %s, want 200", rec.Code, rec.Body.String())
	}
	var refResp cliRefreshResponse
	if err := json.NewDecoder(rec.Body).Decode(&refResp); err != nil {
		t.Fatal(err)
	}

	meReq := httptest.NewRequest(http.MethodGet, "/api/auth/me", nil)
	meReq.Header.Set("Authorization", "Bearer "+refResp.AccessToken)
	meRec := httptest.NewRecorder()
	mux.ServeHTTP(meRec, meReq)
	if meRec.Code != http.StatusOK {
		t.Fatalf("GET /api/auth/me after refresh = %d %s, want 200", meRec.Code, meRec.Body.String())
	}
	var me meResponse
	if err := json.NewDecoder(meRec.Body).Decode(&me); err != nil {
		t.Fatal(err)
	}
	wantGroups := []string{"oidc:viewers", spec.GroupAuthenticated}
	if me.User != "oidc:alice@example.com" || me.Name != "Alice Updated" || me.Email != "alice@example.com" || !slices.Equal(me.Groups, wantGroups) {
		t.Fatalf("remapped /me = %+v, want user=oidc:alice@example.com name='Alice Updated' groups=%v", me, wantGroups)
	}

	// Rotated refresh token also carries the updated groups.
	var rotatedPayload cliRefreshPayload
	if err := codec.open(cliRefreshAAD, refResp.RefreshToken, &rotatedPayload); err != nil {
		t.Fatalf("open rotated refresh token: %v", err)
	}
	if !slices.Equal(rotatedPayload.Session.Groups, wantGroups) || rotatedPayload.Session.Name != "Alice Updated" {
		t.Fatalf("rotated refresh session = %+v, want groups=%v name='Alice Updated'", rotatedPayload.Session, wantGroups)
	}

	// 2. Refreshed ID token with a different User/subject must be rejected with 401.
	nextClaims = map[string]any{
		"email":          "bob@example.com",
		"email_verified": true,
		"name":           "Bob",
		"groups":         []string{"admins"},
	}
	if rec := doRefresh(refResp.RefreshToken); rec.Code != http.StatusUnauthorized {
		t.Fatalf("refresh with mismatched user = %d %s, want 401", rec.Code, rec.Body.String())
	}

	// 3. Refreshed ID token failing claim validation (unverified email) must be rejected with 401.
	nextClaims = map[string]any{
		"email":          "alice@example.com",
		"email_verified": false,
		"groups":         []string{"viewers"},
	}
	if rec := doRefresh(refResp.RefreshToken); rec.Code != http.StatusUnauthorized {
		t.Fatalf("refresh with unverified email = %d %s, want 401", rec.Code, rec.Body.String())
	}
}

func TestCLIBearerAuthPreservesRotatingOIDCRefreshToken(t *testing.T) {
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

	// Simulate an IdP with single-use rotating refresh tokens: each refresh token
	// can only be redeemed once and returns a newly rotated token.
	var refreshCalls atomic.Int32
	currentExpectedRT := "oidc-rt-1"
	var lastIssuedIDToken string

	idp := &oidctest.Server{
		PublicKeys: []oidctest.PublicKey{{PublicKey: priv.Public(), KeyID: "k1", Algorithm: "RS256"}},
	}
	muxIdp := http.NewServeMux()
	muxIdp.HandleFunc("/token", func(w http.ResponseWriter, r *http.Request) {
		n := refreshCalls.Add(1)
		_ = r.ParseForm()
		if r.Form.Get("grant_type") != "refresh_token" || r.Form.Get("refresh_token") != currentExpectedRT {
			http.Error(w, "invalid_grant: refresh token already used or invalid", http.StatusBadRequest)
			return
		}
		nextRT := fmt.Sprintf("oidc-rt-%d", n+1)
		currentExpectedRT = nextRT
		lastIssuedIDToken = signIDToken("alice", now.Add(2*time.Hour))
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"access_token":  fmt.Sprintf("at-%d", n+1),
			"token_type":    "Bearer",
			"id_token":      lastIssuedIDToken,
			"refresh_token": nextRT,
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

	tokenForwarding := false
	svc := &Service{
		Codec: codec,
		OIDC:  oidcClient,
		TokenForwardingActive: func(context.Context) bool {
			return tokenForwarding
		},
	}
	mux := http.NewServeMux()
	svc.Register(mux)
	var seenBearer string
	mux.Handle("GET /api/test-oidc", svc.Require(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenBearer, _ = spec.BearerTokenFromContext(r.Context())
		w.WriteHeader(http.StatusOK)
	})))

	initialIDToken := signIDToken("alice", now.Add(30*time.Minute))
	sess := codec.NewSession(spec.Identity{
		User:   "oidc:alice@example.com",
		Groups: []string{spec.GroupAuthenticated},
		Method: "oidc",
	}, "")
	issued, err := svc.issueCLITokens(sess, initialIDToken, now.Add(30*time.Minute), "oidc-rt-1", time.Time{})
	if err != nil {
		t.Fatal(err)
	}

	// 1. Access token payload must NOT embed the OIDC refresh token; only refresh token payload carries it.
	var rawAccess map[string]any
	if err := codec.open(cliTokenAAD, issued.AccessToken, &rawAccess); err != nil {
		t.Fatalf("open access token: %v", err)
	}
	if _, hasRT := rawAccess["rt"]; hasRT {
		t.Fatalf("cliTokenPayload unexpectedly embedded refresh token: %v", rawAccess)
	}
	var refreshPayload cliRefreshPayload
	if err := codec.open(cliRefreshAAD, issued.RefreshToken, &refreshPayload); err != nil {
		t.Fatalf("open refresh token: %v", err)
	}
	if refreshPayload.OIDCRefreshToken != "oidc-rt-1" {
		t.Fatalf("cliRefreshPayload.OIDCRefreshToken = %q, want oidc-rt-1", refreshPayload.OIDCRefreshToken)
	}

	// Advance past IDTokenExpiry while the 12-hour CLI access token is still valid.
	now = now.Add(45 * time.Minute)

	// 2. Without token forwarding, Require succeeds without forwarding the expired ID token
	// and does NOT call OIDC.Refresh (preserving the single-use refresh token).
	seenBearer = "sentinel"
	reqNoForward := httptest.NewRequest(http.MethodGet, "/api/test-oidc", nil)
	reqNoForward.Header.Set("Authorization", "Bearer "+issued.AccessToken)
	recNoForward := httptest.NewRecorder()
	mux.ServeHTTP(recNoForward, reqNoForward)
	if recNoForward.Code != http.StatusOK {
		t.Fatalf("expired ID token without forwarding = %d %s, want 200", recNoForward.Code, recNoForward.Body.String())
	}
	if seenBearer != "" {
		t.Fatalf("expected empty forwarded bearer token when ID token expired, got %q", seenBearer)
	}
	if got := refreshCalls.Load(); got != 0 {
		t.Fatalf("OIDC /token called %d times during Require (no forwarding), want 0", got)
	}

	// 3. With token forwarding active, Require returns 401 prompting refresh and still
	// does NOT call OIDC.Refresh.
	tokenForwarding = true
	reqForward := httptest.NewRequest(http.MethodGet, "/api/test-oidc", nil)
	reqForward.Header.Set("Authorization", "Bearer "+issued.AccessToken)
	recForward := httptest.NewRecorder()
	mux.ServeHTTP(recForward, reqForward)
	if recForward.Code != http.StatusUnauthorized {
		t.Fatalf("expired ID token with forwarding = %d %s, want 401", recForward.Code, recForward.Body.String())
	}
	if !strings.Contains(recForward.Body.String(), "refresh or log in to continue") {
		t.Fatalf("401 body = %q, want prompt to refresh or log in", recForward.Body.String())
	}
	if got := refreshCalls.Load(); got != 0 {
		t.Fatalf("OIDC /token called %d times during Require (forwarding), want 0", got)
	}

	// 4. Subsequent /api/auth/cli/refresh succeeds because oidc-rt-1 was never consumed,
	// and persists the rotated refresh token (oidc-rt-2) only in cliRefreshPayload.
	doRefresh := func(rt string) cliRefreshResponse {
		t.Helper()
		body, _ := json.Marshal(map[string]string{"refreshToken": rt})
		req := httptest.NewRequest(http.MethodPost, "/api/auth/cli/refresh", bytes.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("POST /api/auth/cli/refresh = %d %s, want 200", rec.Code, rec.Body.String())
		}
		var resp cliRefreshResponse
		if err := json.NewDecoder(rec.Body).Decode(&resp); err != nil {
			t.Fatal(err)
		}
		return resp
	}

	ref1 := doRefresh(issued.RefreshToken)
	if got := refreshCalls.Load(); got != 1 {
		t.Fatalf("OIDC /token calls after first /cli/refresh = %d, want 1", got)
	}
	var rawAccess1 map[string]any
	if err := codec.open(cliTokenAAD, ref1.AccessToken, &rawAccess1); err != nil {
		t.Fatalf("open refreshed access token: %v", err)
	}
	if _, hasRT := rawAccess1["rt"]; hasRT {
		t.Fatalf("refreshed cliTokenPayload unexpectedly embedded refresh token: %v", rawAccess1)
	}

	// Refreshed access token now succeeds in token forwarding mode with the fresh ID token.
	seenBearer = ""
	reqAfterRefresh := httptest.NewRequest(http.MethodGet, "/api/test-oidc", nil)
	reqAfterRefresh.Header.Set("Authorization", "Bearer "+ref1.AccessToken)
	recAfterRefresh := httptest.NewRecorder()
	mux.ServeHTTP(recAfterRefresh, reqAfterRefresh)
	if recAfterRefresh.Code != http.StatusOK || seenBearer != lastIssuedIDToken {
		t.Fatalf("bearer after refresh = %d, bearer match=%v", recAfterRefresh.Code, seenBearer == lastIssuedIDToken)
	}

	// 5. A second rotation via /api/auth/cli/refresh succeeds using persisted oidc-rt-2 -> oidc-rt-3.
	ref2 := doRefresh(ref1.RefreshToken)
	if got := refreshCalls.Load(); got != 2 {
		t.Fatalf("OIDC /token calls after second /cli/refresh = %d, want 2", got)
	}
	var rotatedPayload cliRefreshPayload
	if err := codec.open(cliRefreshAAD, ref2.RefreshToken, &rotatedPayload); err != nil {
		t.Fatalf("open rotated refresh token: %v", err)
	}
	if rotatedPayload.OIDCRefreshToken != "oidc-rt-3" {
		t.Fatalf("second rotated OIDCRefreshToken = %q, want oidc-rt-3", rotatedPayload.OIDCRefreshToken)
	}
}

func TestCLIDeviceStoreCapAndExpiry(t *testing.T) {
	var store cliDeviceStore
	start := time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC)
	_, challenge := makePKCE()

	var first *cliDeviceEntry
	for i := range maxPendingCLIDevices {
		entry, err := store.create(challenge, start)
		if err != nil {
			t.Fatalf("create %d: %v", i, err)
		}
		if i == 0 {
			first = entry
		}
	}

	// Exceeding maxPendingCLIDevices fails with errTooManyPendingDevices.
	if _, err := store.create(challenge, start); !errors.Is(err, errTooManyPendingDevices) {
		t.Fatalf("create at cap err = %v, want %v", err, errTooManyPendingDevices)
	}
	if len(store.byDevice) != maxPendingCLIDevices || len(store.byUser) != maxPendingCLIDevices {
		t.Fatalf("store sizes = (%d, %d), want (%d, %d)", len(store.byDevice), len(store.byUser), maxPendingCLIDevices, maxPendingCLIDevices)
	}

	// Consuming an approved entry frees a slot immediately.
	if !store.approveByUserCode(first.userCode, Session{User: "admin"}, TokenSet{}, start) {
		t.Fatal("expected approveByUserCode to succeed")
	}
	if _, found, pkceOK, approved := store.poll(first.deviceCode, challenge, start); !found || !pkceOK || !approved {
		t.Fatalf("poll approved = (%v,%v,%v), want (true,true,true)", found, pkceOK, approved)
	}
	if _, err := store.create(challenge, start); err != nil {
		t.Fatalf("create after poll freed slot: %v", err)
	}
	if _, err := store.create(challenge, start); !errors.Is(err, errTooManyPendingDevices) {
		t.Fatalf("create back at cap err = %v, want %v", err, errTooManyPendingDevices)
	}

	// Advancing past cliDeviceTTL cleans up expired entries and allows new ones.
	afterExpiry := start.Add(cliDeviceTTL)
	if _, err := store.create(challenge, afterExpiry); err != nil {
		t.Fatalf("create after TTL expiry: %v", err)
	}
	if len(store.byDevice) != 1 || len(store.byUser) != 1 {
		t.Fatalf("store sizes after expiry cleanup = (%d, %d), want (1, 1)", len(store.byDevice), len(store.byUser))
	}
}

func TestCLIStartLimiterBoundedMemory(t *testing.T) {
	var lim cliStartLimiter
	now := time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC)

	// Per-IP limit allows cliStartRateLimit requests and rejects the next.
	for i := range cliStartRateLimit {
		ok, retryAfter := lim.allow("10.0.0.1", now)
		if !ok || retryAfter != 0 {
			t.Fatalf("request %d = (%v, %v), want (true, 0)", i+1, ok, retryAfter)
		}
	}
	ok, retryAfter := lim.allow("10.0.0.1", now.Add(15*time.Second))
	if ok || retryAfter != cliStartRateWindow-15*time.Second {
		t.Fatalf("over-limit = (%v, %v), want (false, %v)", ok, retryAfter, cliStartRateWindow-15*time.Second)
	}

	// Filling up to cliStartMaxTrackedIPs caps tracked buckets and rejects new IPs within the window.
	for i := 0; i < cliStartMaxTrackedIPs-1; i++ {
		ip := fmt.Sprintf("10.1.%d.%d", (i>>8)&0xff, i&0xff)
		if allowed, _ := lim.allow(ip, now); !allowed {
			t.Fatalf("distinct IP %d (%s) unexpectedly rejected", i, ip)
		}
	}
	if len(lim.windows) != cliStartMaxTrackedIPs {
		t.Fatalf("tracked IPs = %d, want %d", len(lim.windows), cliStartMaxTrackedIPs)
	}
	if allowed, retry := lim.allow("192.0.2.1", now.Add(10*time.Second)); allowed || retry <= 0 {
		t.Fatalf("new IP beyond cliStartMaxTrackedIPs = (%v, %v), want (false, >0)", allowed, retry)
	}
	if len(lim.windows) != cliStartMaxTrackedIPs {
		t.Fatalf("tracked IPs grew past cap: %d", len(lim.windows))
	}

	// After the rate window elapses, stale entries are pruned and new IPs are admitted again.
	afterWindow := now.Add(cliStartRateWindow)
	if allowed, retry := lim.allow("192.0.2.1", afterWindow); !allowed || retry != 0 {
		t.Fatalf("new IP after window expiry = (%v, %v), want (true, 0)", allowed, retry)
	}
	if len(lim.windows) != 1 {
		t.Fatalf("tracked IPs after prune = %d, want 1", len(lim.windows))
	}
}

func TestCLIStartPostRateLimit(t *testing.T) {
	svc, mux, _ := newTestCLIService(t)
	now := time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC)
	svc.Codec.now = func() time.Time { return now }

	_, challenge := makePKCE()
	validBody, _ := json.Marshal(map[string]string{"challenge": challenge})

	doStart := func(remoteAddr string, body []byte, xff string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, "http://moonrake.test/api/auth/cli/start", bytes.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.RemoteAddr = remoteAddr
		if xff != "" {
			req.Header.Set("X-Forwarded-For", xff)
		}
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		return rec
	}

	// Exhaust per-IP limit across rotating source ports and spoofed X-Forwarded-For values.
	for i := range cliStartRateLimit {
		rec := doStart(fmt.Sprintf("10.0.0.1:%d", 10000+i), validBody, fmt.Sprintf("203.0.113.%d", i+1))
		if rec.Code != http.StatusOK {
			t.Fatalf("request %d = %d %s, want 200", i+1, rec.Code, rec.Body.String())
		}
	}

	// Next request from the same IP is rejected with 429 and Retry-After even with invalid JSON
	// (proving rate limiting runs before decoding).
	now = now.Add(10 * time.Second)
	rec := doStart("10.0.0.1:20000", []byte("{invalid-json"), "198.51.100.99")
	if rec.Code != http.StatusTooManyRequests {
		t.Fatalf("over-limit status = %d %s, want 429", rec.Code, rec.Body.String())
	}
	retryAfter, err := strconv.Atoi(rec.Header().Get("Retry-After"))
	if err != nil || retryAfter != 50 {
		t.Fatalf("Retry-After = %q (err=%v), want 50", rec.Header().Get("Retry-After"), err)
	}

	// A different client IP is unaffected.
	otherRec := doStart("10.0.0.2:30000", validBody, "")
	if otherRec.Code != http.StatusOK {
		t.Fatalf("different IP status = %d %s, want 200", otherRec.Code, otherRec.Body.String())
	}

	// Advancing past the rate window allows the original IP again.
	now = now.Add(cliStartRateWindow)
	recoveredRec := doStart("10.0.0.1:20001", validBody, "")
	if recoveredRec.Code != http.StatusOK {
		t.Fatalf("status after window reset = %d %s, want 200", recoveredRec.Code, recoveredRec.Body.String())
	}
}

func TestCLIStartPostPendingDeviceCap(t *testing.T) {
	svc, mux, _ := newTestCLIService(t)
	now := time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC)
	svc.Codec.now = func() time.Time { return now }

	_, challenge := makePKCE()
	for i := range maxPendingCLIDevices {
		if _, err := svc.cliDevices.create(challenge, now); err != nil {
			t.Fatalf("seed device %d: %v", i, err)
		}
	}

	body, _ := json.Marshal(map[string]string{"challenge": challenge})
	doStart := func(remoteAddr string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, "http://moonrake.test/api/auth/cli/start", bytes.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.RemoteAddr = remoteAddr
		rec := httptest.NewRecorder()
		mux.ServeHTTP(rec, req)
		return rec
	}

	// Fresh IP still gets HTTP 429 when global pending device capacity is full.
	rec := doStart("10.0.1.1:40000")
	if rec.Code != http.StatusTooManyRequests {
		t.Fatalf("status at global cap = %d %s, want 429", rec.Code, rec.Body.String())
	}
	if rec.Header().Get("Retry-After") == "" {
		t.Fatal("expected Retry-After header when pending device cap is reached")
	}

	// Once pending entries expire, POST /api/auth/cli/start succeeds again.
	now = now.Add(cliDeviceTTL)
	recAfter := doStart("10.0.1.2:40001")
	if recAfter.Code != http.StatusOK {
		t.Fatalf("status after expiry = %d %s, want 200", recAfter.Code, recAfter.Body.String())
	}
}
