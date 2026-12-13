package auth

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"fmt"
	"html/template"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/moonrakeproject/moonrake/apps/server/internal/platform/apierr"
	"github.com/moonrakeproject/moonrake/apps/server/internal/platform/httpx"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
)

const (
	cliCodeAAD    = "cli_code"
	cliTokenAAD   = "cli_token"
	cliRefreshAAD = "cli_refresh"

	cliCodeTTL            = 2 * time.Minute
	cliTokenTTL           = 12 * time.Hour
	cliRefreshTTL         = 7 * 24 * time.Hour
	cliRefreshMaxTTL      = 30 * 24 * time.Hour
	cliDeviceTTL          = 10 * time.Minute
	cliDevicePollInterval = 2

	maxPendingCLIDevices  = 1024
	cliStartRateLimit     = 20
	cliStartRateWindow    = time.Minute
	cliStartMaxTrackedIPs = 4096

	cliMinPort = 1024
	cliMaxPort = 65535
)

var errTooManyPendingDevices = errors.New("auth: too many pending device authorizations")

const userCodeAlphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"

type cliCodePayload struct {
	ID            string        `json:"id"`
	Identity      spec.Identity `json:"identity"`
	PasswordTag   string        `json:"pt,omitempty"`
	SID           string        `json:"sid,omitempty"`
	BearerToken   string        `json:"bt,omitempty"`
	IDTokenExpiry time.Time     `json:"ite,omitempty"`
	RefreshToken  string        `json:"rt,omitempty"`
	Challenge     string        `json:"ch"`
	RedirectURI   string        `json:"ru,omitempty"`
	Exp           time.Time     `json:"exp"`
}

type cliTokenPayload struct {
	Session       Session   `json:"s"`
	IDToken       string    `json:"id,omitempty"`
	IDTokenExpiry time.Time `json:"ite,omitempty"`
}

type cliRefreshPayload struct {
	Session          Session   `json:"s"`
	OIDCRefreshToken string    `json:"ort,omitempty"`
	Exp              time.Time `json:"exp"`
	MaxExp           time.Time `json:"maxExp,omitempty"`
}

type cliStartPostRequest struct {
	Challenge string `json:"challenge"`
	State     string `json:"state,omitempty"`
}

type cliStartPostResponse struct {
	DeviceCode      string `json:"deviceCode"`
	UserCode        string `json:"userCode"`
	VerificationURL string `json:"verificationUrl"`
	ExpiresIn       int    `json:"expiresIn"`
	Interval        int    `json:"interval"`
}

type cliApproveRequest struct {
	Port      int    `json:"port,omitempty"`
	State     string `json:"state,omitempty"`
	Challenge string `json:"challenge,omitempty"`
	UserCode  string `json:"userCode,omitempty"`
}

type cliTokenRequest struct {
	Code        string `json:"code,omitempty"`
	DeviceCode  string `json:"deviceCode,omitempty"`
	Verifier    string `json:"verifier"`
	RedirectURI string `json:"redirectUri,omitempty"`
}

type cliTokenResponse struct {
	AccessToken  string    `json:"accessToken"`
	RefreshToken string    `json:"refreshToken,omitempty"`
	ExpiresAt    time.Time `json:"expiresAt"`
	User         string    `json:"user"`
	Method       string    `json:"method"`
}

type cliRefreshRequest struct {
	RefreshToken string `json:"refreshToken"`
}

type cliRefreshResponse struct {
	AccessToken  string    `json:"accessToken"`
	RefreshToken string    `json:"refreshToken,omitempty"`
	ExpiresAt    time.Time `json:"expiresAt"`
}

type cliDeviceEntry struct {
	deviceCode    string
	userCode      string
	challenge     string
	expiresAt     time.Time
	approved      bool
	session       Session
	idToken       string
	idTokenExpiry time.Time
	refreshToken  string
}

type cliDeviceStore struct {
	mu       sync.Mutex
	byDevice map[string]*cliDeviceEntry
	byUser   map[string]string // normalized userCode -> deviceCode
}

func (d *cliDeviceStore) cleanupLocked(now time.Time) {
	for dc, entry := range d.byDevice {
		if !now.Before(entry.expiresAt) {
			delete(d.byDevice, dc)
			delete(d.byUser, entry.userCode)
		}
	}
}

