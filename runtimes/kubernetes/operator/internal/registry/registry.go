// Package registry resolves image tags to digests.
package registry

import (
	"context"
	"fmt"
	"time"

	"github.com/google/go-containerregistry/pkg/authn"
	k8schain "github.com/google/go-containerregistry/pkg/authn/kubernetes"
	"github.com/google/go-containerregistry/pkg/name"
	"github.com/google/go-containerregistry/pkg/v1/remote"
	corev1 "k8s.io/api/core/v1"
)

const defaultResolveTimeout = 30 * time.Second

// Resolver resolves image:tag to the digest the registry serves for it.
type Resolver struct {
	// Insecure allows plain HTTP registries. Used by tests.
	Insecure bool
	// Timeout bounds each registry request. Defaults to 30s when <= 0.
	Timeout time.Duration
}

// Digest returns the digest of image:tag, authenticating with pullSecret
// when it is not nil.
func (r Resolver) Digest(ctx context.Context, image, tag string, pullSecret *corev1.Secret) (string, error) {
	timeout := r.Timeout
	if timeout <= 0 {
		timeout = defaultResolveTimeout
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	var opts []name.Option
	if r.Insecure {
		opts = append(opts, name.Insecure)
	}
	ref, err := name.NewTag(image+":"+tag, opts...)
	if err != nil {
		return "", fmt.Errorf("parse %s:%s: %w", image, tag, err)
	}

	var keychain authn.Keychain = authn.DefaultKeychain
	if pullSecret != nil {
		keychain, err = k8schain.NewFromPullSecrets(ctx, []corev1.Secret{*pullSecret})
		if err != nil {
			return "", fmt.Errorf("read pull secret %s: %w", pullSecret.Name, err)
		}
	}

	desc, err := remote.Head(ref, remote.WithContext(ctx), remote.WithAuthFromKeychain(keychain))
	if err != nil {
		return "", fmt.Errorf("resolve %s: %w", ref, err)
	}
	return desc.Digest.String(), nil
}
