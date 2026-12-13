package auth

import (
	"context"
	"crypto/subtle"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/coreos/go-oidc/v3/oidc"
	"golang.org/x/oauth2"

	"github.com/moonrakeproject/moonrake/packages/core/spec"
)

// flowTTL is how long a login may take at the identity provider.
const flowTTL = 10 * time.Minute

// OIDCConfig configures single sign-on.
type OIDCConfig struct {
	IssuerURL    string
	ClientID     string
	ClientSecret string
	RedirectURL  string
	Scopes       []string
	// DisableOfflineScope suppresses automatically requesting the offline_access
	// scope (used to obtain refresh tokens for OIDC token forwarding).
	DisableOfflineScope bool
	// DisplayName labels the login button, e.g. "Keycloak".
	DisplayName string
	Claims      ClaimMapping
	// HTTPClient talks to the identity provider; nil uses the default.
	HTTPClient *http.Client
}

// OIDC runs the Authorization Code flow with PKCE against an OpenID
// Connect provider. Discovery happens on first use, so the backend starts
// even while the provider is unreachable.
type OIDC struct {
	cfg   OIDCConfig
	codec *Codec

	mu       sync.Mutex
	verifier *oidc.IDTokenVerifier
	oauth    oauth2.Config
}

// oidcFlow is kept in a short-lived encrypted cookie between the redirect to
// the provider and the callback.
type oidcFlow struct {
	State    string `json:"s"`
	Nonce    string `json:"n"`
	Verifier string `json:"v"`
	Redirect string `json:"r"`
}

// NewOIDC returns an OIDC login for cfg.
func NewOIDC(cfg OIDCConfig, codec *Codec) (*OIDC, error) {
	if cfg.IssuerURL == "" || cfg.ClientID == "" || cfg.RedirectURL == "" {
		return nil, fmt.Errorf("auth: OIDC needs an issuer URL, client ID and redirect URL")
	}
	if err := cfg.Claims.Validate(); err != nil {
		return nil, err
	}
	return &OIDC{cfg: cfg, codec: codec}, nil
}

func (o *OIDC) flowCookie() string { return o.codec.SessionCookie() + "_oidc" }

func (o *OIDC) context(ctx context.Context) context.Context {
	if o.cfg.HTTPClient != nil {
		return oidc.ClientContext(ctx, o.cfg.HTTPClient)
	}
	return ctx
}

func (o *OIDC) ensure(ctx context.Context) (*oidc.IDTokenVerifier, oauth2.Config, error) {
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.verifier != nil {
		return o.verifier, o.oauth, nil
	}
	provider, err := oidc.NewProvider(o.context(ctx), o.cfg.IssuerURL)
	if err != nil {
		return nil, oauth2.Config{}, fmt.Errorf("auth: OIDC discovery for %s: %w", o.cfg.IssuerURL, err)
	}
	scopes := slices.Clone(o.cfg.Scopes)
	if len(scopes) == 0 {
		scopes = []string{oidc.ScopeOpenID, "email", "profile"}
	}
	if !o.cfg.DisableOfflineScope && !slices.Contains(scopes, oidc.ScopeOfflineAccess) {
		scopes = append(scopes, oidc.ScopeOfflineAccess)
	}
	o.verifier = provider.Verifier(&oidc.Config{
		ClientID: o.cfg.ClientID,
		Now: func() time.Time {
			if o.codec != nil && o.codec.now != nil {
				return o.codec.now()
			}
			return time.Now()
		},
	})
	o.oauth = oauth2.Config{
		ClientID:     o.cfg.ClientID,
		ClientSecret: o.cfg.ClientSecret,
		RedirectURL:  o.cfg.RedirectURL,
		Endpoint:     provider.Endpoint(),
		Scopes:       scopes,
	}
	return o.verifier, o.oauth, nil
}

// Login redirects to the provider.
func (o *OIDC) Login(w http.ResponseWriter, r *http.Request) {
	_, conf, err := o.ensure(r.Context())
	if err != nil {
		slog.ErrorContext(r.Context(), "oidc login", "error", err)
		loginError(w, r, "provider_unavailable")
		return
	}
	flow := oidcFlow{
		State:    randomToken(),
		Nonce:    randomToken(),
		Verifier: oauth2.GenerateVerifier(),
		Redirect: SafeRedirect(r.URL.Query().Get("redirect")),
	}
	if err := o.codec.writeValue(w, o.flowCookie(), flow, flowTTL); err != nil {
		slog.ErrorContext(r.Context(), "oidc login", "error", err)
		loginError(w, r, "internal")
		return
	}
	http.Redirect(w, r, conf.AuthCodeURL(flow.State, oidc.Nonce(flow.Nonce), oauth2.S256ChallengeOption(flow.Verifier)), http.StatusFound)
}

