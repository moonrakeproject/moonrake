package server

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"time"

	"k8s.io/client-go/kubernetes"

	"github.com/moonrakeproject/moonrake/apps/backend/internal/api"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/auth"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/authz"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/kube"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/oci"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/web"
)

// Run starts the backend and blocks until ctx ends. It refuses to start
// without Kubernetes, because logins and authorization depend on it.
func Run(ctx context.Context) error {
	cfg, err := LoadConfig()
	if err != nil {
		return fmt.Errorf("config: %w", err)
	}
	clients, err := kube.Connect(cfg.KubeconfigPath)
	if err != nil {
		return fmt.Errorf("connect to kubernetes: %w", err)
	}
	authService, err := newAuthService(ctx, cfg, clients.Clientset)
	if err != nil {
		return err
	}

	srv := New(cfg, authService, clients)
	slog.Info("backend listening",
		"addr", cfg.Addr,
		"admin_login", authService.Admin != nil,
		"oidc", authService.OIDC != nil,
		"operator_namespace", cfg.OperatorNamespace,
	)

	errCh := make(chan error, 1)
	go func() {
		errCh <- srv.ListenAndServe()
	}()

	select {
	case err := <-errCh:
		if errors.Is(err, http.ErrServerClosed) {
			return nil
		}
		return err
	case <-ctx.Done():
		shutdownCtx, cancel := context.WithTimeout(context.Background(), cfg.ShutdownTimeout)
		defer cancel()

		slog.Info("backend shutting down", "timeout", cfg.ShutdownTimeout)
		if err := srv.Shutdown(shutdownCtx); err != nil {
			return err
		}
		err := <-errCh
		if errors.Is(err, http.ErrServerClosed) {
			return nil
		}
		return err
	}
}

// newAuthService loads the session keys and, when enabled, the admin
// password from Secrets in the operator namespace, creating them on first
// start.
func newAuthService(ctx context.Context, cfg Config, cs kubernetes.Interface) (*auth.Service, error) {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()

	current, previous, err := auth.LoadOrCreateSessionKeys(ctx, cs, cfg.OperatorNamespace, cfg.SessionSecret)
	if err != nil {
		return nil, err
	}
	codec, err := auth.NewCodec(current, previous, cfg.SessionTTL, cfg.SecureCookies())
	if err != nil {
		return nil, err
	}
	s := &auth.Service{Codec: codec, AdminUser: cfg.AdminUser}

	if cfg.AdminEnabled {
		password, err := auth.LoadOrCreatePassword(ctx, cs, cfg.OperatorNamespace, cfg.AdminSecret)
		if err != nil {
			return nil, err
		}
		creds, err := auth.NewCredentials(cfg.AdminUser, password)
		if err != nil {
			return nil, fmt.Errorf("admin password in secret %s/%s: %w", cfg.OperatorNamespace, cfg.AdminSecret, err)
		}
		s.Admin = &creds
		slog.Info("admin login enabled", "user", cfg.AdminUser, "password_secret", cfg.OperatorNamespace+"/"+cfg.AdminSecret)
	}
	if cfg.OIDC != nil {
		if s.OIDC, err = auth.NewOIDC(*cfg.OIDC, codec); err != nil {
			return nil, err
		}
	}
	return s, nil
}

// New builds the HTTP server. Outermost first: security headers, then
// cross-origin protection for unsafe methods, then routing. The health check,
// login endpoints and the web app are public; the API requires a session.
func New(cfg Config, authService *auth.Service, clients *kube.Clients) *http.Server {
	settingsStore := clients.Settings
	if settingsStore == nil && clients.Clientset != nil {
		settingsStore = kube.NewSettingsStore(clients.Clientset, cfg.OperatorNamespace, kube.DefaultSettingsCacheTTL)
	}
	if cf, ok := clients.Users.(*kube.ClientFactory); ok && settingsStore != nil {
		cf.SetSettings(settingsStore)
	}
	if settingsStore != nil {
		authService.TokenForwardingActive = func(ctx context.Context) bool {
			mode, err := settingsStore.GetAuthMode(ctx)
			return err == nil && mode == kube.AuthModeTokenForwarding
		}
	}

	adminCfg := api.AdminSettingsConfig{
		Settings:       settingsStore,
		SAClientset:    clients.Clientset,
		OIDCConfigured: authService.OIDC != nil,
	}
	if cfg.OIDC != nil {
		adminCfg.OIDCUsernamePrefix = cfg.OIDC.Claims.UsernamePrefix
		adminCfg.OIDCGroupsPrefix = cfg.OIDC.Claims.GroupsPrefix
	}
	if bc, ok := clients.Users.(kube.BearerClients); ok {
		adminCfg.BearerClientset = func(token string) (kubernetes.Interface, error) {
			uc, err := bc.ForBearerToken(token)
			if err != nil {
				return nil, err
			}
			return uc.Clientset, nil
		}
	}

	handler := api.New(
		clients.Client,
		clients.Users,
		authz.NewSAR(clients.Clientset, cfg.SARCacheTTL),
		cfg.OperatorNamespace,
		api.WithAdminSettings(adminCfg),
		api.WithPluginRegistry(oci.NewPuller(cfg.PluginCacheDir)),
	)
	authService.Capabilities = handler.GlobalCapabilities

	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", handleHealthz)
	authService.Register(mux)
	handler.Register(mux, authService.Require)
	mux.Handle("/", web.NewStaticHandler())

	cop := http.NewCrossOriginProtection()
	if cfg.PublicURL != "" {
		if err := cop.AddTrustedOrigin(cfg.PublicURL); err != nil {
			slog.Warn("ignoring PUBLIC_URL as a trusted origin", "error", err)
		}
	}

	return &http.Server{
		Addr:              cfg.Addr,
		Handler:           securityHeaders(cop.Handler(mux)),
		ReadHeaderTimeout: 5 * time.Second,
	}
}

func securityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; frame-ancestors 'none'")
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "same-origin")
		next.ServeHTTP(w, r)
	})
}
