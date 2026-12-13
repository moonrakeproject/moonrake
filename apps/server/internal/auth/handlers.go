package auth

import (
	"context"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"sync"
	"time"

	"github.com/moonrakeproject/moonrake/apps/server/internal/platform/apierr"
	"github.com/moonrakeproject/moonrake/apps/server/internal/platform/httpx"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
)

// Service serves the login endpoints and guards the rest of the API.
type Service struct {
	Codec *Codec
	// Admin is nil when the built-in admin is disabled.
	Admin     *Credentials
	AdminUser string
	// OIDC is nil when single sign-on is not configured.
	OIDC *OIDC
	// Capabilities reports what an identity may do globally, for /me.
	Capabilities func(ctx context.Context, id spec.Identity) (map[string]bool, error)
	// Features reports optional server feature flags enabled by extensions, for /me.
	Features func(ctx context.Context) map[string]bool
	// TokenForwardingActive reports whether Kubernetes token forwarding mode is
	// currently enabled. When true, OIDC sessions require a fresh ID token and
	// return 401 Unauthorized if refresh fails.
	TokenForwardingActive func(ctx context.Context) bool

	limiter         loginLimiter
	refreshFlight   tokenFlightGroup
	recentRefreshes refreshCache
	cliSpent        cliSpentCodeStore
	cliDevices      cliDeviceStore
}

type sessionExpiryContextKey struct{}

func withSessionExpiry(ctx context.Context, exp time.Time) context.Context {
	return context.WithValue(ctx, sessionExpiryContextKey{}, exp)
}

func sessionExpiryFromContext(ctx context.Context) (time.Time, bool) {
	exp, ok := ctx.Value(sessionExpiryContextKey{}).(time.Time)
	return exp, ok
}

// Register mounts the auth endpoints. Only /api/auth/me needs a session.
func (s *Service) Register(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/auth/providers", s.providers)
	mux.HandleFunc("POST /api/auth/login", s.login)
	mux.HandleFunc("POST /api/auth/logout", s.logout)
	mux.Handle("GET /api/auth/me", s.Require(http.HandlerFunc(s.me)))
	mux.HandleFunc("GET /api/auth/cli/start", s.cliStartGet)
	mux.HandleFunc("POST /api/auth/cli/start", s.cliStartPost)
	mux.HandleFunc("POST /api/auth/cli/approve", s.cliApprove)
	mux.HandleFunc("POST /api/auth/cli/token", s.cliToken)
	mux.HandleFunc("POST /api/auth/cli/refresh", s.cliRefresh)
	if s.OIDC != nil {
		mux.HandleFunc("GET /api/auth/oidc/login", s.OIDC.Login)
		mux.HandleFunc("GET /api/auth/oidc/callback", s.OIDC.Callback)
	}
}

// Require rejects requests without a valid session (cookie or CLI Bearer token)
// and puts the session's identity in the request context. The context ends when
// the session expires, which closes long-lived streams.
func (s *Service) Require(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if rawBearer, ok := parseBearerHeader(r); ok {
			tok, err := s.authenticateBearer(rawBearer)
			if err != nil {
				httpx.WriteError(w, r, apierr.Unauthorized("log in to continue"))
				return
			}
			baseCtx := withSessionExpiry(spec.WithIdentity(r.Context(), tok.Session.Identity()), tok.Session.Expiry)
			ctx, cancel := context.WithDeadline(baseCtx, tok.Session.Expiry)
			defer cancel()
			if tok.Session.Method == "oidc" {
				rawIDToken := tok.IDToken
				if rawIDToken != "" && !s.Codec.now().Before(tok.IDTokenExpiry) {
					rawIDToken = ""
					if tok.RefreshToken != "" && s.OIDC != nil {
						if refreshed, err := s.OIDC.Refresh(ctx, tok.Session.SID, tok.RefreshToken); err == nil {
							rawIDToken = refreshed.IDToken
						}
					}
				}
				if rawIDToken != "" {
					ctx = spec.WithBearerToken(ctx, rawIDToken)
				} else if s.TokenForwardingActive != nil && s.TokenForwardingActive(ctx) {
					slog.WarnContext(ctx, "cli oidc token expired in token forwarding mode", "user", tok.Session.User)
					httpx.WriteError(w, r, apierr.Unauthorized("session token expired; log in to continue"))
					return
				}
			}
			next.ServeHTTP(w, r.WithContext(ctx))
			return
		}

		session, err := s.Codec.ReadSession(r)
		if err == nil {
			err = s.validateSession(session)
		}
		if err != nil {
			httpx.WriteError(w, r, apierr.Unauthorized("log in to continue"))
			return
		}
		baseCtx := withSessionExpiry(spec.WithIdentity(r.Context(), session.Identity()), session.Expiry)
		ctx, cancel := context.WithDeadline(baseCtx, session.Expiry)
		defer cancel()
		if session.Method == "oidc" {
			rawToken, tokenErr := s.EnsureFreshToken(ctx, w, r, session)
			if tokenErr == nil && rawToken != "" {
				ctx = spec.WithBearerToken(ctx, rawToken)
			} else if tokenErr != nil {
				if s.TokenForwardingActive != nil && s.TokenForwardingActive(ctx) {
					slog.WarnContext(ctx, "oidc token refresh failed in token forwarding mode", "user", session.User, "error", tokenErr)
					httpx.WriteError(w, r, apierr.Unauthorized("session token expired; log in to continue"))
					return
				}
				if !errors.Is(tokenErr, ErrNoTokens) {
					slog.WarnContext(ctx, "oidc token unavailable", "user", session.User, "error", tokenErr)
				}
			}
		}
		next.ServeHTTP(w, r.WithContext(ctx))
	})
}

