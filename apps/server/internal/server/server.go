package server

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"net/http"
	"strings"
	"time"

	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"
	"sigs.k8s.io/controller-runtime/pkg/client"

	"github.com/moonrakeproject/moonrake/apps/server/internal/api"
	"github.com/moonrakeproject/moonrake/apps/server/internal/auth"
	"github.com/moonrakeproject/moonrake/apps/server/internal/pluginrpc"
	"github.com/moonrakeproject/moonrake/apps/server/internal/web"
	"github.com/moonrakeproject/moonrake/packages/core/bus/memory"
	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/packages/core/oci"
	k8sruntime "github.com/moonrakeproject/moonrake/runtimes/kubernetes"
	k8ssettings "github.com/moonrakeproject/moonrake/runtimes/kubernetes/settings"
	"github.com/moonrakeproject/moonrake/state/crd"
)

// RouteRegistrar mounts additional HTTP routes onto the server mux.
// Use require to guard routes with Moonrake session authentication.
type RouteRegistrar func(mux *http.ServeMux, require func(http.Handler) http.Handler)

type options struct {
	state       driver.State
	runtime     driver.Runtime
	bus         driver.Bus
	auditSink   driver.AuditSink
	deployGate  driver.DeployGate
	webHandler  http.Handler
	extraRoutes []RouteRegistrar
	features    func(context.Context) map[string]bool
}

// Option customizes a Moonrake server constructed with Run or New.
type Option func(*options)

// WithState overrides the default Kubernetes CRD State store.
func WithState(state driver.State) Option {
	return func(o *options) { o.state = state }
}

// WithRuntime overrides the default Kubernetes Runtime adapter.
func WithRuntime(rt driver.Runtime) Option {
	return func(o *options) { o.runtime = rt }
}

// WithBus overrides the default in-memory pub/sub Bus (for example with NATS).
func WithBus(b driver.Bus) Option {
	return func(o *options) { o.bus = b }
}

// WithAuditSink registers an AuditSink to receive all API and plugin action audit events.
func WithAuditSink(sink driver.AuditSink) Option {
	return func(o *options) { o.auditSink = sink }
}

// WithDeployGate registers a DeployGate evaluated before changeset deploys and image promotions.
func WithDeployGate(gate driver.DeployGate) Option {
	return func(o *options) { o.deployGate = gate }
}

// WithWebHandler overrides the static web UI handler mounted at "/".
func WithWebHandler(h http.Handler) Option {
	return func(o *options) { o.webHandler = h }
}

// WithExtraRoutes registers additional HTTP routes onto the server mux.
func WithExtraRoutes(reg RouteRegistrar) Option {
	return func(o *options) {
		if reg != nil {
			o.extraRoutes = append(o.extraRoutes, reg)
		}
	}
}

// WithFeatures advertises static extension feature flags on GET /api/auth/me.
func WithFeatures(features map[string]bool) Option {
	cloned := maps.Clone(features)
	return func(o *options) {
		o.features = func(context.Context) map[string]bool {
			return maps.Clone(cloned)
		}
	}
}

// WithFeaturesFunc advertises dynamic extension feature flags on GET /api/auth/me.
func WithFeaturesFunc(fn func(context.Context) map[string]bool) Option {
	return func(o *options) { o.features = fn }
}

func resolveOptions(opts []Option) options {
	var o options
	for _, opt := range opts {
		if opt != nil {
			opt(&o)
		}
	}
	return o
}