func (d *cliDeviceStore) create(challenge string, now time.Time) (*cliDeviceEntry, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.byDevice == nil {
		d.byDevice = make(map[string]*cliDeviceEntry)
		d.byUser = make(map[string]string)
	}
	d.cleanupLocked(now)
	if len(d.byDevice) >= maxPendingCLIDevices {
		return nil, errTooManyPendingDevices
	}

	dc := base64.RawURLEncoding.EncodeToString(randomBytes(32))
	var uc string
	for range 8 {
		candidate, err := generateUserCode()
		if err != nil {
			return nil, err
		}
		if _, exists := d.byUser[candidate]; !exists {
			uc = candidate
			break
		}
	}
	if uc == "" {
		return nil, errors.New("auth: failed to allocate unique device user code")
	}

	entry := &cliDeviceEntry{
		deviceCode: dc,
		userCode:   uc,
		challenge:  challenge,
		expiresAt:  now.Add(cliDeviceTTL),
	}
	d.byDevice[dc] = entry
	d.byUser[uc] = dc
	return entry, nil
}

func (d *cliDeviceStore) hasUserCode(userCode string, now time.Time) bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.cleanupLocked(now)
	_, ok := d.byUser[normalizeUserCode(userCode)]
	return ok
}

func (d *cliDeviceStore) approveByUserCode(userCode string, session Session, ts TokenSet, now time.Time) bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.cleanupLocked(now)
	norm := normalizeUserCode(userCode)
	dc, ok := d.byUser[norm]
	if !ok {
		return false
	}
	entry, ok := d.byDevice[dc]
	if !ok || !now.Before(entry.expiresAt) {
		delete(d.byUser, norm)
		delete(d.byDevice, dc)
		return false
	}
	entry.approved = true
	entry.session = session
	entry.idToken = ts.IDToken
	entry.idTokenExpiry = ts.IDTokenExpiry
	entry.refreshToken = ts.RefreshToken
	return true
}

// poll checks a deviceCode against computedChallenge. If approved, it removes
// and returns the entry so a device code can only be exchanged once.
func (d *cliDeviceStore) poll(deviceCode, computedChallenge string, now time.Time) (entry *cliDeviceEntry, found, pkceOK, approved bool) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.cleanupLocked(now)
	e, ok := d.byDevice[deviceCode]
	if !ok || !now.Before(e.expiresAt) {
		return nil, false, false, false
	}
	if subtle.ConstantTimeCompare([]byte(computedChallenge), []byte(e.challenge)) != 1 {
		return nil, true, false, false
	}
	if !e.approved {
		return nil, true, true, false
	}
	delete(d.byDevice, deviceCode)
	delete(d.byUser, e.userCode)
	copied := *e
	return &copied, true, true, true
}

type cliSpentCodeStore struct {
	mu      sync.Mutex
	entries map[string]time.Time
}

// markSpent returns true if id was newly recorded and false if it was already spent.
func (c *cliSpentCodeStore) markSpent(id string, exp, now time.Time) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.entries == nil {
		c.entries = make(map[string]time.Time)
	}
	for k, e := range c.entries {
		if !now.Before(e) {
			delete(c.entries, k)
		}
	}
	if existingExp, exists := c.entries[id]; exists && now.Before(existingExp) {
		return false
	}
	c.entries[id] = exp
	return true
}

