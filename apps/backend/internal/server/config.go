package server

import (
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/moonrakeproject/moonrake/apps/backend/internal/auth"
)

type Config struct {
	Addr              string
	ShutdownTimeout   time.Duration
	KubeconfigPath    string
	OperatorNamespace string
	PluginCacheDir    string
	// PluginOCIInsecure allows plain-HTTP OCI plugin registries (opt-in for
	// local development and E2E testing only; default false enforces HTTPS).
	PluginOCIInsecure bool
	// PublicURL is where users reach the UI, e.g. https://moonrake.example.com.
	// HTTPS makes cookies Secure; it is also the default OIDC redirect base.
	PublicURL string
	// InternalURL is the in-cluster base URL plugin backends use to reach
	// /internal/plugin-callback endpoints.
	InternalURL string
	// PlatformCallbackKey is the optional HMAC-SHA256 signing key for short-lived
	// plugin platform callback tokens. If empty, a random 32-byte key is
	// generated at startup.
	PlatformCallbackKey []byte

	AdminEnabled  bool
	AdminUser     string
	AdminSecret   string
	SessionSecret string
	SessionTTL    time.Duration
	SARCacheTTL   time.Duration

	OIDC *auth.OIDCConfig
}

func LoadConfig() (Config, error) {
	operatorNS := env("OPERATOR_NAMESPACE", "moonrake")
	defaultInternalURL := fmt.Sprintf("http://moonrake-ui.%s.svc.cluster.local:8080", operatorNS)
	cfg := Config{
		Addr:              env("ADDR", ":8080"),
		ShutdownTimeout:   10 * time.Second,
		KubeconfigPath:    os.Getenv("KUBECONFIG"),
		OperatorNamespace: operatorNS,
		PluginCacheDir:    env("PLUGIN_CACHE_DIR", filepath.Join(os.TempDir(), "moonrake-plugin-cache")),
		PublicURL:         strings.TrimSuffix(os.Getenv("PUBLIC_URL"), "/"),
		InternalURL:       strings.TrimSuffix(env("MOONRAKE_INTERNAL_URL", defaultInternalURL), "/"),
		AdminUser:         env("AUTH_ADMIN_USER", "admin"),
		AdminSecret:       env("AUTH_ADMIN_SECRET", "moonrake-ui-auth"),
		SessionSecret:     env("AUTH_SESSION_SECRET", "moonrake-ui-session"),
	}
	if key := os.Getenv("MOONRAKE_PLATFORM_CALLBACK_KEY"); key != "" {
		cfg.PlatformCallbackKey = []byte(key)
	}
	var err error
	if cfg.AdminEnabled, err = strconv.ParseBool(env("AUTH_ADMIN_ENABLED", "true")); err != nil {
		return cfg, fmt.Errorf("AUTH_ADMIN_ENABLED: %w", err)
	}
	if cfg.PluginOCIInsecure, err = strconv.ParseBool(env("MOONRAKE_PLUGIN_OCI_INSECURE", "false")); err != nil {
		return cfg, fmt.Errorf("MOONRAKE_PLUGIN_OCI_INSECURE: %w", err)
	}
	if cfg.SessionTTL, err = time.ParseDuration(env("AUTH_SESSION_TTL", "12h")); err != nil || cfg.SessionTTL <= 0 {
		return cfg, fmt.Errorf("AUTH_SESSION_TTL must be a positive duration: %q", os.Getenv("AUTH_SESSION_TTL"))
	}
	if cfg.SARCacheTTL, err = time.ParseDuration(env("AUTH_SAR_CACHE_TTL", "5s")); err != nil || cfg.SARCacheTTL < 0 {
		return cfg, fmt.Errorf("AUTH_SAR_CACHE_TTL must be a duration: %q", os.Getenv("AUTH_SAR_CACHE_TTL"))
	}
	if cfg.PublicURL != "" {
		u, err := url.Parse(cfg.PublicURL)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
			return cfg, fmt.Errorf("PUBLIC_URL must be an http(s) URL: %q", cfg.PublicURL)
		}
	}
	if cfg.InternalURL != "" {
		u, err := url.Parse(cfg.InternalURL)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
			return cfg, fmt.Errorf("MOONRAKE_INTERNAL_URL must be an http(s) URL: %q", cfg.InternalURL)
		}
	}

	if issuer := os.Getenv("OIDC_ISSUER_URL"); issuer != "" {
		offlineScope, err := strconv.ParseBool(env("OIDC_OFFLINE_SCOPE", "true"))
		if err != nil {
			return cfg, fmt.Errorf("OIDC_OFFLINE_SCOPE: %w", err)
		}
		oidc := &auth.OIDCConfig{
			IssuerURL:           issuer,
			ClientID:            os.Getenv("OIDC_CLIENT_ID"),
			ClientSecret:        os.Getenv("OIDC_CLIENT_SECRET"),
			RedirectURL:         os.Getenv("OIDC_REDIRECT_URL"),
			Scopes:              splitList(env("OIDC_SCOPES", "openid,email,profile")),
			DisableOfflineScope: !offlineScope,
			DisplayName:         env("OIDC_DISPLAY_NAME", "SSO"),
			Claims: auth.ClaimMapping{
				UsernameClaim:  env("OIDC_USERNAME_CLAIM", "email"),
				GroupsClaim:    env("OIDC_GROUPS_CLAIM", "groups"),
				UsernamePrefix: env("OIDC_USERNAME_PREFIX", "oidc:"),
				GroupsPrefix:   env("OIDC_GROUPS_PREFIX", "oidc:"),
			},
		}
		if filter := os.Getenv("OIDC_GROUPS_FILTER"); filter != "" {
			if oidc.Claims.GroupsFilter, err = regexp.Compile(filter); err != nil {
				return cfg, fmt.Errorf("OIDC_GROUPS_FILTER: %w", err)
			}
		}
		if oidc.RedirectURL == "" && cfg.PublicURL != "" {
			oidc.RedirectURL = cfg.PublicURL + "/api/auth/oidc/callback"
		}
		if oidc.ClientID == "" || oidc.RedirectURL == "" {
			return cfg, errors.New("OIDC needs OIDC_CLIENT_ID and OIDC_REDIRECT_URL (or PUBLIC_URL)")
		}
		if err := oidc.Claims.Validate(); err != nil {
			return cfg, err
		}
		cfg.OIDC = oidc
	}
	if !cfg.AdminEnabled && cfg.OIDC == nil {
		return cfg, errors.New("enable the admin login or configure OIDC; otherwise nobody can log in")
	}
	return cfg, nil
}

// SecureCookies reports whether the UI is served over HTTPS.
func (c Config) SecureCookies() bool {
	return strings.HasPrefix(c.PublicURL, "https://")
}

func env(name, fallback string) string {
	if v := os.Getenv(name); v != "" {
		return v
	}
	return fallback
}

func splitList(s string) []string {
	var out []string
	for part := range strings.SplitSeq(s, ",") {
		if part = strings.TrimSpace(part); part != "" {
			out = append(out, part)
		}
	}
	return out
}
