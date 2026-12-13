// Command operator runs the Moonrake operator.
package main

import (
	"flag"
	"fmt"
	"os"
	"strconv"
	"strings"

	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/types"
	utilruntime "k8s.io/apimachinery/pkg/util/runtime"
	clientgoscheme "k8s.io/client-go/kubernetes/scheme"
	ctrl "sigs.k8s.io/controller-runtime"
	"sigs.k8s.io/controller-runtime/pkg/healthz"
	"sigs.k8s.io/controller-runtime/pkg/log/zap"
	metricsserver "sigs.k8s.io/controller-runtime/pkg/metrics/server"
	gatewayv1 "sigs.k8s.io/gateway-api/apis/v1"

	"github.com/moonrakeproject/moonrake/runtimes/kubernetes/operator/internal/controller"
	"github.com/moonrakeproject/moonrake/runtimes/kubernetes/operator/internal/registry"
	"github.com/moonrakeproject/moonrake/runtimes/kubernetes/operator/internal/webhook"
	moonrakev1alpha1 "github.com/moonrakeproject/moonrake/state/crd/api/v1alpha1"
)

func main() {
	var metricsAddr, probeAddr string
	var leaderElect bool
	var webhookAddr string
	flag.StringVar(&webhookAddr, "webhook-bind-address", ":9000", "Address the GitHub webhook receiver binds to; 0 disables it.")
	opts := controller.Options{}
	flag.StringVar(&opts.OperatorNamespace, "operator-namespace", envOr("POD_NAMESPACE", "moonrake"),
		"Namespace holding shared registry Secrets, used by Components with pullSecret scope Cluster.")
	flag.StringVar(&opts.PluginCacheDir, "plugin-cache-dir", controller.DefaultPluginCacheDir,
		"Local directory where unpacked OCI plugin artifacts are cached by digest.")
	flag.BoolVar(&opts.PluginOCIInsecure, "plugin-oci-insecure", envBool("MOONRAKE_PLUGIN_OCI_INSECURE", false),
		"Allow plain-HTTP OCI plugin registries (opt-in for local development/E2E only; default false enforces HTTPS).")
	var uiServiceAccount string
	flag.StringVar(&uiServiceAccount, "ui-service-account", envOr("UI_SERVICE_ACCOUNT", ""),
		"UI backend ServiceAccount as namespace/name, granted least-privilege read access to plugin token Secrets and component outputs Secrets; defaults to <operator-namespace>/moonrake-ui.")
	var gateway string
	flag.StringVar(&gateway, "gateway", "",
		"Gateway API Gateway that instance domains attach to, as namespace/name or namespace/name/listener.")
	flag.StringVar(&opts.CoreProviders.DatabasePostgres, "database-provider", envOr("MOONRAKE_DATABASE_PROVIDER", "statefulset"),
		"Kubernetes provider for core database (engine: postgres): statefulset or cnpg.")
	flag.StringVar(&opts.CoreProviders.KV, "kv-provider", envOr("MOONRAKE_KV_PROVIDER", "valkey"),
		"Kubernetes provider for core kv: valkey.")
	flag.StringVar(&opts.CoreProviders.ObjectStorage, "object-storage-provider", envOr("MOONRAKE_OBJECT_STORAGE_PROVIDER", "seaweedfs"),
		"Kubernetes provider for core object-storage: seaweedfs.")
	flag.StringVar(&metricsAddr, "metrics-bind-address", ":8080", "Address the metrics endpoint binds to; 0 disables it.")
	flag.StringVar(&probeAddr, "health-probe-bind-address", ":8081", "Address the health probe endpoint binds to.")
	flag.BoolVar(&leaderElect, "leader-elect", false, "Enable leader election so only one replica reconciles.")
	zapOpts := zap.Options{}
	zapOpts.BindFlags(flag.CommandLine)
	flag.Parse()

	ctrl.SetLogger(zap.New(zap.UseFlagOptions(&zapOpts)))
	log := ctrl.Log.WithName("setup")

	var err error
	if opts.Gateway, err = controller.ParseGateway(gateway); err != nil {
		log.Error(err, "parse --gateway")
		os.Exit(1)
	}
	if opts.UIServiceAccount, err = parseNamespacedName(uiServiceAccount); err != nil {
		log.Error(err, "parse --ui-service-account")
		os.Exit(1)
	}

	scheme := runtime.NewScheme()
	utilruntime.Must(clientgoscheme.AddToScheme(scheme))
	utilruntime.Must(moonrakev1alpha1.AddToScheme(scheme))
	utilruntime.Must(gatewayv1.Install(scheme))

	mgr, err := ctrl.NewManager(ctrl.GetConfigOrDie(), ctrl.Options{
		Scheme:                 scheme,
		Metrics:                metricsserver.Options{BindAddress: metricsAddr},
		HealthProbeBindAddress: probeAddr,
		LeaderElection:         leaderElect,
		LeaderElectionID:       "operator.moonrake.io",
		// The process exits right after the manager stops, so releasing the
		// lease on shutdown is safe and lets a new pod take over at once.
		LeaderElectionReleaseOnCancel: true,
		Cache:                         controller.CacheOptions(),
	})
	if err != nil {
		log.Error(err, "create manager")
		os.Exit(1)
	}

	ctx := ctrl.SetupSignalHandler()
	if err := controller.Setup(mgr, opts, registry.Resolver{}); err != nil {
		log.Error(err, "set up controllers")
		os.Exit(1)
	}

	if webhookAddr != "0" {
		receiver := &webhook.Receiver{
			Client:    mgr.GetClient(),
			APIReader: mgr.GetAPIReader(),
			Recorder:  mgr.GetEventRecorder("moonrake-webhook"),
		}
		if err := mgr.Add(&webhook.Server{Addr: webhookAddr, Receiver: receiver}); err != nil {
			log.Error(err, "add webhook server")
			os.Exit(1)
		}
	}

	if err := mgr.AddHealthzCheck("healthz", healthz.Ping); err != nil {
		log.Error(err, "add health check")
		os.Exit(1)
	}
	if err := mgr.AddReadyzCheck("readyz", healthz.Ping); err != nil {
		log.Error(err, "add ready check")
		os.Exit(1)
	}

	log.Info("starting manager")
	if err := mgr.Start(ctx); err != nil {
		log.Error(err, "run manager")
		os.Exit(1)
	}
}

// parseNamespacedName parses "namespace/name"; empty is allowed.
func parseNamespacedName(s string) (types.NamespacedName, error) {
	if s == "" {
		return types.NamespacedName{}, nil
	}
	ns, name, ok := strings.Cut(s, "/")
	if !ok || ns == "" || name == "" || strings.Contains(name, "/") {
		return types.NamespacedName{}, fmt.Errorf("%q must be namespace/name", s)
	}
	return types.NamespacedName{Namespace: ns, Name: name}, nil
}

func envOr(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

func envBool(key string, fallback bool) bool {
	v := os.Getenv(key)
	if v == "" {
		return fallback
	}
	b, err := strconv.ParseBool(v)
	if err != nil {
		return fallback
	}
	return b
}
