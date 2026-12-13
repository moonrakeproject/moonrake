// Package auth logs people in and keeps them logged in.
//
// There are two ways in: the built-in admin, whose password is generated on
// first start and stored in a Secret, and OIDC single sign-on. Either way the
// result is an encrypted session cookie. Requests to the API need a valid
// session; what the session may do is decided by the configured driver.Authorizer.
package auth

import (
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/sha256"
	"crypto/sha512"
	"crypto/subtle"
	"errors"
	"fmt"
)

// MinPasswordLength is the shortest admin password accepted.
const MinPasswordLength = 16

const (
	defaultPBKDF2Iterations = 210_000
	passSaltSize            = 16
	passHashSize            = 32
)

// pbkdf2Iterations is unexported so production callers cannot lower it; unit
// tests override it in TestMain to avoid 10x+ slowdown under -race.
var pbkdf2Iterations = defaultPBKDF2Iterations

var tagSalt = []byte("moonrake-admin-tag-v1")

// Credentials hold the admin username and a salted PBKDF2 hash of its password.
// The zero value matches nothing.
type Credentials struct {
	userHash [sha256.Size]byte
	salt     [passSaltSize]byte
	passHash []byte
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
	var salt [passSaltSize]byte
	if _, err := rand.Read(salt[:]); err != nil {
		return Credentials{}, fmt.Errorf("auth: generate password salt: %w", err)
	}
	passHash, err := pbkdf2.Key(sha512.New, password, salt[:], pbkdf2Iterations, passHashSize)
	if err != nil {
		return Credentials{}, fmt.Errorf("auth: hash admin password: %w", err)
	}
	tagKey, err := pbkdf2.Key(sha512.New, password, tagSalt, pbkdf2Iterations, passHashSize)
	if err != nil {
		return Credentials{}, fmt.Errorf("auth: derive password tag: %w", err)
	}
	return Credentials{
		userHash: sha256.Sum256([]byte(user)),
		salt:     salt,
		passHash: passHash,
		tag:      fmt.Sprintf("%x", tagKey[:8]),
		valid:    true,
	}, nil
}

// Verify reports whether user and password match, in constant time.
func (c Credentials) Verify(user, password string) bool {
	if !c.valid {
		return false
	}
	u := sha256.Sum256([]byte(user))
	p, err := pbkdf2.Key(sha512.New, password, c.salt[:], pbkdf2Iterations, len(c.passHash))
	if err != nil {
		return false
	}
	userOK := subtle.ConstantTimeCompare(c.userHash[:], u[:])
	passOK := subtle.ConstantTimeCompare(c.passHash, p)
	return userOK&passOK == 1
}

// Tag identifies the current password without revealing it. Admin sessions
// carry it, so changing the password ends them.
func (c Credentials) Tag() string { return c.tag }
