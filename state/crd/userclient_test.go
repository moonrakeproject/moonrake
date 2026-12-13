package crd

import (
	"context"
	"errors"
	"sync/atomic"
	"testing"
	"time"

	"k8s.io/apimachinery/pkg/util/cache"
	"k8s.io/client-go/rest"

	"github.com/moonrakeproject/moonrake/packages/core/spec"
)

func TestClientFactoryImpersonationAndTokenForwarding(t *testing.T) {
	t.Parallel()

	var impBuilds atomic.Int32
	var bearerBuilds atomic.Int32
	var lastImpUser string
	var lastBearerTok string

	mode := AuthModeImpersonation
	f := &ClientFactory{
		baseCfg: &rest.Config{Host: "https://k8s.local", BearerToken: "sa-token"},
		anonCfg: &rest.Config{Host: "https://k8s.local"},
		cache:   cache.NewLRUExpireCache(16),
		ttl:     time.Minute,
		authMode: AuthModeFunc(func(context.Context) (AuthMode, error) {
			return mode, nil
		}),
		build: func(cfg *rest.Config) (*UserClient, error) {
			impBuilds.Add(1)
			lastImpUser = cfg.Impersonate.UserName
			return &UserClient{}, nil
		},
		buildBearer: func(cfg *rest.Config) (*UserClient, error) {
			bearerBuilds.Add(1)
			lastBearerTok = cfg.BearerToken
			return &UserClient{}, nil
		},
	}

	alice := spec.Identity{User: "alice", Groups: []string{"b", "a"}, Method: "oidc"}
	ctx := spec.WithIdentity(t.Context(), alice)

	// Impersonation builds once and caches regardless of group ordering.
	if _, err := f.ForContext(ctx); err != nil {
		t.Fatalf("ForContext (impersonation): %v", err)
	}
	if lastImpUser != "alice" || impBuilds.Load() != 1 {
		t.Fatalf("impBuilds=%d, lastImpUser=%q", impBuilds.Load(), lastImpUser)
	}
	reordered := spec.Identity{User: "alice", Groups: []string{"a", "b", "a"}, Method: "oidc"}
	if _, err := f.ForIdentity(ctx, reordered); err != nil {
		t.Fatalf("cached ForIdentity: %v", err)
	}
	if impBuilds.Load() != 1 {
		t.Fatalf("expected cache hit for equivalent groups, got %d builds", impBuilds.Load())
	}

	// Switch to token forwarding mode.
	mode = AuthModeTokenForwarding

	// Admin (non-OIDC) session must be rejected.
	admin := spec.Identity{User: spec.AdminUser, Groups: []string{spec.GroupAdmins}, Method: "admin"}
	if _, err := f.ForIdentity(ctx, admin); !errors.Is(err, ErrTokenForwardingRequiresSSO) {
		t.Fatalf("expected ErrTokenForwardingRequiresSSO for admin, got %v", err)
	}

	// OIDC session without bearer token must be rejected.
	if _, err := f.ForIdentity(ctx, alice); !errors.Is(err, ErrTokenForwardingRequiresSSO) {
		t.Fatalf("expected ErrTokenForwardingRequiresSSO without bearer token, got %v", err)
	}

	// OIDC session with bearer token succeeds and caches by token.
	oidcCtx := spec.WithBearerToken(ctx, "eyJ-oidc-token")
	if _, err := f.ForContext(oidcCtx); err != nil {
		t.Fatalf("ForContext (tokenForwarding): %v", err)
	}
	if _, err := f.ForContext(oidcCtx); err != nil {
		t.Fatalf("cached ForContext (tokenForwarding): %v", err)
	}
	if bearerBuilds.Load() != 1 || lastBearerTok != "eyJ-oidc-token" {
		t.Fatalf("bearerBuilds=%d, lastBearerTok=%q", bearerBuilds.Load(), lastBearerTok)
	}
}