var cliApprovePageTmpl = template.Must(template.New("cli-approve").Parse(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Authorize Moonrake CLI</title>
<style>
body{font-family:system-ui,-apple-system,sans-serif;max-width:460px;margin:4rem auto;padding:0 1.25rem;color:#111;line-height:1.5}
.card{border:1px solid #e5e7eb;border-radius:10px;padding:1.5rem;background:#fff}
h1{font-size:1.25rem;margin:0 0 .75rem}
p{margin:.5rem 0;color:#374151}
code{background:#f3f4f6;padding:.15rem .35rem;border-radius:4px;font-size:.9em}
button{margin-top:1rem;background:#111827;color:#fff;border:0;border-radius:6px;padding:.6rem 1.1rem;font-size:.95rem;cursor:pointer}
</style>
</head>
<body>
<div class="card">
<h1>Authorize Moonrake CLI</h1>
<p>Signed in as <code>{{.User}}</code>.</p>
{{if .UserCode}}
<p>Approve CLI login for verification code <code>{{.UserCode}}</code>?</p>
<form method="POST" action="/api/auth/cli/approve">
<input type="hidden" name="userCode" value="{{.UserCode}}">
<button type="submit">Approve CLI Access</button>
</form>
{{else}}
<p>Approve CLI login and redirect to <code>http://127.0.0.1:{{.Port}}/callback</code>?</p>
<form method="POST" action="/api/auth/cli/approve">
<input type="hidden" name="port" value="{{.Port}}">
<input type="hidden" name="state" value="{{.State}}">
<input type="hidden" name="challenge" value="{{.Challenge}}">
<button type="submit">Approve CLI Access</button>
</form>
{{end}}
</div>
</body>
</html>`))

var cliApprovedDonePageTmpl = template.Must(template.New("cli-approved").Parse(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Moonrake CLI Authorized</title>
<style>
body{font-family:system-ui,-apple-system,sans-serif;max-width:460px;margin:4rem auto;padding:0 1.25rem;color:#111;line-height:1.5}
.card{border:1px solid #e5e7eb;border-radius:10px;padding:1.5rem;background:#fff}
h1{font-size:1.25rem;margin:0 0 .75rem}
p{margin:.5rem 0;color:#374151}
</style>
</head>
<body>
<div class="card">
<h1>CLI Authorized</h1>
<p>Your Moonrake CLI session has been approved as {{.User}}. You may close this window and return to your terminal.</p>
</div>
</body>
</html>`))

type cliApprovePageData struct {
	User      string
	Port      int
	State     string
	Challenge string
	UserCode  string
}

func (s *Service) cliStartGet(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	userCode := strings.TrimSpace(q.Get("userCode"))

	var page cliApprovePageData
	if userCode != "" {
		norm := normalizeUserCode(userCode)
		if !s.cliDevices.hasUserCode(norm, s.Codec.now()) {
			httpx.WriteError(w, r, apierr.BadRequest("invalid or expired verification code"))
			return
		}
		page.UserCode = norm
	} else {
		port, err := parseCLIPort(q.Get("port"))
		if err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		challenge := strings.TrimSpace(q.Get("challenge"))
		if !isValidPKCEChallenge(challenge) {
			httpx.WriteError(w, r, apierr.BadRequest("invalid or missing PKCE challenge"))
			return
		}
		state := strings.TrimSpace(q.Get("state"))
		if state == "" || len(state) > 256 {
			httpx.WriteError(w, r, apierr.BadRequest("invalid or missing state"))
			return
		}
		page.Port = port
		page.State = state
		page.Challenge = challenge
	}

	session, err := s.readBrowserSession(r)
	if err != nil {
		target := "/login?redirect=" + url.QueryEscape(r.URL.RequestURI())
		http.Redirect(w, r, target, http.StatusFound)
		return
	}

	page.User = session.User
	var buf bytes.Buffer
	if err := cliApprovePageTmpl.Execute(&buf, page); err != nil {
		httpx.WriteError(w, r, apierr.Internal(err))
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(buf.Bytes())
}

// cliStartLimiter enforces a per-IP fixed-window rate limit for
// POST /api/auth/cli/start while bounding tracked IPs in memory.
type cliStartLimiter struct {
	mu          sync.Mutex
	windows     map[string]*window
	lastCleanup time.Time
}

func (l *cliStartLimiter) pruneLocked(now time.Time) {
	for ip, w := range l.windows {
		if !now.Before(w.start.Add(cliStartRateWindow)) {
			delete(l.windows, ip)
		}
	}
	l.lastCleanup = now
}

func (l *cliStartLimiter) allow(ip string, now time.Time) (bool, time.Duration) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.windows == nil {
		l.windows = make(map[string]*window)
		l.lastCleanup = now
	} else if l.lastCleanup.IsZero() || !now.Before(l.lastCleanup.Add(cliStartRateWindow)) {
		l.pruneLocked(now)
	}

	if w, ok := l.windows[ip]; ok {
		if !now.Before(w.start.Add(cliStartRateWindow)) {
			w.start = now
			w.n = 1
			return true, 0
		}
		if w.n >= cliStartRateLimit {
			return false, w.start.Add(cliStartRateWindow).Sub(now)
		}
		w.n++
		return true, 0
	}

	if len(l.windows) >= cliStartMaxTrackedIPs {
		l.pruneLocked(now)
		if len(l.windows) >= cliStartMaxTrackedIPs {
			return false, cliStartRateWindow
		}
	}
	l.windows[ip] = &window{start: now, n: 1}
	return true, 0
}

func setRetryAfter(w http.ResponseWriter, d time.Duration) {
	secs := int((d + time.Second - 1) / time.Second)
	if secs < 1 {
		secs = 1
	}
	w.Header().Set("Retry-After", strconv.Itoa(secs))
}

func (s *Service) cliStartPost(w http.ResponseWriter, r *http.Request) {
	now := s.Codec.now()
	if ok, retryAfter := s.cliStartLimiter.allow(clientIP(r), now); !ok {
		setRetryAfter(w, retryAfter)
		httpx.WriteError(w, r, apierr.TooManyRequests("too many CLI login attempts; try again shortly"))
		return
	}
	var req cliStartPostRequest
	if err := httpx.DecodeJSON(r, &req); err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	challenge := strings.TrimSpace(req.Challenge)
	if !isValidPKCEChallenge(challenge) {
		httpx.WriteError(w, r, apierr.BadRequest("invalid or missing PKCE challenge"))
		return
	}
	entry, err := s.cliDevices.create(challenge, now)
	if err != nil {
		if errors.Is(err, errTooManyPendingDevices) {
			setRetryAfter(w, cliStartRateWindow)
			httpx.WriteError(w, r, apierr.TooManyRequests("too many pending CLI login requests; try again later"))
			return
		}
		httpx.WriteError(w, r, apierr.Internal(err))
		return
	}

	path := "/api/auth/cli/start?userCode=" + url.QueryEscape(entry.userCode)
	verificationURL := path
	if r.Host != "" {
		scheme := "http"
		if r.TLS != nil || strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https") || s.Codec.secure {
			scheme = "https"
		}
		verificationURL = scheme + "://" + r.Host + path
	}

	w.Header().Set("Cache-Control", "no-store")
	httpx.WriteJSON(w, http.StatusOK, cliStartPostResponse{
		DeviceCode:      entry.deviceCode,
		UserCode:        entry.userCode,
		VerificationURL: verificationURL,
		ExpiresIn:       int(cliDeviceTTL.Seconds()),
		Interval:        cliDevicePollInterval,
	})
}

func (s *Service) cliApprove(w http.ResponseWriter, r *http.Request) {
	session, err := s.readBrowserSession(r)
	if err != nil {
		httpx.WriteError(w, r, apierr.Unauthorized("log in to continue"))
		return
	}

	var (
		req    cliApproveRequest
		isJSON bool
	)
	ct := strings.ToLower(strings.TrimSpace(r.Header.Get("Content-Type")))
	if strings.HasPrefix(ct, "application/json") {
		isJSON = true
		if err := httpx.DecodeJSON(r, &req); err != nil {
			httpx.WriteError(w, r, err)
			return
		}
	} else {
		if err := r.ParseForm(); err != nil {
			httpx.WriteError(w, r, apierr.BadRequest("invalid form submission"))
			return
		}
		req.UserCode = strings.TrimSpace(r.FormValue("userCode"))
		req.State = strings.TrimSpace(r.FormValue("state"))
		req.Challenge = strings.TrimSpace(r.FormValue("challenge"))
		if rawPort := strings.TrimSpace(r.FormValue("port")); rawPort != "" {
			p, err := parseCLIPort(rawPort)
			if err != nil {
				httpx.WriteError(w, r, err)
				return
			}
			req.Port = p
		}
	}

	var oidcTokens TokenSet
	if session.Method == "oidc" {
		if ts, ok := s.currentOIDCTokens(r.Context(), w, r, session); ok {
			oidcTokens = ts
		}
	}

	if req.UserCode != "" {
		if !s.cliDevices.approveByUserCode(req.UserCode, session, oidcTokens, s.Codec.now()) {
			httpx.WriteError(w, r, apierr.BadRequest("invalid or expired verification code"))
			return
		}
		if isJSON {
			httpx.WriteJSON(w, http.StatusOK, map[string]any{"approved": true, "user": session.User})
			return
		}
		var buf bytes.Buffer
		if err := cliApprovedDonePageTmpl.Execute(&buf, struct{ User string }{User: session.User}); err != nil {
			httpx.WriteError(w, r, apierr.Internal(err))
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(buf.Bytes())
		return
	}

	if req.Port < cliMinPort || req.Port > cliMaxPort {
		httpx.WriteError(w, r, apierr.BadRequest("port must be between 1024 and 65535"))
		return
	}
	req.Challenge = strings.TrimSpace(req.Challenge)
	if !isValidPKCEChallenge(req.Challenge) {
		httpx.WriteError(w, r, apierr.BadRequest("invalid or missing PKCE challenge"))
		return
	}
	req.State = strings.TrimSpace(req.State)
	if req.State == "" || len(req.State) > 256 {
		httpx.WriteError(w, r, apierr.BadRequest("invalid or missing state"))
		return
	}

	redirectURI := fmt.Sprintf("http://127.0.0.1:%d/callback", req.Port)
	now := s.Codec.now()
	payload := cliCodePayload{
		ID:            randomToken(),
		Identity:      session.Identity(),
		PasswordTag:   session.PasswordTag,
		SID:           session.SID,
		BearerToken:   oidcTokens.IDToken,
		IDTokenExpiry: oidcTokens.IDTokenExpiry,
		RefreshToken:  oidcTokens.RefreshToken,
		Challenge:     req.Challenge,
		RedirectURI:   redirectURI,
		Exp:           now.Add(cliCodeTTL),
	}
	code, err := s.Codec.sealRaw(cliCodeAAD, payload)
	if err != nil {
		httpx.WriteError(w, r, apierr.Internal(err))
		return
	}

	target := fmt.Sprintf("%s?code=%s&state=%s", redirectURI, url.QueryEscape(code), url.QueryEscape(req.State))
	w.Header().Set("Cache-Control", "no-store")
	http.Redirect(w, r, target, http.StatusFound)
}

func (s *Service) cliToken(w http.ResponseWriter, r *http.Request) {
	var req cliTokenRequest
	if err := httpx.DecodeJSON(r, &req); err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	verifier := strings.TrimSpace(req.Verifier)
	if len(verifier) < 43 || len(verifier) > 128 {
		httpx.WriteError(w, r, apierr.BadRequest("invalid PKCE verifier"))
		return
	}
	computedChallenge := pkceS256(verifier)
	now := s.Codec.now()

	if deviceCode := strings.TrimSpace(req.DeviceCode); deviceCode != "" {
		entry, found, pkceOK, approved := s.cliDevices.poll(deviceCode, computedChallenge, now)
		if !found {
			httpx.WriteError(w, r, apierr.BadRequest("invalid or expired device code"))
			return
		}
		if !pkceOK {
			httpx.WriteError(w, r, apierr.BadRequest("invalid PKCE verifier"))
			return
		}
		if !approved {
			w.Header().Set("Cache-Control", "no-store")
			httpx.WriteJSON(w, http.StatusAccepted, map[string]string{
				"code":    "authorization_pending",
				"message": "authorization_pending",
			})
			return
		}
		resp, err := s.issueCLITokens(entry.session, entry.idToken, entry.idTokenExpiry, entry.refreshToken, time.Time{})
		if err != nil {
			httpx.WriteError(w, r, apierr.Internal(err))
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		httpx.WriteJSON(w, http.StatusOK, resp)
		return
	}

	code := strings.TrimSpace(req.Code)
	if code == "" {
		httpx.WriteError(w, r, apierr.BadRequest("code or deviceCode is required"))
		return
	}

	var payload cliCodePayload
	if err := s.Codec.open(cliCodeAAD, code, &payload); err != nil {
		httpx.WriteError(w, r, apierr.BadRequest("invalid authorization code"))
		return
	}
	if !now.Before(payload.Exp) {
		httpx.WriteError(w, r, apierr.BadRequest("authorization code expired"))
		return
	}
	if req.RedirectURI != "" && payload.RedirectURI != "" && req.RedirectURI != payload.RedirectURI {
		httpx.WriteError(w, r, apierr.BadRequest("redirectUri mismatch"))
		return
	}
	if subtle.ConstantTimeCompare([]byte(computedChallenge), []byte(payload.Challenge)) != 1 {
		httpx.WriteError(w, r, apierr.BadRequest("invalid PKCE verifier"))
		return
	}
	if payload.ID == "" || !s.cliSpent.markSpent(payload.ID, payload.Exp, now) {
		httpx.WriteError(w, r, apierr.BadRequest("authorization code already used"))
		return
	}

	session := Session{
		SID:         payload.SID,
		User:        payload.Identity.User,
		Groups:      payload.Identity.Groups,
		Name:        payload.Identity.Name,
		Email:       payload.Identity.Email,
		Method:      payload.Identity.Method,
		IssuedAt:    now,
		Expiry:      now.Add(cliTokenTTL),
		PasswordTag: payload.PasswordTag,
	}
	if err := s.validateSession(session); err != nil {
		httpx.WriteError(w, r, apierr.Unauthorized("session is no longer valid"))
		return
	}

	resp, err := s.issueCLITokens(session, payload.BearerToken, payload.IDTokenExpiry, payload.RefreshToken, time.Time{})
	if err != nil {
		httpx.WriteError(w, r, apierr.Internal(err))
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	httpx.WriteJSON(w, http.StatusOK, resp)
}

func (s *Service) cliRefresh(w http.ResponseWriter, r *http.Request) {
	var req cliRefreshRequest
	if err := httpx.DecodeJSON(r, &req); err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	rawRefresh := strings.TrimSpace(req.RefreshToken)
	if rawRefresh == "" {
		httpx.WriteError(w, r, apierr.BadRequest("refreshToken is required"))
		return
	}

	var payload cliRefreshPayload
	if err := s.Codec.open(cliRefreshAAD, rawRefresh, &payload); err != nil {
		httpx.WriteError(w, r, apierr.Unauthorized("invalid refresh token"))
		return
	}
	now := s.Codec.now()
	if !now.Before(payload.Exp) {
		httpx.WriteError(w, r, apierr.Unauthorized("refresh token expired"))
		return
	}
	maxExp := payload.MaxExp
	if maxExp.IsZero() {
		maxExp = payload.Exp
	}
	if !now.Before(maxExp) {
		httpx.WriteError(w, r, apierr.Unauthorized("refresh token expired"))
		return
	}

	// Re-validate auth method and admin password tag against current config.
	checkSession := payload.Session
	checkSession.IssuedAt = now
	checkSession.Expiry = now.Add(cliTokenTTL)
	if err := s.validateSession(checkSession); err != nil {
		httpx.WriteError(w, r, apierr.Unauthorized("session is no longer valid"))
		return
	}

	var (
		idToken       string
		idTokenExpiry time.Time
		oidcRT        = payload.OIDCRefreshToken
	)
	if checkSession.Method == "oidc" {
		if oidcRT == "" || s.OIDC == nil {
			httpx.WriteError(w, r, apierr.Unauthorized("OIDC session cannot be refreshed; log in again"))
			return
		}
		ts, refreshedID, err := s.OIDC.RefreshWithIdentity(r.Context(), checkSession.SID, oidcRT)
		if err != nil || refreshedID.User != checkSession.User {
			httpx.WriteError(w, r, apierr.Unauthorized("failed to refresh OIDC token"))
			return
		}
		checkSession.Groups = refreshedID.Groups
		checkSession.Name = refreshedID.Name
		checkSession.Email = refreshedID.Email
		idToken = ts.IDToken
		idTokenExpiry = ts.IDTokenExpiry
		oidcRT = ts.RefreshToken
	}

	resp, err := s.issueCLITokens(checkSession, idToken, idTokenExpiry, oidcRT, maxExp)
	if err != nil {
		httpx.WriteError(w, r, apierr.Internal(err))
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	httpx.WriteJSON(w, http.StatusOK, cliRefreshResponse{
		AccessToken:  resp.AccessToken,
		RefreshToken: resp.RefreshToken,
		ExpiresAt:    resp.ExpiresAt,
	})
}

func (s *Service) issueCLITokens(session Session, idToken string, idTokenExpiry time.Time, oidcRefreshToken string, maxExp time.Time) (cliTokenResponse, error) {
	now := s.Codec.now()
	if maxExp.IsZero() {
		maxExp = now.Add(cliRefreshMaxTTL)
	}
	cliSess := session
	cliSess.IssuedAt = now
	cliSess.Expiry = now.Add(cliTokenTTL)
	if cliSess.Expiry.After(maxExp) {
		cliSess.Expiry = maxExp
	}

	accessPayload := cliTokenPayload{
		Session:       cliSess,
		IDToken:       idToken,
		IDTokenExpiry: idTokenExpiry,
	}
	accessToken, err := s.Codec.sealRaw(cliTokenAAD, accessPayload)
	if err != nil {
		return cliTokenResponse{}, err
	}

	refreshExp := now.Add(cliRefreshTTL)
	if refreshExp.After(maxExp) {
		refreshExp = maxExp
	}
	refreshPayload := cliRefreshPayload{
		Session:          cliSess,
		OIDCRefreshToken: oidcRefreshToken,
		Exp:              refreshExp,
		MaxExp:           maxExp,
	}
	refreshToken, err := s.Codec.sealRaw(cliRefreshAAD, refreshPayload)
	if err != nil {
		return cliTokenResponse{}, err
	}

	return cliTokenResponse{
		AccessToken:  accessToken,
		RefreshToken: refreshToken,
		ExpiresAt:    cliSess.Expiry,
		User:         cliSess.User,
		Method:       cliSess.Method,
	}, nil
}

func (s *Service) readBrowserSession(r *http.Request) (Session, error) {
	session, err := s.Codec.ReadSession(r)
	if err != nil {
		return Session{}, err
	}
	if err := s.validateSession(session); err != nil {
		return Session{}, err
	}
	return session, nil
}

func (s *Service) validateSession(session Session) error {
	if !s.Codec.now().Before(session.Expiry) {
		return ErrSessionExpired
	}
	if session.Method == "admin" && (s.Admin == nil || session.PasswordTag != s.Admin.Tag()) {
		return ErrInvalidSession
	}
	if session.Method == "oidc" && s.OIDC == nil {
		return ErrInvalidSession
	}
	return nil
}

func (s *Service) authenticateBearer(rawToken string) (cliTokenPayload, error) {
	if rawToken == "" {
		return cliTokenPayload{}, ErrInvalidSession
	}
	var payload cliTokenPayload
	if err := s.Codec.open(cliTokenAAD, rawToken, &payload); err != nil {
		return cliTokenPayload{}, ErrInvalidSession
	}
	if err := s.validateSession(payload.Session); err != nil {
		return cliTokenPayload{}, err
	}
	return payload, nil
}

func (s *Service) currentOIDCTokens(ctx context.Context, w http.ResponseWriter, r *http.Request, session Session) (TokenSet, bool) {
	ts, err := s.Codec.ReadTokens(r)
	if err != nil {
		return TokenSet{}, false
	}
	if session.SID != "" && ts.SID != session.SID {
		return TokenSet{}, false
	}
	now := s.Codec.now()
	if ts.IDTokenExpiry.Sub(now) <= tokenRefreshWindow && ts.RefreshToken != "" && s.OIDC != nil {
		if refreshed, err := s.OIDC.Refresh(ctx, session.SID, ts.RefreshToken); err == nil {
			_ = s.Codec.WriteTokens(w, r, refreshed, session.Expiry)
			return refreshed, true
		}
	}
	return ts, true
}

func parseBearerHeader(r *http.Request) (string, bool) {
	authzHeader := strings.TrimSpace(r.Header.Get("Authorization"))
	if authzHeader == "" {
		return "", false
	}
	scheme, token, ok := strings.Cut(authzHeader, " ")
	if !ok || !strings.EqualFold(scheme, "Bearer") {
		return "", false
	}
	return strings.TrimSpace(token), true
}

func parseCLIPort(raw string) (int, error) {
	port, err := strconv.Atoi(strings.TrimSpace(raw))
	if err != nil || port < cliMinPort || port > cliMaxPort {
		return 0, apierr.BadRequest("port must be an integer between 1024 and 65535")
	}
	return port, nil
}

func pkceS256(verifier string) string {
	sum := sha256.Sum256([]byte(verifier))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

func isValidPKCEChallenge(ch string) bool {
	if len(ch) < 43 || len(ch) > 128 {
		return false
	}
	for i := 0; i < len(ch); i++ {
		c := ch[i]
		ok := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_'
		if !ok {
			return false
		}
	}
	return true
}

func normalizeUserCode(raw string) string {
	return strings.ToUpper(strings.TrimSpace(raw))
}

func generateUserCode() (string, error) {
	var buf [8]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return "", err
	}
	chars := make([]byte, 9)
	for i := 0; i < 4; i++ {
		chars[i] = userCodeAlphabet[int(buf[i])%len(userCodeAlphabet)]
	}
	chars[4] = '-'
	for i := 4; i < 8; i++ {
		chars[i+1] = userCodeAlphabet[int(buf[i])%len(userCodeAlphabet)]
	}
	return string(chars), nil
}
