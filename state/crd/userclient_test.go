package crd

import (
	"context"
	"errors"
	"strings"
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

func TestAuthModeValid(t *testing.T) {
	t.Parallel()

	cases := []struct {
		mode AuthMode
		want bool
	}{
		{mode: AuthModeImpersonation, want: true},
		{mode: AuthModeTokenForwarding, want: true},
		{mode: AuthMode(""), want: false},
		{mode: AuthMode("typo"), want: false},
		{mode: AuthMode("Impersonation"), want: false},
		{mode: AuthMode("oidc-token-forwarding"), want: false},
	}
	for _, tc := range cases {
		if got := tc.mode.Valid(); got != tc.want {
			t.Errorf("AuthMode(%q).Valid() = %v, want %v", tc.mode, got, tc.want)
		}
	}
}

func TestClientFactoryForIdentityAuthModes(t *testing.T) {
	t.Parallel()

	alice := spec.Identity{User: "alice", Groups: []string{"devs"}, Method: "oidc"}
	ctx := spec.WithBearerToken(spec.WithIdentity(t.Context(), alice), "eyJ-oidc-token")

	newTestFactory := func(p AuthModeProvider) (*ClientFactory, *atomic.Int32, *atomic.Int32) {
		var impBuilds atomic.Int32
		var bearerBuilds atomic.Int32
		f := &ClientFactory{
			baseCfg: &rest.Config{Host: "https://k8s.local", BearerToken: "sa-token"},
			anonCfg: &rest.Config{Host: "https://k8s.local"},
			cache:   cache.NewLRUExpireCache(16),
			ttl:     time.Minute,
			build: func(*rest.Config) (*UserClient, error) {
				impBuilds.Add(1)
				return &UserClient{}, nil
			},
			buildBearer: func(*rest.Config) (*UserClient, error) {
				bearerBuilds.Add(1)
				return &UserClient{}, nil
			},
		}
		f.SetAuthModeProvider(p)
		return f, &impBuilds, &bearerBuilds
	}

	t.Run("nil provider defaults to impersonation", func(t *testing.T) {
		t.Parallel()
		f, impBuilds, bearerBuilds := newTestFactory(nil)
		if _, err := f.ForIdentity(ctx, alice); err != nil {
			t.Fatalf("ForIdentity(nil provider) unexpected error: %v", err)
		}
		if impBuilds.Load() != 1 || bearerBuilds.Load() != 0 {
			t.Fatalf("builds = (imp=%d, bearer=%d), want (1, 0)", impBuilds.Load(), bearerBuilds.Load())
		}
	})

	t.Run("explicit impersonation", func(t *testing.T) {
		t.Parallel()
		f, impBuilds, bearerBuilds := newTestFactory(AuthModeFunc(func(context.Context) (AuthMode, error) {
			return AuthModeImpersonation, nil
		}))
		if _, err := f.ForIdentity(ctx, alice); err != nil {
			t.Fatalf("ForIdentity(impersonation) unexpected error: %v", err)
		}
		if impBuilds.Load() != 1 || bearerBuilds.Load() != 0 {
			t.Fatalf("builds = (imp=%d, bearer=%d), want (1, 0)", impBuilds.Load(), bearerBuilds.Load())
		}
	})

	t.Run("explicit tokenForwarding", func(t *testing.T) {
		t.Parallel()
		f, impBuilds, bearerBuilds := newTestFactory(AuthModeFunc(func(context.Context) (AuthMode, error) {
			return AuthModeTokenForwarding, nil
		}))
		if _, err := f.ForIdentity(ctx, alice); err != nil {
			t.Fatalf("ForIdentity(tokenForwarding) unexpected error: %v", err)
		}
		if impBuilds.Load() != 0 || bearerBuilds.Load() != 1 {
			t.Fatalf("builds = (imp=%d, bearer=%d), want (0, 1)", impBuilds.Load(), bearerBuilds.Load())
		}
	})

	for _, tc := range []struct {
		name string
		mode AuthMode
	}{
		{name: "empty mode fails closed", mode: AuthMode("")},
		{name: "unrecognized typo fails closed", mode: AuthMode("typo")},
		{name: "wrong case fails closed", mode: AuthMode("Impersonation")},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			f, impBuilds, bearerBuilds := newTestFactory(AuthModeFunc(func(context.Context) (AuthMode, error) {
				return tc.mode, nil
			}))
			uc, err := f.ForIdentity(ctx, alice)
			if err == nil {
				t.Fatalf("ForIdentity(%q) succeeded (%v), want error", tc.mode, uc)
			}
			if !strings.Contains(err.Error(), "unsupported kube auth mode") {
				t.Fatalf("ForIdentity(%q) error = %q, want substring %q", tc.mode, err.Error(), "unsupported kube auth mode")
			}
			if impBuilds.Load() != 0 || bearerBuilds.Load() != 0 {
				t.Fatalf("ForIdentity(%q) unexpectedly built client: imp=%d bearer=%d", tc.mode, impBuilds.Load(), bearerBuilds.Load())
			}
		})
	}

	t.Run("unrecognized mode does not return previously cached impersonation client", func(t *testing.T) {
		t.Parallel()
		mode := AuthModeImpersonation
		f, impBuilds, bearerBuilds := newTestFactory(AuthModeFunc(func(context.Context) (AuthMode, error) {
			return mode, nil
		}))
		if _, err := f.ForIdentity(ctx, alice); err != nil {
			t.Fatalf("warmup impersonation failed: %v", err)
		}
		if impBuilds.Load() != 1 {
			t.Fatalf("expected 1 impersonation build, got %d", impBuilds.Load())
		}

		mode = AuthMode("typo")
		uc, err := f.ForIdentity(ctx, alice)
		if err == nil || uc != nil {
			t.Fatalf("ForIdentity after switching to typo = (%v, %v), want (nil, error)", uc, err)
		}
		if !strings.Contains(err.Error(), "unsupported kube auth mode") {
			t.Fatalf("error = %q, want substring %q", err.Error(), "unsupported kube auth mode")
		}
		if impBuilds.Load() != 1 || bearerBuilds.Load() != 0 {
			t.Fatalf("builds = (imp=%d, bearer=%d), want (1, 0)", impBuilds.Load(), bearerBuilds.Load())
		}
	})

	t.Run("provider error fails closed", func(t *testing.T) {
		t.Parallel()
		wantErr := errors.New("configmap unavailable")
		f, impBuilds, bearerBuilds := newTestFactory(AuthModeFunc(func(context.Context) (AuthMode, error) {
			return AuthModeImpersonation, wantErr
		}))
		uc, err := f.ForIdentity(ctx, alice)
		if !errors.Is(err, wantErr) || uc != nil {
			t.Fatalf("ForIdentity(provider error) = (%v, %v), want (nil, %v)", uc, err, wantErr)
		}
		if impBuilds.Load() != 0 || bearerBuilds.Load() != 0 {
			t.Fatalf("builds = (imp=%d, bearer=%d), want (0, 0)", impBuilds.Load(), bearerBuilds.Load())
		}
	})
}
