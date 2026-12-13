package auth

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"

	"github.com/moonrakeproject/moonrake/packages/core/driver"
)

// Keys in the Secrets this package manages.
const (
	// PasswordKey holds the admin password.
	PasswordKey = "password"
	// CurrentKey holds the 32-byte key new sessions are sealed with.
	CurrentKey = "current"
	// PreviousKey optionally holds the key before the last rotation, still
	// accepted for existing sessions.
	PreviousKey = "previous"
)

// LoadOrCreatePassword returns the admin password stored in the system secret
// named name, creating it with a random password first if it does not exist.
func LoadOrCreatePassword(ctx context.Context, secrets driver.SystemSecretStore, name string) (string, error) {
	if secrets == nil {
		return "", errors.New("auth: secret store is not configured")
	}
	data, err := secrets.LoadOrCreateSystemSecret(ctx, name, func() (map[string][]byte, error) {
		return map[string][]byte{PasswordKey: []byte(rand.Text())}, nil
	})
	if err != nil {
		return "", fmt.Errorf("auth: load secret %s: %w", name, err)
	}
	password := string(data[PasswordKey])
	if password == "" {
		return "", fmt.Errorf("auth: secret %s has no %q key", name, PasswordKey)
	}
	return password, nil
}

// LoadOrCreateSessionKeys returns the current and previous session keys stored
// in the system secret named name, creating it with a random current key first
// if it does not exist. previous is nil when unset.
func LoadOrCreateSessionKeys(ctx context.Context, secrets driver.SystemSecretStore, name string) (current, previous []byte, err error) {
	if secrets == nil {
		return nil, nil, errors.New("auth: secret store is not configured")
	}
	data, err := secrets.LoadOrCreateSystemSecret(ctx, name, func() (map[string][]byte, error) {
		return map[string][]byte{CurrentKey: randomBytes(32)}, nil
	})
	if err != nil {
		return nil, nil, fmt.Errorf("auth: load secret %s: %w", name, err)
	}
	current, previous = data[CurrentKey], data[PreviousKey]
	if len(current) != 32 {
		return nil, nil, fmt.Errorf("auth: secret %s key %q must be 32 bytes", name, CurrentKey)
	}
	if previous != nil && len(previous) != 32 {
		return nil, nil, fmt.Errorf("auth: secret %s key %q must be 32 bytes", name, PreviousKey)
	}
	return current, previous, nil
}

func randomBytes(n int) []byte {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return b
}
