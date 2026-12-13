package v1alpha1_test

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	apiextensionsv1 "k8s.io/apiextensions-apiserver/pkg/apis/apiextensions/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	utilruntime "k8s.io/apimachinery/pkg/util/runtime"
	utilyaml "k8s.io/apimachinery/pkg/util/yaml"
	clientgoscheme "k8s.io/client-go/kubernetes/scheme"
	"k8s.io/client-go/rest"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/envtest"
	"sigs.k8s.io/yaml"

	v1alpha1 "github.com/moonrakeproject/moonrake/state/crd/api/v1alpha1"
)

const (
	crdDir    = "../../crds"
	policyDir = "../../../../runtimes/kubernetes/operator/config/policy"
	sampleDir = "../../../../runtimes/kubernetes/operator/config/samples"
)

// Project and Environment namespaces the fixtures and samples live in. No
// controllers run in these tests, so they are created up front with the
// labels the operator would set.
var fixtureNamespaces = map[string]map[string]string{
	"acme":            projectLabels("acme"),
	"acme-staging":    environmentLabels("acme", "staging"),
	"acme-production": environmentLabels("acme", "production"),
	"demo":            projectLabels("demo"),
	"demo-staging":    environmentLabels("demo", "staging"),
	"demo-production": environmentLabels("demo", "production"),
}

var (
	k8s     client.Client
	restCfg *rest.Config
	scheme  *runtime.Scheme
)

func TestMain(m *testing.M) {
	os.Exit(run(m))
}

func run(m *testing.M) int {
	env := &envtest.Environment{
		CRDDirectoryPaths:     []string{crdDir},
		ErrorIfCRDPathMissing: true,
		BinaryAssetsDirectory: localAssets(),
	}
	cfg, err := env.Start()
	if err != nil {
		fmt.Fprintf(os.Stderr, "start envtest (run `make test` or set KUBEBUILDER_ASSETS): %v\n", err)
		return 1
	}
	defer func() { _ = env.Stop() }()

	restCfg = cfg
	scheme = runtime.NewScheme()
	utilruntime.Must(clientgoscheme.AddToScheme(scheme))
	utilruntime.Must(v1alpha1.AddToScheme(scheme))
	k8s, err = client.New(cfg, client.Options{Scheme: scheme})
	if err != nil {
		fmt.Fprintf(os.Stderr, "create client: %v\n", err)
		return 1
	}

	ctx := context.Background()
	for name, labels := range fixtureNamespaces {
		ns := &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: name, Labels: labels}}
		if err := k8s.Create(ctx, ns); err != nil {
			fmt.Fprintf(os.Stderr, "create namespace %s: %v\n", name, err)
			return 1
		}
	}
	if err := installPolicies(ctx); err != nil {
		fmt.Fprintf(os.Stderr, "install admission policies: %v\n", err)
		return 1
	}
	return m.Run()
}

func projectLabels(project string) map[string]string {
	return map[string]string{
		v1alpha1.LabelManagedBy: v1alpha1.ManagedByValue,
		v1alpha1.LabelProject:   project,
	}
}

func environmentLabels(project, env string) map[string]string {
	labels := projectLabels(project)
	labels[v1alpha1.LabelEnvironment] = env
	return labels
}

