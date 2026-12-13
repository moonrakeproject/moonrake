package auth

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	// maxTokenChunkSize keeps every chunked token cookie well below the 4 KB
	// per-cookie browser limit once name and attributes are added.
	maxTokenChunkSize = 3500
	// maxTokenChunks bounds the number of token cookie chunks accepted.
	maxTokenChunks = 16
	// tokenRefreshWindow triggers a transparent refresh when an ID token has
	// less than this much lifetime remaining.
	tokenRefreshWindow = 60 * time.Second
	// refreshTimeout bounds outbound refresh calls to the OIDC provider.
	refreshTimeout = 15 * time.Second
	// refreshGraceTTL caches a just-refreshed TokenSet briefly so concurrent
	// requests that arrived with the pre-rotation cookie (before Set-Cookie
	// reached the browser) do not re-spend a single-use refresh token.
	refreshGraceTTL = 15 * time.Second
)

// Errors returned while reading or refreshing OIDC token cookies.
var (
	ErrNoTokens           = errors.New("auth: no OIDC token cookies")
	ErrInvalidTokens      = errors.New("auth: invalid OIDC token cookies")
	ErrTokenTooLarge      = errors.New("auth: OIDC token payload too large for cookies")
	ErrTokenExpired       = errors.New("auth: OIDC ID token expired")
	ErrTokenRefreshFailed = errors.New("auth: OIDC token refresh failed")
)

// TokenSet is the encrypted payload stored in the chunked OIDC token cookies.
type TokenSet struct {
	SID           string    `json:"sid"`
	IDToken       string    `json:"id"`
	IDTokenExpiry time.Time `json:"exp"`
	RefreshToken  string    `json:"rt,omitempty"`
}

func (c *Codec) tokenCookieBase() string {
	if c.secure {
		return "__Host-moonrake_token"
	}
	return "moonrake_token"
}

func (c *Codec) tokenCookiePrefix() string {
	return c.tokenCookieBase() + "_"
}

func (c *Codec) tokenCookieName(index int) string {
	return c.tokenCookiePrefix() + strconv.Itoa(index)
}

func (c *Codec) tokenCookiePath() string {
	if c.secure {
		// __Host- cookies are required by RFC 6265bis to use Path=/.
		return "/"
	}
	return "/api"
}

func (c *Codec) tokenCookie(name, value string, maxAge int) *http.Cookie {
	return &http.Cookie{
		Name:     name,
		Value:    value,
		Path:     c.tokenCookiePath(),
		MaxAge:   maxAge,
		HttpOnly: true,
		Secure:   c.secure,
		SameSite: http.SameSiteLaxMode,
	}
}

// WriteTokens seals ts with AES-256-GCM and writes it across one or more
// chunked HttpOnly cookies so large OIDC JWTs never exceed the 4 KB cookie
// limit. Any stale higher-index chunks present on r are cleared.
func (c *Codec) WriteTokens(w http.ResponseWriter, r *http.Request, ts TokenSet, expiry time.Time) error {
	encoded, err := c.sealRaw(c.tokenCookieBase(), ts)
	if err != nil {
		return err
	}
	chunks := splitTokenChunks(encoded, maxTokenChunkSize)
	if len(chunks) > maxTokenChunks {
		return ErrTokenTooLarge
	}

	maxAge := max(int(expiry.Sub(c.now()).Seconds()), 1)
	countPrefix := strconv.Itoa(len(chunks)) + ":"
	for i, chunk := range chunks {
		val := chunk
		if i == 0 {
			val = countPrefix + chunk
		}
		http.SetCookie(w, c.tokenCookie(c.tokenCookieName(i), val, maxAge))
	}

	// Expire any leftover trailing chunks from a previously larger token set.
	if r != nil {
		prefix := c.tokenCookiePrefix()
		seen := make(map[string]struct{})
		for _, ck := range r.Cookies() {
			if !strings.HasPrefix(ck.Name, prefix) {
				continue
			}
			idx, err := strconv.Atoi(strings.TrimPrefix(ck.Name, prefix))
			if err != nil || idx < len(chunks) {
				continue
			}
			if _, dup := seen[ck.Name]; dup {
				continue
			}
			seen[ck.Name] = struct{}{}
			http.SetCookie(w, c.tokenCookie(ck.Name, "", -1))
		}
	}
	return nil
}