// Run starts the backend and blocks until ctx ends. It refuses to start
// without a configured State and Runtime backend, because logins and
// authorization depend on them.
func Run(ctx context.Context, opts ...Option) error {
	cfg, err := LoadConfig()
	if err != nil {
		return fmt.Errorf("config: %w", err)
	}
	o := resolveOptions(opts)
	state, rt := o.state, o.runtime
	var settingsStore *k8ssettings.Store
	if state == nil || rt == nil {
		k8sState, k8sRt, k8sSettings, err := connectKubernetes(cfg)
		if err != nil {
			return fmt.Errorf("connect to kubernetes: %w", err)
		}
		if state == nil {
			state = k8sState
		}
		if rt == nil {
			rt = k8sRt
		}
		settingsStore = k8sSettings
	}
	authService, err := newAuthService(ctx, cfg, state.SystemSecrets())
	if err != nil {
		return err
	}
	if settingsStore != nil {
		authService.TokenForwardingActive = func(ctx context.Context) bool {
			mode, err := settingsStore.GetAuthMode(ctx)
			return err == nil && mode == k8ssettings.AuthModeTokenForwarding
		}
	}

	srv := New(cfg, authService, state, rt, opts...)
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

func connectKubernetes(cfg Config) (driver.State, driver.Runtime, *k8ssettings.Store, error) {
	restCfg, err := loadRestConfig(cfg.KubeconfigPath)
	if err != nil {
		return nil, nil, nil, fmt.Errorf("load kube config: %w", err)
	}
	// Every API request is authorized with SubjectAccessReviews, often several
	// per request, so client-go's default limit of 5 requests per second would
	// queue them. The API server answers them cheaply.
	restCfg.QPS = 100
	restCfg.Burst = 200

	scheme := crd.NewScheme()
	discovery, err := client.NewWithWatch(restCfg, client.Options{Scheme: scheme})
	if err != nil {
		return nil, nil, nil, fmt.Errorf("create controller-runtime client: %w", err)
	}
	cs, err := kubernetes.NewForConfig(restCfg)
	if err != nil {
		return nil, nil, nil, fmt.Errorf("create kubernetes clientset: %w", err)
	}
	users, err := crd.NewClientFactory(restCfg, scheme)
	if err != nil {
		return nil, nil, nil, fmt.Errorf("create user client factory: %w", err)
	}

	clientsetFor := func(ctx context.Context) (kubernetes.Interface, error) {
		uc, err := users.ForContext(ctx)
		if err != nil {
			return nil, crd.MapError(err)
		}
		return uc.Clientset, nil
	}
	bearerClientset := func(token string) (kubernetes.Interface, error) {
		uc, err := users.ForBearerToken(token)
		if err != nil {
			return nil, err
		}
		return uc.Clientset, nil
	}

	settingsStore := k8ssettings.NewStore(k8ssettings.Config{
		SAClientset:     cs,
		ClientsetFor:    clientsetFor,
		BearerClientset: bearerClientset,
		Namespace:       cfg.OperatorNamespace,
		CacheTTL:        k8ssettings.DefaultCacheTTL,
		OIDCEnabled:     cfg.OIDC != nil,
	})
	users.SetAuthModeProvider(crd.AuthModeFunc(func(ctx context.Context) (crd.AuthMode, error) {
		mode, err := settingsStore.GetAuthMode(ctx)
		return crd.AuthMode(mode), err
	}))

	state := crd.NewStore(crd.Options{
		Discovery:         discovery,
		Clientset:         cs,
		Users:             users,
		OperatorNamespace: cfg.OperatorNamespace,
		SARCacheTTL:       cfg.SARCacheTTL,
	})
	rt := k8sruntime.New(k8sruntime.Config{
		ClientsetFor: clientsetFor,
		Settings:     settingsStore,
	})
	return state, rt, settingsStore, nil
}

func loadRestConfig(path string) (*rest.Config, error) {
	if path != "" {
		return clientcmd.BuildConfigFromFlags("", path)
	}
	return rest.InClusterConfig()
}

// newAuthService loads the session keys and, when enabled, the admin
// password from the state secret store, creating them on first start.
func newAuthService(ctx context.Context, cfg Config, secrets driver.SystemSecretStore) (*auth.Service, error) {
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()

	current, previous, err := auth.LoadOrCreateSessionKeys(ctx, secrets, cfg.SessionSecret)
	if err != nil {
		return nil, err
	}
	codec, err := auth.NewCodec(current, previous, cfg.SessionTTL, cfg.SecureCookies())
	if err != nil {
		return nil, err
	}
	s := &auth.Service{Codec: codec, AdminUser: cfg.AdminUser}

	if cfg.AdminEnabled {
		password, err := auth.LoadOrCreatePassword(ctx, secrets, cfg.AdminSecret)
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
func New(cfg Config, authService *auth.Service, state driver.State, rt driver.Runtime, opts ...Option) *http.Server {
	o := resolveOptions(opts)
	adminCfg := api.AdminSettingsConfig{
		OIDCConfigured: authService.OIDC != nil,
	}
	if cfg.OIDC != nil {
		adminCfg.OIDCUsernamePrefix = cfg.OIDC.Claims.UsernamePrefix
		adminCfg.OIDCGroupsPrefix = cfg.OIDC.Claims.GroupsPrefix
	}

	pluginPuller := oci.NewPuller(cfg.PluginCacheDir)
	pluginPuller.Insecure = cfg.PluginOCIInsecure

	eventBus := o.bus
	ownsBus := false
	if eventBus == nil {
		eventBus = memory.New()
		ownsBus = true
	}
	handlerOpts := []api.Option{
		api.WithBus(eventBus),
		api.WithAdminSettings(adminCfg),
		api.WithPluginRegistry(pluginPuller),
	}
	if o.auditSink != nil {
		handlerOpts = append(handlerOpts, api.WithAuditSink(o.auditSink))
	}
	if o.deployGate != nil {
		handlerOpts = append(handlerOpts, api.WithDeployGate(o.deployGate))
	}
	if state != nil {
		handlerOpts = append(handlerOpts, api.WithActionProxy(
			pluginrpc.NewProxy(pluginrpc.NewSecretTokenProvider(state.SystemSecrets())),
		))
	}
	if cfg.InternalURL != "" {
		handlerOpts = append(handlerOpts, api.WithInternalURL(cfg.InternalURL))
	}
	if len(cfg.PlatformCallbackKey) > 0 {
		handlerOpts = append(handlerOpts, api.WithPlatformCallbackKey(cfg.PlatformCallbackKey))
	}

	handler := api.New(state, rt, handlerOpts...)
	authService.Capabilities = handler.GlobalCapabilities
	if o.features != nil {
		authService.Features = o.features
	}

	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", handleHealthz)
	authService.Register(mux)
	handler.Register(mux, authService.Require)
	for _, reg := range o.extraRoutes {
		reg(mux, authService.Require)
	}
	webHandler := o.webHandler
	if webHandler == nil {
		webHandler = web.NewStaticHandler()
	}
	mux.Handle("/", webHandler)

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

	srv := &http.Server{
		Addr:              cfg.Addr,
		Handler:           securityHeaders(csrfProtect(cop, sessionCookie, mux)),
		ReadHeaderTimeout: 5 * time.Second,
	}
	if ownsBus {
		srv.RegisterOnShutdown(func() {
			_ = eventBus.Close()
		})
	}
	return srv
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
