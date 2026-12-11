package auth

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"time"

	"github.com/moonrakeproject/moonrake/apps/backend/internal/authz"
)

// maxCookieValue keeps the session cookie under the 4 KB browser limit.
const maxCookieValue = 3800

// Errors from decoding a session.
var (
	ErrNoSession       = errors.New("no session")
	ErrInvalidSession  = errors.New("invalid session")
	ErrSessionExpired  = errors.New("session expired")
	ErrSessionTooLarge = errors.New("session too large for a cookie")
)

// Session is what the cookie carries.
type Session struct {
	SID         string    `json:"sid,omitempty"`
	User        string    `json:"u"`
	Groups      []string  `json:"g,omitempty"`
	Name        string    `json:"n,omitempty"`
	Email       string    `json:"e,omitempty"`
	Method      string    `json:"m"`
	IssuedAt    time.Time `json:"iat"`
	Expiry      time.Time `json:"exp"`
	PasswordTag string    `json:"pt,omitempty"`
}

// Identity returns the identity the session acts as.
func (s Session) Identity() authz.Identity {
	return authz.Identity{User: s.User, Groups: s.Groups, Name: s.Name, Email: s.Email, Method: s.Method}
}

// Codec seals values into cookies with AES-256-GCM and opens them again.
type Codec struct {
	aeads  []cipher.AEAD
	ttl    time.Duration
	secure bool
	now    func() time.Time
}

// NewCodec returns a Codec that seals with current and also opens values
// sealed with previous. secure marks cookies Secure and uses the __Host-
// prefix; set it when the UI is served over HTTPS.
func NewCodec(current, previous []byte, ttl time.Duration, secure bool) (*Codec, error) {
	c := &Codec{ttl: ttl, secure: secure, now: time.Now}
	for _, key := range [][]byte{current, previous} {
		if key == nil {
			continue
		}
		block, err := aes.NewCipher(key)
		if err != nil {
			return nil, fmt.Errorf("auth: session key: %w", err)
		}
		aead, err := cipher.NewGCM(block)
		if err != nil {
			return nil, err
		}
		c.aeads = append(c.aeads, aead)
	}
	if len(c.aeads) == 0 {
		return nil, errors.New("auth: no session key")
	}
	return c, nil
}

// SessionCookie is the name of the session cookie.
func (c *Codec) SessionCookie() string {
	if c.secure {
		return "__Host-moonrake_session"
	}
	return "moonrake_session"
}

// TTL is how long sessions last.
func (c *Codec) TTL() time.Duration { return c.ttl }

// NewSession returns a session for id starting now.
func (c *Codec) NewSession(id authz.Identity, passwordTag string) Session {
	now := c.now()
	return Session{
		SID: randomToken(),
		User: id.User, Groups: id.Groups, Name: id.Name, Email: id.Email, Method: id.Method,
		IssuedAt: now, Expiry: now.Add(c.ttl), PasswordTag: passwordTag,
	}
}

// WriteSession sets the session cookie.
func (c *Codec) WriteSession(w http.ResponseWriter, s Session) error {
	value, err := c.seal(c.SessionCookie(), s)
	if err != nil {
		return err
	}
	http.SetCookie(w, c.cookie(c.SessionCookie(), value, int(time.Until(s.Expiry).Seconds())))
	return nil
}

// ReadSession returns the request's session.
func (c *Codec) ReadSession(r *http.Request) (Session, error) {
	cookie, err := r.Cookie(c.SessionCookie())
	if err != nil {
		return Session{}, ErrNoSession
	}
	var s Session
	if err := c.open(c.SessionCookie(), cookie.Value, &s); err != nil {
		return Session{}, err
	}
	if !c.now().Before(s.Expiry) {
		return Session{}, ErrSessionExpired
	}
	return s, nil
}

// ClearSession removes the session cookie.
func (c *Codec) ClearSession(w http.ResponseWriter) {
	http.SetCookie(w, c.cookie(c.SessionCookie(), "", -1))
}

// writeValue seals v into a short-lived cookie named name, e.g. the OIDC
// login flow state.
func (c *Codec) writeValue(w http.ResponseWriter, name string, v any, maxAge time.Duration) error {
	value, err := c.seal(name, v)
	if err != nil {
		return err
	}
	http.SetCookie(w, c.cookie(name, value, int(maxAge.Seconds())))
	return nil
}

func (c *Codec) readValue(r *http.Request, name string, v any) error {
	cookie, err := r.Cookie(name)
	if err != nil {
		return ErrNoSession
	}
	return c.open(name, cookie.Value, v)
}

func (c *Codec) clearValue(w http.ResponseWriter, name string) {
	http.SetCookie(w, c.cookie(name, "", -1))
}

func (c *Codec) cookie(name, value string, maxAge int) *http.Cookie {
	return &http.Cookie{
		Name:     name,
		Value:    value,
		Path:     "/",
		MaxAge:   maxAge,
		HttpOnly: true,
		Secure:   c.secure,
		SameSite: http.SameSiteLaxMode,
	}
}

// seal encrypts v, binding it to the cookie name so a value cannot be moved
// to another cookie.
func (c *Codec) seal(name string, v any) (string, error) {
	value, err := c.sealRaw(name, v)
	if err != nil {
		return "", err
	}
	if len(value) > maxCookieValue {
		return "", ErrSessionTooLarge
	}
	return value, nil
}

// sealRaw encrypts v and base64url-encodes it without checking maxCookieValue,
// for callers that split large ciphertexts across multiple cookies.
func (c *Codec) sealRaw(name string, v any) (string, error) {
	plain, err := json.Marshal(v)
	if err != nil {
		return "", err
	}
	aead := c.aeads[0]
	nonce := make([]byte, aead.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return "", err
	}
	sealed := aead.Seal(nonce, nonce, plain, []byte(name))
	return base64.RawURLEncoding.EncodeToString(sealed), nil
}

func (c *Codec) open(name, value string, v any) error {
	sealed, err := base64.RawURLEncoding.DecodeString(value)
	if err != nil {
		return ErrInvalidSession
	}
	for _, aead := range c.aeads {
		n := aead.NonceSize()
		if len(sealed) < n {
			return ErrInvalidSession
		}
		plain, err := aead.Open(nil, sealed[:n], sealed[n:], []byte(name))
		if err != nil {
			continue
		}
		if err := json.Unmarshal(plain, v); err != nil {
			return ErrInvalidSession
		}
		return nil
	}
	return ErrInvalidSession
}