// ReadTokens reassembles and decrypts the chunked OIDC token cookies from r.
func (c *Codec) ReadTokens(r *http.Request) (TokenSet, error) {
	first, err := r.Cookie(c.tokenCookieName(0))
	if err != nil {
		return TokenSet{}, ErrNoTokens
	}
	countStr, head, ok := strings.Cut(first.Value, ":")
	if !ok {
		return TokenSet{}, ErrInvalidTokens
	}
	count, err := strconv.Atoi(countStr)
	if err != nil || count < 1 || count > maxTokenChunks {
		return TokenSet{}, ErrInvalidTokens
	}

	var b strings.Builder
	b.WriteString(head)
	for i := 1; i < count; i++ {
		ck, err := r.Cookie(c.tokenCookieName(i))
		if err != nil {
			return TokenSet{}, ErrInvalidTokens
		}
		b.WriteString(ck.Value)
	}

	var ts TokenSet
	if err := c.open(c.tokenCookieBase(), b.String(), &ts); err != nil {
		return TokenSet{}, ErrInvalidTokens
	}
	if ts.IDToken == "" {
		return TokenSet{}, ErrInvalidTokens
	}
	return ts, nil
}

// ClearTokens expires every OIDC token cookie present on r.
func (c *Codec) ClearTokens(w http.ResponseWriter, r *http.Request) {
	if r == nil {
		return
	}
	prefix := c.tokenCookiePrefix()
	seen := make(map[string]struct{})
	for _, ck := range r.Cookies() {
		if !strings.HasPrefix(ck.Name, prefix) {
			continue
		}
		if _, dup := seen[ck.Name]; dup {
			continue
		}
		seen[ck.Name] = struct{}{}
		http.SetCookie(w, c.tokenCookie(ck.Name, "", -1))
	}
}

func splitTokenChunks(s string, maxLen int) []string {
	if len(s) == 0 {
		return []string{""}
	}
	// Reserve room in chunk 0 for the "<count>:" prefix (at most 3 bytes for <= 16 chunks).
	firstMax := maxLen - 4
	if firstMax < 1 {
		firstMax = 1
	}
	if len(s) <= firstMax {
		return []string{s}
	}
	chunks := []string{s[:firstMax]}
	rest := s[firstMax:]
	for len(rest) > maxLen {
		chunks = append(chunks, rest[:maxLen])
		rest = rest[maxLen:]
	}
	if len(rest) > 0 {
		chunks = append(chunks, rest)
	}
	return chunks
}

// EnsureFreshToken reads the request's encrypted OIDC token cookies, verifies
// they belong to session, and transparently refreshes the ID token behind a
// per-session singleflight group if it expires within 60 seconds and a refresh
// token is present. When refreshed, rotated token cookie(s) are written to w.
func (s *Service) EnsureFreshToken(ctx context.Context, w http.ResponseWriter, r *http.Request, session Session) (string, error) {
	ts, err := s.ensureFreshTokenSet(ctx, w, r, session)
	if err != nil {
		return "", err
	}
	return ts.IDToken, nil
}

