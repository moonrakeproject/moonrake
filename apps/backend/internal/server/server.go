package server

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"k8s.io/client-go/kubernetes"

	"github.com/moonrakeproject/moonrake/apps/backend/internal/api"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/auth"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/authz"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/kube"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/oci"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/pluginrpc"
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

	pluginPuller := oci.NewPuller(cfg.PluginCacheDir)
	pluginPuller.Insecure = cfg.PluginOCIInsecure

	handlerOpts := []api.Option{
		api.WithAdminSettings(adminCfg),
		api.WithPluginRegistry(pluginPuller),
		api.WithActionProxy(pluginrpc.NewProxy(&pluginrpc.KubeTokenProvider{Reader: clients.Client})),
	}
	if cfg.InternalURL != "" {
		handlerOpts = append(handlerOpts, api.WithInternalURL(cfg.InternalURL))
	}
	if len(cfg.PlatformCallbackKey) > 0 {
		handlerOpts = append(handlerOpts, api.WithPlatformCallbackKey(cfg.PlatformCallbackKey))
	}

	handler := api.New(
		clients.Client,
		clients.Users,
		authz.NewSAR(clients.Clientset, cfg.SARCacheTTL),
		cfg.OperatorNamespace,
		handlerOpts...,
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

	sessionCookie := ""
	if authService != nil && authService.Codec != nil {
		sessionCookie = authService.Codec.SessionCookie()
	}

	return &http.Server{
		Addr:              cfg.Addr,
		Handler:           securityHeaders(csrfProtect(cop, sessionCookie, mux)),
		ReadHeaderTimeout: 5 * time.Second,
	}
}

// csrfProtect enforces CrossOriginProtection on browser cookie sessions while
// allowing non-cookie CLI requests authenticated with an Authorization: Bearer
// header.
func csrfProtect(cop *http.CrossOriginProtection, sessionCookie string, next http.Handler) http.Handler {
	protected := cop.Handler(next)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if hasBearerAuth(r) && !hasSessionCookie(r, sessionCookie) {
			next.ServeHTTP(w, r)
			return
		}
		protected.ServeHTTP(w, r)
	})
}

func hasBearerAuth(r *http.Request) bool {
	h := strings.TrimSpace(r.Header.Get("Authorization"))
	if len(h) < len("Bearer ") {
		return false
	}
	scheme, token, ok := strings.Cut(h, " ")
	return ok && strings.EqualFold(scheme, "Bearer") && strings.TrimSpace(token) != ""
}

func hasSessionCookie(r *http.Request, name string) bool {
	if name == "" {
		return false
	}
	_, err := r.Cookie(name)
	return err == nil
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
