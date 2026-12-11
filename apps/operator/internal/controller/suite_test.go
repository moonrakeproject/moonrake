package controller_test

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	ggcrregistry "github.com/google/go-containerregistry/pkg/registry"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/types"
	utilruntime "k8s.io/apimachinery/pkg/util/runtime"
	utilyaml "k8s.io/apimachinery/pkg/util/yaml"
	"k8s.io/client-go/kubernetes"
	clientgoscheme "k8s.io/client-go/kubernetes/scheme"
	ctrl "sigs.k8s.io/controller-runtime"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/envtest"
	"sigs.k8s.io/controller-runtime/pkg/log/zap"
	metricsserver "sigs.k8s.io/controller-runtime/pkg/metrics/server"
	gatewayv1 "sigs.k8s.io/gateway-api/apis/v1"

	v1alpha1 "github.com/moonrakeproject/moonrake/apps/operator/api/v1alpha1"
	"github.com/moonrakeproject/moonrake/apps/operator/internal/controller"
	"github.com/moonrakeproject/moonrake/apps/operator/internal/helm"
	"github.com/moonrakeproject/moonrake/apps/operator/internal/oci"
	"github.com/moonrakeproject/moonrake/apps/operator/internal/registry"
)

// envtest runs only the API server and etcd: there is no garbage collector
// and no namespace controller, so tests check owner references and finish
// namespace deletion themselves.
var (
	k8s       client.Client
	clientset *kubernetes.Clientset
	// registryHost is an in-memory OCI registry, e.g. 127.0.0.1:12345.
	registryHost       string
	fakeHelm           *fakeHelmRunner
	fakePluginBackends *pluginBackendRouter
)

// pluginBackendRouter routes in-cluster plugin backend URLs (such as
// http://migdb.moonrake-plugin-migdb.svc:8080) to per-test httptest handlers.
type pluginBackendRouter struct {
	mu       sync.RWMutex
	handlers map[string]http.Handler
}

func newPluginBackendRouter() *pluginBackendRouter {
	return &pluginBackendRouter{handlers: map[string]http.Handler{}}
}

func (r *pluginBackendRouter) register(host string, h http.Handler) func() {
	r.mu.Lock()
	r.handlers[host] = h
	r.mu.Unlock()
	return func() {
		r.mu.Lock()
		delete(r.handlers, host)
		r.mu.Unlock()
	}
}