// installPolicies applies the ValidatingAdmissionPolicies in config/policy
// and waits until the API server enforces them.
func installPolicies(ctx context.Context) error {
	files, err := filepath.Glob(filepath.Join(policyDir, "*.yaml"))
	if err != nil {
		return err
	}
	for _, file := range files {
		objs, err := decodeFile(file)
		if err != nil {
			return err
		}
		for _, obj := range objs {
			if err := k8s.Create(ctx, obj); err != nil {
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

// localAssets returns the envtest binaries downloaded into
// runtimes/kubernetes/bin by `make setup-envtest`, used when KUBEBUILDER_ASSETS
// is unset.
func localAssets() string {
	if os.Getenv("KUBEBUILDER_ASSETS") != "" {
		return ""
	}
	dirs, _ := filepath.Glob("../../../../runtimes/kubernetes/bin/k8s/*")
	if len(dirs) == 0 {
		return ""
	}
	return dirs[len(dirs)-1]
}

// Valid fixtures and the samples in config/samples must all be accepted.
func TestValidFixtures(t *testing.T) {
	samples, err := filepath.Glob(filepath.Join(sampleDir, "*", "*.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	for _, file := range append(fixtureFiles(t, "valid"), samples...) {
		t.Run(filepath.ToSlash(file), func(t *testing.T) {
			for _, obj := range readObjects(t, file) {
				if err := k8s.Create(t.Context(), obj); err != nil {
					t.Errorf("create %s %s: %v", obj.GetKind(), obj.GetName(), err)
				}
			}
		})
	}
}

// Each invalid fixture holds one object and starts with "# error: <text>",
// the text the API server must reject it with.
func TestInvalidFixtures(t *testing.T) {
	for _, file := range fixtureFiles(t, "invalid") {
		t.Run(filepath.Base(file), func(t *testing.T) {
			want := expectedError(t, file)
			objs := readObjects(t, file)
			if len(objs) != 1 {
				t.Fatalf("want 1 object, got %d", len(objs))
			}
			assertRejected(t, k8s.Create(t.Context(), objs[0]), want)
		})
	}
}

func TestImmutableFields(t *testing.T) {
	inst := &v1alpha1.Instance{
		ObjectMeta: metav1.ObjectMeta{Name: "imm-worker", Namespace: "acme-staging"},
		Spec: v1alpha1.InstanceSpec{
			Component: "imm-worker",
			Release:   v1alpha1.Release{Type: v1alpha1.ReleaseTrack},
		},
	}
	mustCreate(t, inst)
	inst.Spec.Component = "imm-other"
	assertRejected(t, k8s.Update(t.Context(), inst), "component is immutable")
}

func TestComponentDefaults(t *testing.T) {
	comp := minimalComponent("dflt-api", "acme")
	comp.Spec.Source.Trigger = &v1alpha1.Trigger{
		Type: v1alpha1.TriggerGitHubWebhook,
		Config: v1alpha1.TriggerConfig{
			SecretRef: v1alpha1.SecretKeyRef{Name: "github-webhook", Key: "secret"},
		},
	}
	mustCreate(t, comp)

	var got v1alpha1.Component
	if err := k8s.Get(t.Context(), client.ObjectKeyFromObject(comp), &got); err != nil {
		t.Fatal(err)
	}
	if got.Spec.Source.Config.Tag != "latest" {
		t.Errorf("tag = %q, want latest", got.Spec.Source.Config.Tag)
	}
	if got.Spec.Source.Config.PullSecret != nil {
		t.Errorf("pullSecret = %v, want unset", got.Spec.Source.Config.PullSecret)
	}
	if got.Spec.Replicas == nil || *got.Spec.Replicas != 1 {
		t.Errorf("replicas = %v, want 1", got.Spec.Replicas)
	}
	events := got.Spec.Source.Trigger.Config.Events
	if !slices.Equal(events, []v1alpha1.WebhookEvent{v1alpha1.EventRegistryPackage}) {
		t.Errorf("events = %v, want [registry_package]", events)
	}
}

func TestPullSecretScopeDefault(t *testing.T) {
	comp := minimalComponent("scope-api", "acme")
	comp.Spec.Source.Config.PullSecret = &v1alpha1.PullSecretRef{Name: "ghcr"}
	mustCreate(t, comp)

	var got v1alpha1.Component
	if err := k8s.Get(t.Context(), client.ObjectKeyFromObject(comp), &got); err != nil {
		t.Fatal(err)
	}
	if got.Spec.Source.Config.PullSecret.Scope != v1alpha1.RegistryProject {
		t.Errorf("scope = %q, want Project", got.Spec.Source.Config.PullSecret.Scope)
	}
}

func TestPluginDefaults(t *testing.T) {
	p := &v1alpha1.Plugin{
		ObjectMeta: metav1.ObjectMeta{Name: "dflt-plugin"},
		Spec: v1alpha1.PluginSpec{
			Ref: "ghcr.io/moonrakeproject/plugin-dflt:1.0.0",
		},
	}
	mustCreate(t, p)

	var got v1alpha1.Plugin
	if err := k8s.Get(t.Context(), client.ObjectKeyFromObject(p), &got); err != nil {
		t.Fatal(err)
	}
	if got.Spec.Enabled == nil || !*got.Spec.Enabled {
		t.Errorf("enabled = %v, want true", got.Spec.Enabled)
	}
	if got.Spec.Scope.Type != v1alpha1.PluginScopeCluster {
		t.Errorf("scope.type = %q, want Cluster", got.Spec.Scope.Type)
	}
	if got := v1alpha1.PluginNamespace("app"); got != "moonrake-plugin-app" {
		t.Errorf("PluginNamespace(app) = %q, want moonrake-plugin-app", got)
	}
}

// TestEveryRuleCovered fails when a CEL rule in the CRDs or an admission
// policy has no test that expects its message.
func TestEveryRuleCovered(t *testing.T) {
	covered := map[string]bool{
		"component is immutable": true, // TestImmutableFields
	}
	for _, file := range fixtureFiles(t, "invalid") {
		covered[expectedError(t, file)] = true
	}

	policies, err := filepath.Glob(filepath.Join(policyDir, "*.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	for _, file := range policies {
		objs, err := decodeFile(file)
		if err != nil {
			t.Fatal(err)
		}
		for _, obj := range objs {
			validations, _, _ := unstructured.NestedSlice(obj.Object, "spec", "validations")
			for _, v := range validations {
				rule, _ := v.(map[string]any)
				msg, _ := rule["message"].(string)
				if !covered[msg] {
					t.Errorf("policy %s: no test expects %q", obj.GetName(), msg)
				}
			}
		}
	}

	files, err := filepath.Glob(filepath.Join(crdDir, "*.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	for _, file := range files {
		data, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		var crd apiextensionsv1.CustomResourceDefinition
		if err := yaml.Unmarshal(data, &crd); err != nil {
			t.Fatalf("%s: %v", file, err)
		}
		for _, v := range crd.Spec.Versions {
			for _, msg := range ruleMessages(v.Schema.OpenAPIV3Schema) {
				if !covered[msg] {
					t.Errorf("%s: no test expects %q", crd.Spec.Names.Kind, msg)
				}
			}
		}
	}
}

func ruleMessages(s *apiextensionsv1.JSONSchemaProps) []string {
	if s == nil {
		return nil
	}
	var msgs []string
	for _, r := range s.XValidations {
		msgs = append(msgs, r.Message)
	}
	for _, p := range s.Properties {
		msgs = append(msgs, ruleMessages(&p)...)
	}
	if s.Items != nil {
		msgs = append(msgs, ruleMessages(s.Items.Schema)...)
	}
	return msgs
}

func minimalComponent(name, namespace string) *v1alpha1.Component {
	return &v1alpha1.Component{
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: namespace},
		Spec: v1alpha1.ComponentSpec{
			Source: v1alpha1.Source{
				Type:   v1alpha1.SourceGitHub,
				Config: v1alpha1.SourceConfig{Repo: "acme/api", Image: "ghcr.io/acme/api"},
			},
			Port: 8080,
		},
	}
}

func mustCreate(t *testing.T, obj client.Object) {
	t.Helper()
	if err := k8s.Create(t.Context(), obj); err != nil {
		t.Fatalf("create %s: %v", obj.GetName(), err)
	}
}

func assertRejected(t *testing.T, err error, want string) {
	t.Helper()
	if err == nil {
		t.Fatalf("accepted, want error containing %q", want)
	}
	if !strings.Contains(err.Error(), want) {
		t.Fatalf("error %q does not contain %q", err.Error(), want)
	}
}

func fixtureFiles(t *testing.T, dir string) []string {
	t.Helper()
	files, err := filepath.Glob(filepath.Join("testdata", dir, "*.yaml"))
	if err != nil || len(files) == 0 {
		t.Fatalf("no fixtures in testdata/%s: %v", dir, err)
	}
	return files
}

func expectedError(t *testing.T, file string) string {
	t.Helper()
	f, err := os.Open(file)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = f.Close() }()
	line, _ := bufio.NewReader(f).ReadString('\n')
	want, ok := strings.CutPrefix(strings.TrimSpace(line), "# error: ")
	if !ok || want == "" {
		t.Fatalf("%s must start with \"# error: <expected message>\"", file)
	}
	return want
}

func readObjects(t *testing.T, file string) []*unstructured.Unstructured {
	t.Helper()
	objs, err := decodeFile(file)
	if err != nil {
		t.Fatal(err)
	}
	return objs
}

func decodeFile(file string) ([]*unstructured.Unstructured, error) {
	f, err := os.Open(file)
	if err != nil {
		return nil, err
	}
	defer func() { _ = f.Close() }()

	var objs []*unstructured.Unstructured
	dec := utilyaml.NewYAMLOrJSONDecoder(f, 4096)
	for {
		var m map[string]any
		err := dec.Decode(&m)
		if errors.Is(err, io.EOF) {
			return objs, nil
		}
		if err != nil {
			return nil, fmt.Errorf("decode %s: %w", file, err)
		}
		if m != nil {
			objs = append(objs, &unstructured.Unstructured{Object: m})
		}
	}
}