func (s *Service) ensureFreshTokenSet(ctx context.Context, w http.ResponseWriter, r *http.Request, session Session) (TokenSet, error) {
	ts, err := s.Codec.ReadTokens(r)
	if err != nil {
		return TokenSet{}, err
	}
	if session.SID != "" && ts.SID != session.SID {
		return TokenSet{}, ErrInvalidTokens
	}

	now := s.Codec.now()
	needsRefresh := ts.IDTokenExpiry.Sub(now) <= tokenRefreshWindow
	if !needsRefresh {
		return ts, nil
	}

	if ts.RefreshToken == "" || s.OIDC == nil {
		if !now.Before(ts.IDTokenExpiry) {
			return TokenSet{}, ErrTokenExpired
		}
		return ts, nil
	}

	// Deduplicate concurrent refreshes for the same session ID.
	flightKey := session.SID
	if flightKey == "" {
		flightKey = session.User
	}
	graceKey := refreshCacheKey(flightKey, ts.RefreshToken, ts.IDTokenExpiry)

	refreshed, err := s.refreshFlight.do(flightKey, func() (TokenSet, error) {
		if cached, ok := s.recentRefreshes.get(graceKey, s.Codec.now()); ok {
			return cached, nil
		}
		// Detach from the caller's request cancellation so one aborted browser
		// tab does not fail concurrent sibling requests waiting on the same refresh.
		refreshCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), refreshTimeout)
		defer cancel()

		next, err := s.OIDC.Refresh(refreshCtx, session.SID, ts.RefreshToken)
		if err != nil {
			return TokenSet{}, fmt.Errorf("%w: %w", ErrTokenRefreshFailed, err)
		}
		s.recentRefreshes.put(graceKey, next, s.Codec.now().Add(refreshGraceTTL))
		return next, nil
	})
	if err != nil {
		return TokenSet{}, err
	}

	if w != nil {
		if err := s.Codec.WriteTokens(w, r, refreshed, session.Expiry); err != nil {
			return TokenSet{}, fmt.Errorf("write refreshed token cookies: %w", err)
		}
	}
	return refreshed, nil
}

func refreshCacheKey(sid, refreshToken string, expiry time.Time) string {
	h := sha256.New()
	h.Write([]byte(sid))
	h.Write([]byte{0})
	h.Write([]byte(refreshToken))
	h.Write([]byte{0})
	h.Write([]byte(strconv.FormatInt(expiry.UnixNano(), 10)))
	return hex.EncodeToString(h.Sum(nil))
}

// tokenFlightGroup is a minimal singleflight group keyed by session ID.
type tokenFlightGroup struct {
	mu    sync.Mutex
	calls map[string]*tokenFlightCall
}

type tokenFlightCall struct {
	wg  sync.WaitGroup
	val TokenSet
	err error
}

func (g *tokenFlightGroup) do(key string, fn func() (TokenSet, error)) (TokenSet, error) {
	g.mu.Lock()
	if g.calls == nil {
		g.calls = make(map[string]*tokenFlightCall)
	}
	if c, ok := g.calls[key]; ok {
		g.mu.Unlock()
		c.wg.Wait()
		return c.val, c.err
	}
	c := new(tokenFlightCall)
	c.wg.Add(1)
	g.calls[key] = c
	g.mu.Unlock()

	defer func() {
		g.mu.Lock()
		delete(g.calls, key)
		g.mu.Unlock()
		c.wg.Done()
	}()

	c.val, c.err = fn()
	return c.val, c.err
}

type refreshCacheEntry struct {
	tokens    TokenSet
	expiresAt time.Time
}

type refreshCache struct {
	mu      sync.Mutex
	entries map[string]refreshCacheEntry
}

func (c *refreshCache) get(key string, now time.Time) (TokenSet, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	e, ok := c.entries[key]
	if !ok || !now.Before(e.expiresAt) {
		if ok {
			delete(c.entries, key)
		}
		return TokenSet{}, false
	}
	return e.tokens, true
}

func (c *refreshCache) put(key string, tokens TokenSet, expiresAt time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.entries == nil {
		c.entries = make(map[string]refreshCacheEntry)
	}
	if len(c.entries) > 1024 {
		now := time.Now()
		for k, e := range c.entries {
			if !now.Before(e.expiresAt) {
				delete(c.entries, k)
			}
		}
	}
	c.entries[key] = refreshCacheEntry{tokens: tokens, expiresAt: expiresAt}
}
