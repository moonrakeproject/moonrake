// Package auth logs people in and keeps them logged in.
//
// There are two ways in: the built-in admin, whose password is generated on
// first start and stored in a Secret, and OIDC single sign-on. Either way the
// result is an encrypted session cookie. Requests to the API need a valid
// session; what the session may do is decided by the configured driver.Authorizer.
package auth

import (
	"crypto/sha256"
	"crypto/subtle"
	"errors"
	"fmt"
)

// MinPasswordLength is the shortest admin password accepted.
const MinPasswordLength = 16

// Credentials hold the admin username and a hash of its password. The zero
// value matches nothing.
type Credentials struct {
	userHash [sha256.Size]byte
	passHash [sha256.Size]byte
	tag      string
	valid    bool
}

// NewCredentials returns Credentials for user and password, rejecting an
// empty user or a short password.
func NewCredentials(user, password string) (Credentials, error) {
	if user == "" {
		return Credentials{}, errors.New("auth: admin username is empty")
	}
	if len(password) < MinPasswordLength {
		return Credentials{}, fmt.Errorf("auth: admin password must be at least %d characters", MinPasswordLength)
	}
	passHash := sha256.Sum256([]byte(password))
	return Credentials{
		userHash: sha256.Sum256([]byte(user)),
		passHash: passHash,
		tag:      fmt.Sprintf("%x", passHash[:8]),
		valid:    true,
	}, nil
}

// Verify reports whether user and password match, in constant time.
func (c Credentials) Verify(user, password string) bool {
	if !c.valid {
		return false
	}
	u := sha256.Sum256([]byte(user))
	p := sha256.Sum256([]byte(password))
	userOK := subtle.ConstantTimeCompare(c.userHash[:], u[:])
	passOK := subtle.ConstantTimeCompare(c.passHash[:], p[:])
	return userOK&passOK == 1
}

// Tag identifies the current password without revealing it. Admin sessions
// carry it, so changing the password ends them.
func (c Credentials) Tag() string { return c.tag }
