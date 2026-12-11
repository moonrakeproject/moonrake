package auth

import (
	"context"
	"crypto/rand"
	"fmt"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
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

// LoadOrCreatePassword returns the admin password stored in the Secret,
// creating the Secret with a random password first if it does not exist.
func LoadOrCreatePassword(ctx context.Context, cs kubernetes.Interface, namespace, name string) (string, error) {
	data, err := loadOrCreate(ctx, cs, namespace, name, func() map[string][]byte {
		return map[string][]byte{PasswordKey: []byte(rand.Text())}
	})
	if err != nil {
		return "", err
	}
	password := string(data[PasswordKey])
	if password == "" {
		return "", fmt.Errorf("auth: secret %s/%s has no %q key", namespace, name, PasswordKey)
	}
	return password, nil
}

// LoadOrCreateSessionKeys returns the current and previous session keys
// stored in the Secret, creating it with a random current key first if it
// does not exist. previous is nil when unset.
func LoadOrCreateSessionKeys(ctx context.Context, cs kubernetes.Interface, namespace, name string) (current, previous []byte, err error) {
	data, err := loadOrCreate(ctx, cs, namespace, name, func() map[string][]byte {
		return map[string][]byte{CurrentKey: randomBytes(32)}
	})
	if err != nil {
		return nil, nil, err
	}
	current, previous = data[CurrentKey], data[PreviousKey]
	if len(current) != 32 {
		return nil, nil, fmt.Errorf("auth: secret %s/%s key %q must be 32 bytes", namespace, name, CurrentKey)
	}
	if previous != nil && len(previous) != 32 {
		return nil, nil, fmt.Errorf("auth: secret %s/%s key %q must be 32 bytes", namespace, name, PreviousKey)
	}
	return current, previous, nil
}

func loadOrCreate(ctx context.Context, cs kubernetes.Interface, namespace, name string, generate func() map[string][]byte) (map[string][]byte, error) {
	secrets := cs.CoreV1().Secrets(namespace)
	s, err := secrets.Get(ctx, name, metav1.GetOptions{})
	if apierrors.IsNotFound(err) {
		s, err = secrets.Create(ctx, &corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{
				Name:   name,
				Labels: map[string]string{"app.kubernetes.io/managed-by": "moonrake-ui"},
			},
			Type: corev1.SecretTypeOpaque,
			Data: generate(),
		}, metav1.CreateOptions{})
		if apierrors.IsAlreadyExists(err) {
			// Another replica created it first.
			s, err = secrets.Get(ctx, name, metav1.GetOptions{})
		}
	}
	if err != nil {
		return nil, fmt.Errorf("auth: load secret %s/%s: %w", namespace, name, err)
	}
	return s.Data, nil
}

func randomBytes(n int) []byte {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return b
}