func (r *pluginBackendRouter) RoundTrip(req *http.Request) (*http.Response, error) {
	r.mu.RLock()
	h := r.handlers[req.URL.Host]
	r.mu.RUnlock()
	if h == nil {
		return nil, fmt.Errorf("no test plugin backend registered for %q", req.URL.Host)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec.Result(), nil
}

type fakeHelmRunner struct {
	mu         sync.Mutex
	installs   map[string][]helm.ReleaseArgs
	uninstalls map[string]int
}

func newFakeHelmRunner() *fakeHelmRunner {
	return &fakeHelmRunner{
		installs:   map[string][]helm.ReleaseArgs{},
		uninstalls: map[string]int{},
	}
}

func (f *fakeHelmRunner) InstallOrUpgrade(_ context.Context, args helm.ReleaseArgs) (*helm.ReleaseInfo, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	key := args.Namespace + "/" + args.ReleaseName
	f.installs[key] = append(f.installs[key], args)
	return &helm.ReleaseInfo{
		Name:         args.ReleaseName,
		Namespace:    args.Namespace,
		Version:      len(f.installs[key]),
		Status:       "deployed",
		ChartVersion: "1.0.0",
	}, nil
}

func (f *fakeHelmRunner) Uninstall(_ context.Context, namespace, releaseName string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	key := namespace + "/" + releaseName
	f.uninstalls[key]++
	return nil
}

func (f *fakeHelmRunner) installCalls(namespace, releaseName string) []helm.ReleaseArgs {
	f.mu.Lock()
	defer f.mu.Unlock()
	src := f.installs[namespace+"/"+releaseName]
	out := make([]helm.ReleaseArgs, len(src))
	copy(out, src)
	return out
}

func (f *fakeHelmRunner) uninstallCount(namespace, releaseName string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.uninstalls[namespace+"/"+releaseName]
}

// testOptions are the reconciler options the tests run with.
var testOptions = controller.Options{
	OperatorNamespace: "moonrake",
	UIServiceAccount:  types.NamespacedName{Namespace: "moonrake", Name: "moonrake-ui"},
	Gateway:           controller.Gateway{Namespace: "gateway-system", Name: "public"},
}

func TestMain(m *testing.M) {
	os.Exit(run(m))
}

func run(m *testing.M) int {
	ctrl.SetLogger(zap.New(zap.UseDevMode(true), zap.WriteTo(os.Stderr)))

	gatewayCRDs, err := gatewayAPICRDs()
	if err != nil {
		fmt.Fprintf(os.Stderr, "find gateway api crds: %v\n", err)
		return 1
	}
	env := &envtest.Environment{
		CRDDirectoryPaths:     []string{"../../config/crd/bases", gatewayCRDs},
		ErrorIfCRDPathMissing: true,
		BinaryAssetsDirectory: localAssets(),
	}
	cfg, err := env.Start()
	if err != nil {
		fmt.Fprintf(os.Stderr, "start envtest (run `make test` or set KUBEBUILDER_ASSETS): %v\n", err)
		return 1
	}
	defer func() { _ = env.Stop() }()

	scheme := runtime.NewScheme()
	utilruntime.Must(clientgoscheme.AddToScheme(scheme))
	utilruntime.Must(v1alpha1.AddToScheme(scheme))
	utilruntime.Must(gatewayv1.Install(scheme))

	mgr, err := ctrl.NewManager(cfg, ctrl.Options{
		Scheme:  scheme,
		Metrics: metricsserver.Options{BindAddress: "0"},
		Cache:   controller.CacheOptions(),
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "create manager: %v\n", err)
		return 1
	}
	reg := httptest.NewServer(ggcrregistry.New(ggcrregistry.Logger(log.New(io.Discard, "", 0))))
	defer reg.Close()
	registryHost = strings.TrimPrefix(reg.URL, "http://")

	pluginCacheDir, err := os.MkdirTemp("", "moonrake-plugin-cache-*")
	if err != nil {
		fmt.Fprintf(os.Stderr, "create plugin cache dir: %v\n", err)
		return 1
	}
	defer func() { _ = os.RemoveAll(pluginCacheDir) }()

	fakeHelm = newFakeHelmRunner()
	fakePluginBackends = newPluginBackendRouter()
	opts := testOptions
	opts.PluginCacheDir = pluginCacheDir
	opts.PluginPuller = &oci.Puller{
		CacheDir:            pluginCacheDir,
		SupportedAPIVersion: oci.DefaultSupportedAPIVersion,
		Insecure:            true,
	}
	opts.HelmRunner = fakeHelm
	opts.MigrateHTTPClient = &http.Client{Transport: fakePluginBackends}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	if err := controller.Setup(mgr, opts, registry.Resolver{Insecure: true}); err != nil {
		fmt.Fprintf(os.Stderr, "set up controllers: %v\n", err)
		return 1
	}
	go func() {
		if err := mgr.Start(ctx); err != nil {
			fmt.Fprintf(os.Stderr, "run manager: %v\n", err)
		}
	}()

	// Tests read straight from the API server, not the manager's cache.
	if k8s, err = client.New(cfg, client.Options{Scheme: scheme}); err != nil {
		fmt.Fprintf(os.Stderr, "create client: %v\n", err)
		return 1
	}
	if clientset, err = kubernetes.NewForConfig(cfg); err != nil {
		fmt.Fprintf(os.Stderr, "create clientset: %v\n", err)
		return 1
	}
	for _, obj := range fixtures() {
		if err := k8s.Create(ctx, obj); err != nil {
			fmt.Fprintf(os.Stderr, "create %s: %v\n", obj.GetName(), err)
			return 1
		}
	}
	if err := installPolicies(ctx); err != nil {
		fmt.Fprintf(os.Stderr, "install admission policies: %v\n", err)
		return 1
	}
	return m.Run()
}

// installPolicies applies the admission policies the chart ships, so tests
// create objects the way a real cluster accepts them.
func installPolicies(ctx context.Context) error {
	files, err := filepath.Glob("../../config/policy/*.yaml")
	if err != nil {
		return err
	}
	for _, file := range files {
		f, err := os.Open(file)
		if err != nil {
			return err
		}
		dec := utilyaml.NewYAMLOrJSONDecoder(f, 4096)
		for {
			var m map[string]any
			if err := dec.Decode(&m); err != nil {
				_ = f.Close()
				if errors.Is(err, io.EOF) {
					break
				}
				return fmt.Errorf("decode %s: %w", file, err)
			}
			if m == nil {
				continue
			}
			if err := k8s.Create(ctx, &unstructured.Unstructured{Object: m}); err != nil {
				_ = f.Close()
				return fmt.Errorf("%s: %w", file, err)
			}
		}
	}

	probe := func() *v1alpha1.Environment {
		return &v1alpha1.Environment{ObjectMeta: metav1.ObjectMeta{Name: "policy-probe", Namespace: "default"}}
	}
	deadline := time.Now().Add(time.Minute)
	for time.Now().Before(deadline) {
		err := k8s.Create(ctx, probe())
		if err != nil && strings.Contains(err.Error(), "must be created in a Moonrake project namespace") {
			return nil
		}
		if err == nil {
			_ = k8s.Delete(ctx, probe())
		}
		time.Sleep(500 * time.Millisecond)
	}
	return errors.New("admission policies not enforced after a minute")
}

// fixtures are the operator namespace and a Gateway with an HTTP listener
// and an HTTPS listener for *.dom.test.
func fixtures() []client.Object {
	gw := testOptions.Gateway
	wildcard := gatewayv1.Hostname("*.dom.test")
	return []client.Object{
		&corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: testOptions.OperatorNamespace}},
		&corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: gw.Namespace}},
		&gatewayv1.Gateway{
			ObjectMeta: metav1.ObjectMeta{Namespace: gw.Namespace, Name: gw.Name},
			Spec: gatewayv1.GatewaySpec{
				GatewayClassName: "example",
				Listeners: []gatewayv1.Listener{
					{Name: "http", Protocol: gatewayv1.HTTPProtocolType, Port: 80},
					{
						Name: "https", Protocol: gatewayv1.HTTPSProtocolType, Port: 443, Hostname: &wildcard,
						TLS: &gatewayv1.ListenerTLSConfig{CertificateRefs: []gatewayv1.SecretObjectReference{{Name: "dom-test-tls"}}},
					},
				},
			},
		},
	}
}

// gatewayAPICRDs is the directory of the standard Gateway API CRDs in the
// module cache.
func gatewayAPICRDs() (string, error) {
	out, err := exec.Command("go", "list", "-m", "-f", "{{.Dir}}", "sigs.k8s.io/gateway-api").Output()
	if err != nil {
		return "", err
	}
	return filepath.Join(strings.TrimSpace(string(out)), "config", "crd", "standard"), nil
}

func localAssets() string {
	dirs, _ := filepath.Glob("../../bin/k8s/*")
	if len(dirs) == 0 {
		return ""
	}
	return dirs[len(dirs)-1]
}

// eventually retries check until it returns nil or fifteen seconds pass.
func eventually(t *testing.T, check func() error) {
	t.Helper()
	deadline := time.Now().Add(15 * time.Second)
	for {
		err := check()
		if err == nil {
			return
		}
		if time.Now().After(deadline) {
			t.Fatal(err)
		}
		time.Sleep(100 * time.Millisecond)
	}
}