type providersResponse struct {
	Admin bool          `json:"admin"`
	OIDC  *oidcProvider `json:"oidc,omitempty"`
}

type oidcProvider struct {
	Name     string `json:"name"`
	LoginURL string `json:"loginUrl"`
}

func (s *Service) providers(w http.ResponseWriter, _ *http.Request) {
	resp := providersResponse{Admin: s.Admin != nil}
	if s.OIDC != nil {
		name := s.OIDC.cfg.DisplayName
		if name == "" {
			name = "SSO"
		}
		resp.OIDC = &oidcProvider{Name: name, LoginURL: "/api/auth/oidc/login"}
	}
	httpx.WriteJSON(w, http.StatusOK, resp)
}

type loginRequest struct {
	Username string `json:"username"`
	Password string `json:"password"`
}

type meResponse struct {
	User         string          `json:"user"`
	Name         string          `json:"name,omitempty"`
	Email        string          `json:"email,omitempty"`
	Method       string          `json:"method"`
	Groups       []string        `json:"groups"`
	ExpiresAt    time.Time       `json:"expiresAt"`
	Capabilities map[string]bool `json:"capabilities"`
	Features     map[string]bool `json:"features,omitempty"`
}

func (s *Service) login(w http.ResponseWriter, r *http.Request) {
	if s.Admin == nil {
		httpx.WriteError(w, r, apierr.NotFound("admin login is disabled"))
		return
	}
	ip := clientIP(r)
	if !s.limiter.allow(ip) {
		httpx.WriteError(w, r, &apierr.APIError{Status: http.StatusTooManyRequests, Code: apierr.CodeUnauthorized,
			Message: "too many failed logins; try again in a minute"})
		return
	}
	var req loginRequest
	if err := httpx.DecodeJSON(r, &req); err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	if !s.Admin.Verify(req.Username, req.Password) {
		s.limiter.fail(ip)
		slog.WarnContext(r.Context(), "login failed", "method", "admin", "ip", ip)
		httpx.WriteError(w, r, apierr.Unauthorized("wrong username or password"))
		return
	}
	id := spec.Identity{
		User:   spec.AdminUser,
		Groups: []string{spec.GroupAdmins, spec.GroupAuthenticated},
		Name:   s.AdminUser,
		Method: "admin",
	}
	session := s.Codec.NewSession(id, s.Admin.Tag())
	if err := s.Codec.WriteSession(w, session); err != nil {
		httpx.WriteError(w, r, apierr.Internal(err))
		return
	}
	slog.InfoContext(r.Context(), "login", "method", "admin", "ip", ip)
	httpx.WriteJSON(w, http.StatusOK, meResponse{
		User: id.User, Name: id.Name, Method: id.Method, Groups: id.Groups, ExpiresAt: session.Expiry,
	})
}

func (s *Service) logout(w http.ResponseWriter, r *http.Request) {
	s.Codec.ClearSession(w)
	s.Codec.ClearTokens(w, r)
	httpx.NoContent(w)
}

func (s *Service) me(w http.ResponseWriter, r *http.Request) {
	id, _ := spec.IdentityFromContext(r.Context())
	expiresAt, ok := sessionExpiryFromContext(r.Context())
	if !ok {
		session, _ := s.Codec.ReadSession(r)
		expiresAt = session.Expiry
	}
	caps := map[string]bool{}
	if s.Capabilities != nil {
		var err error
		if caps, err = s.Capabilities(r.Context(), id); err != nil {
			httpx.WriteError(w, r, apierr.Internal(err))
			return
		}
	}
	var features map[string]bool
	if s.Features != nil {
		features = s.Features(r.Context())
	}
	httpx.WriteJSON(w, http.StatusOK, meResponse{
		User: id.User, Name: id.Name, Email: id.Email, Method: id.Method, Groups: id.Groups,
		ExpiresAt: expiresAt, Capabilities: caps, Features: features,
	})
}

func clientIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

// loginLimiter allows ten failed admin logins per client IP per minute.
type loginLimiter struct {
	mu       sync.Mutex
	failures map[string]*window
}

type window struct {
	start time.Time
	n     int
}

const (
	maxFailures   = 10
	failureWindow = time.Minute
)

func (l *loginLimiter) allow(ip string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	w, ok := l.failures[ip]
	return !ok || time.Since(w.start) > failureWindow || w.n < maxFailures
}

func (l *loginLimiter) fail(ip string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.failures == nil {
		l.failures = map[string]*window{}
	}
	if len(l.failures) > 10000 {
		for k, w := range l.failures {
			if time.Since(w.start) > failureWindow {
				delete(l.failures, k)
			}
		}
	}
	w, ok := l.failures[ip]
	if !ok || time.Since(w.start) > failureWindow {
		l.failures[ip] = &window{start: time.Now(), n: 1}
		return
	}
	w.n++
}