// Callback completes the login and starts a session.
func (o *OIDC) Callback(w http.ResponseWriter, r *http.Request) {
	var flow oidcFlow
	err := o.codec.readValue(r, o.flowCookie(), &flow)
	o.codec.clearValue(w, o.flowCookie())
	if err != nil {
		loginError(w, r, "expired")
		return
	}
	q := r.URL.Query()
	if q.Get("error") != "" {
		slog.WarnContext(r.Context(), "oidc provider error", "error", q.Get("error"), "description", q.Get("error_description"))
		loginError(w, r, "denied")
		return
	}
	if subtle.ConstantTimeCompare([]byte(q.Get("state")), []byte(flow.State)) != 1 {
		loginError(w, r, "state")
		return
	}

	verifier, conf, err := o.ensure(r.Context())
	if err != nil {
		loginError(w, r, "provider_unavailable")
		return
	}
	ctx := o.context(r.Context())
	token, err := conf.Exchange(ctx, q.Get("code"), oauth2.VerifierOption(flow.Verifier))
	if err != nil {
		slog.WarnContext(r.Context(), "oidc code exchange", "error", err)
		loginError(w, r, "exchange")
		return
	}
	rawID, _ := token.Extra("id_token").(string)
	idToken, err := verifier.Verify(ctx, rawID)
	if err != nil {
		slog.WarnContext(r.Context(), "oidc id token", "error", err)
		loginError(w, r, "token")
		return
	}
	if subtle.ConstantTimeCompare([]byte(idToken.Nonce), []byte(flow.Nonce)) != 1 {
		loginError(w, r, "nonce")
		return
	}
	var claims map[string]any
	if err := idToken.Claims(&claims); err != nil {
		loginError(w, r, "token")
		return
	}
	id, err := o.cfg.Claims.Identity(claims)
	if err != nil {
		slog.WarnContext(r.Context(), "oidc claims", "error", err)
		loginError(w, r, "claims")
		return
	}
	session := o.codec.NewSession(id, "")
	if err := o.codec.WriteSession(w, session); err != nil {
		if err == ErrSessionTooLarge {
			loginError(w, r, "groups_too_large")
			return
		}
		loginError(w, r, "internal")
		return
	}
	tokens := TokenSet{
		SID:           session.SID,
		IDToken:       rawID,
		IDTokenExpiry: idToken.Expiry,
		RefreshToken:  token.RefreshToken,
	}
	if err := o.codec.WriteTokens(w, r, tokens, session.Expiry); err != nil {
		o.codec.ClearSession(w)
		slog.ErrorContext(r.Context(), "oidc write tokens", "error", err)
		loginError(w, r, "internal")
		return
	}
	slog.InfoContext(r.Context(), "login", "method", "oidc", "user", id.User, "groups", len(id.Groups))
	http.Redirect(w, r, flow.Redirect, http.StatusFound)
}

// Refresh exchanges refreshToken for a fresh, verified ID token (and optional
// rotated refresh token) from the OIDC provider.
func (o *OIDC) Refresh(ctx context.Context, sid, refreshToken string) (TokenSet, error) {
	ts, _, err := o.RefreshWithIdentity(ctx, sid, refreshToken)
	return ts, err
}

// RefreshWithIdentity exchanges refreshToken for a fresh, verified ID token
// (and optional rotated refresh token) from the OIDC provider and re-maps the
// refreshed ID token claims into a spec.Identity.
func (o *OIDC) RefreshWithIdentity(ctx context.Context, sid, refreshToken string) (TokenSet, spec.Identity, error) {
	if refreshToken == "" {
		return TokenSet{}, spec.Identity{}, errors.New("auth: no refresh token")
	}
	verifier, conf, err := o.ensure(ctx)
	if err != nil {
		return TokenSet{}, spec.Identity{}, err
	}
	reqCtx := o.context(ctx)
	// Force oauth2.TokenSource to use the refresh token by supplying an
	// already-expired token with no access token.
	src := conf.TokenSource(reqCtx, &oauth2.Token{
		RefreshToken: refreshToken,
		Expiry:       time.Unix(1, 0),
	})
	tok, err := src.Token()
	if err != nil {
		return TokenSet{}, spec.Identity{}, fmt.Errorf("auth: refresh token exchange: %w", err)
	}
	rawID, _ := tok.Extra("id_token").(string)
	if rawID == "" {
		return TokenSet{}, spec.Identity{}, errors.New("auth: refresh response did not include an id_token")
	}
	idToken, err := verifier.Verify(reqCtx, rawID)
	if err != nil {
		return TokenSet{}, spec.Identity{}, fmt.Errorf("auth: verify refreshed id token: %w", err)
	}
	var claims map[string]any
	if err := idToken.Claims(&claims); err != nil {
		return TokenSet{}, spec.Identity{}, fmt.Errorf("auth: decode refreshed id token claims: %w", err)
	}
	id, err := o.cfg.Claims.Identity(claims)
	if err != nil {
		return TokenSet{}, spec.Identity{}, err
	}
	nextRT := tok.RefreshToken
	if nextRT == "" {
		nextRT = refreshToken
	}
	return TokenSet{
		SID:           sid,
		IDToken:       rawID,
		IDTokenExpiry: idToken.Expiry,
		RefreshToken:  nextRT,
	}, id, nil
}

// SafeRedirect returns target if it is a path on this site, else "/".
func SafeRedirect(target string) string {
	if !strings.HasPrefix(target, "/") || strings.HasPrefix(target, "//") || strings.HasPrefix(target, `/\`) {
		return "/"
	}
	if u, err := url.Parse(target); err != nil || u.Host != "" || u.Scheme != "" {
		return "/"
	}
	return target
}

func loginError(w http.ResponseWriter, r *http.Request, code string) {
	http.Redirect(w, r, "/login?error="+url.QueryEscape(code), http.StatusFound)
}

func randomToken() string {
	return fmt.Sprintf("%x", randomBytes(16))
}
