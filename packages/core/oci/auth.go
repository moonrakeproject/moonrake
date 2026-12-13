package oci

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/url"
	"strings"

	"github.com/google/go-containerregistry/pkg/authn"
)

type dockerConfigFile struct {
	Auths map[string]dockerAuthEntry `json:"auths"`
}

type dockerAuthEntry struct {
	Username      string `json:"username,omitempty"`
	Password      string `json:"password,omitempty"`
	Auth          string `json:"auth,omitempty"`
	IdentityToken string `json:"identitytoken,omitempty"`
	RegistryToken string `json:"registrytoken,omitempty"`
}

type dockerConfigKeychain struct {
	auths map[string]authn.AuthConfig
}

func (k *dockerConfigKeychain) Resolve(target authn.Resource) (authn.Authenticator, error) {
	if target == nil || len(k.auths) == 0 {
		return authn.Anonymous, nil
	}
	reg := normalizeRegistryHost(target.RegistryStr())
	if cfg, ok := k.auths[reg]; ok {
		return authn.FromConfig(cfg), nil
	}
	return authn.Anonymous, nil
}

// keychainFromDockerConfig builds an authn.Keychain from raw Docker config
// JSON bytes (standard ~/.docker/config.json / dockerconfigjson format) with
// zero Kubernetes dependencies.
func keychainFromDockerConfig(dockerConfigJSON []byte) (authn.Keychain, error) {
	if len(dockerConfigJSON) == 0 {
		return authn.DefaultKeychain, nil
	}

	var cfg dockerConfigFile
	if err := json.Unmarshal(dockerConfigJSON, &cfg); err != nil {
		return nil, fmt.Errorf("parse dockerconfigjson pull secret: %w", err)
	}

	auths := make(map[string]authn.AuthConfig, len(cfg.Auths))
	for rawHost, entry := range cfg.Auths {
		authCfg, err := entry.toAuthConfig()
		if err != nil {
			return nil, fmt.Errorf("parse dockerconfigjson credentials for %q: %w", rawHost, err)
		}
		if authCfg == (authn.AuthConfig{}) {
			continue
		}
		host := normalizeRegistryHost(rawHost)
		if host != "" {
			auths[host] = authCfg
		}
	}

	return &dockerConfigKeychain{auths: auths}, nil
}

func (e dockerAuthEntry) toAuthConfig() (authn.AuthConfig, error) {
	cfg := authn.AuthConfig{
		Username:      e.Username,
		Password:      e.Password,
		IdentityToken: e.IdentityToken,
		RegistryToken: e.RegistryToken,
	}
	if e.Auth != "" && cfg.Username == "" && cfg.Password == "" {
		decoded, err := base64.StdEncoding.DecodeString(e.Auth)
		if err != nil {
			return authn.AuthConfig{}, fmt.Errorf("decode base64 auth: %w", err)
		}
		user, pass, ok := strings.Cut(string(decoded), ":")
		if !ok {
			return authn.AuthConfig{}, fmt.Errorf("invalid base64 auth format (expected username:password)")
		}
		cfg.Username = user
		cfg.Password = pass
	}
	return cfg, nil
}

// normalizeRegistryHost normalizes registry keys found in dockerconfigjson
// auths maps (e.g. "https://index.docker.io/v1/" -> "index.docker.io",
// "docker.io" / "registry-1.docker.io" -> "index.docker.io").
func normalizeRegistryHost(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	if strings.Contains(s, "://") {
		if u, err := url.Parse(s); err == nil && u.Host != "" {
			s = u.Host
		}
	} else if slash := strings.IndexByte(s, '/'); slash >= 0 {
		s = s[:slash]
	}
	s = strings.ToLower(strings.TrimSpace(s))
	switch s {
	case "docker.io", "registry-1.docker.io", "index.docker.io":
		return "index.docker.io"
	default:
		return s
	}
}
