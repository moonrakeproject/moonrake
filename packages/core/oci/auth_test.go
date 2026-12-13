package oci

import (
	"encoding/base64"
	"encoding/json"
	"testing"

	"github.com/google/go-containerregistry/pkg/authn"
	"github.com/google/go-containerregistry/pkg/name"
)

func TestKeychainFromDockerConfig(t *testing.T) {
	t.Parallel()

	t.Run("empty returns default keychain", func(t *testing.T) {
		t.Parallel()
		kc, err := keychainFromDockerConfig(nil)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if kc != authn.DefaultKeychain {
			t.Fatalf("expected authn.DefaultKeychain, got %T", kc)
		}
	})

	t.Run("invalid json fails", func(t *testing.T) {
		t.Parallel()
		if _, err := keychainFromDockerConfig([]byte(`{not-json`)); err == nil {
			t.Fatal("expected error for invalid JSON")
		}
	})

	t.Run("resolves base64 auth, username/password, https scheme, and docker hub aliases", func(t *testing.T) {
		t.Parallel()
		raw, err := json.Marshal(map[string]any{
			"auths": map[string]any{
				"ghcr.io": map[string]any{
					"auth": base64.StdEncoding.EncodeToString([]byte("ghuser:ghpass:withcolon")),
				},
				"https://index.docker.io/v1/": map[string]any{
					"username": "hubuser",
					"password": "hubpass",
				},
				"127.0.0.1:5000": map[string]any{
					"registrytoken": "tok-123",
				},
			},
		})
		if err != nil {
			t.Fatalf("marshal: %v", err)
		}

		kc, err := keychainFromDockerConfig(raw)
		if err != nil {
			t.Fatalf("keychainFromDockerConfig: %v", err)
		}

		checkAuth := func(repoStr, wantUser, wantPass, wantToken string) {
			t.Helper()
			repo, err := name.NewRepository(repoStr)
			if err != nil {
				t.Fatalf("NewRepository(%q): %v", repoStr, err)
			}
			auth, err := kc.Resolve(repo.Registry)
			if err != nil {
				t.Fatalf("Resolve(%q): %v", repoStr, err)
			}
			cfg, err := auth.Authorization()
			if err != nil {
				t.Fatalf("Authorization(%q): %v", repoStr, err)
			}
			if cfg.Username != wantUser || cfg.Password != wantPass || cfg.RegistryToken != wantToken {
				t.Errorf("%q got (%q, %q, %q), want (%q, %q, %q)",
					repoStr, cfg.Username, cfg.Password, cfg.RegistryToken, wantUser, wantPass, wantToken)
			}
		}

		checkAuth("ghcr.io/moonrake/plugin", "ghuser", "ghpass:withcolon", "")
		checkAuth("docker.io/library/postgres", "hubuser", "hubpass", "")
		checkAuth("127.0.0.1:5000/moonrake/plugin", "", "", "tok-123")
		checkAuth("quay.io/other/repo", "", "", "")
	})
}
