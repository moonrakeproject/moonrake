package helm

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
	"sigs.k8s.io/controller-runtime/pkg/envtest"
	sigsyaml "sigs.k8s.io/yaml"

	"github.com/moonrakeproject/moonrake/apps/operator/internal/oci"
)

func TestLabelPostRenderer(t *testing.T) {
	input := `---
# comment-only doc
---
apiVersion: v1
kind: Service
metadata:
  name: my-plugin
  labels:
    existing: keep
spec:
  ports:
    - port: 8080
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: my-plugin
spec:
  selector:
    matchLabels:
      app.kubernetes.io/name: chart-app
      app.kubernetes.io/instance: chart-release
  template:
    metadata:
      labels:
        app.kubernetes.io/name: chart-app
        app.kubernetes.io/instance: chart-release
    spec:
      containers:
        - name: server
          image: example/server:1.0.0
---
apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: my-db
spec:
  selector:
    matchLabels:
      app.kubernetes.io/name: postgresql
      app.kubernetes.io/instance: pg
  template:
    metadata:
      labels:
        app.kubernetes.io/name: postgresql
        app.kubernetes.io/instance: pg
    spec:
      containers:
        - name: db
          image: postgres:16
`
	pr := NewLabelPostRenderer(map[string]string{
		"app.kubernetes.io/managed-by": "moonrake-operator",
		"app.kubernetes.io/name":       "must-not-overwrite-pod-template",
		"app.kubernetes.io/instance":   "must-not-overwrite-pod-template",
		"moonrake.io/project":          "acme",
		"moonrake.io/environment":      "prod",
		"moonrake.io/component":        "pg",
		"moonrake.io/instance":         "pg",
		"moonrake.io/plugin":           "demo",
	})
	out, err := pr.Run(bytes.NewBufferString(input))
	if err != nil {
		t.Fatalf("Run: %v", err)
	}

	docs := strings.Split(strings.TrimSpace(out.String()), "\n---\n")
	if len(docs) != 3 {
		t.Fatalf("expected 3 rendered docs, got %d:\n%s", len(docs), out.String())
	}

	var svc map[string]any
	if err := sigsyaml.Unmarshal([]byte(docs[0]), &svc); err != nil {
		t.Fatalf("unmarshal service: %v", err)
	}
	svcLabels := svc["metadata"].(map[string]any)["labels"].(map[string]any)
	if svcLabels["existing"] != "keep" {
		t.Fatalf("lost existing label: %v", svcLabels)
	}
	if svcLabels["moonrake.io/plugin"] != "demo" {
		t.Fatalf("missing injected plugin label: %v", svcLabels)
	}

	var dep map[string]any
	if err := sigsyaml.Unmarshal([]byte(docs[1]), &dep); err != nil {
		t.Fatalf("unmarshal deployment: %v", err)
	}
	depMetaLabels := dep["metadata"].(map[string]any)["labels"].(map[string]any)
	if depMetaLabels["app.kubernetes.io/managed-by"] != "moonrake-operator" {
		t.Fatalf("missing deployment metadata label: %v", depMetaLabels)
	}
	podLabels := dep["spec"].(map[string]any)["template"].(map[string]any)["metadata"].(map[string]any)["labels"].(map[string]any)
	if podLabels["app.kubernetes.io/name"] != "chart-app" ||
		podLabels["app.kubernetes.io/instance"] != "chart-release" ||
		podLabels["moonrake.io/plugin"] != "demo" ||
		podLabels["moonrake.io/instance"] != "pg" {
		t.Fatalf("unexpected deployment pod template labels: %v", podLabels)
	}
	matchLabels := dep["spec"].(map[string]any)["selector"].(map[string]any)["matchLabels"].(map[string]any)
	if len(matchLabels) != 2 ||
		matchLabels["app.kubernetes.io/name"] != "chart-app" ||
		matchLabels["app.kubernetes.io/instance"] != "chart-release" {
		t.Fatalf("selector.matchLabels should stay untouched: %v", matchLabels)
	}

	var sts map[string]any
	if err := sigsyaml.Unmarshal([]byte(docs[2]), &sts); err != nil {
		t.Fatalf("unmarshal statefulset: %v", err)
	}
	stsPodLabels := sts["spec"].(map[string]any)["template"].(map[string]any)["metadata"].(map[string]any)["labels"].(map[string]any)
	if stsPodLabels["app.kubernetes.io/name"] != "postgresql" ||
		stsPodLabels["app.kubernetes.io/instance"] != "pg" ||
		stsPodLabels["moonrake.io/project"] != "acme" ||
		stsPodLabels["moonrake.io/component"] != "pg" {
		t.Fatalf("unexpected statefulset pod template labels: %v", stsPodLabels)
	}
	stsMatchLabels := sts["spec"].(map[string]any)["selector"].(map[string]any)["matchLabels"].(map[string]any)
	if len(stsMatchLabels) != 2 ||
		stsMatchLabels["app.kubernetes.io/name"] != "postgresql" ||
		stsMatchLabels["app.kubernetes.io/instance"] != "pg" {
		t.Fatalf("statefulset selector.matchLabels should stay untouched: %v", stsMatchLabels)
	}
}

func TestSDKRunnerInstallUpgradeUninstall(t *testing.T) {
	assets := localAssets()
	if assets == "" && os.Getenv("KUBEBUILDER_ASSETS") == "" {
		t.Skip("envtest binaries not available")
	}

	env := &envtest.Environment{BinaryAssetsDirectory: assets}
	cfg, err := env.Start()
	if err != nil {
		t.Fatalf("start envtest: %v", err)
	}
	defer func() { _ = env.Stop() }()

	cs, err := kubernetes.NewForConfig(cfg)
	if err != nil {
		t.Fatalf("new clientset: %v", err)
	}

	ctx := context.Background()
	const ns = "helm-runner-test"
	if _, err := cs.CoreV1().Namespaces().Create(ctx, &corev1.Namespace{
		ObjectMeta: metav1.ObjectMeta{Name: ns},
	}, metav1.CreateOptions{}); err != nil {
		t.Fatalf("create namespace: %v", err)
	}

	chartBytes, err := oci.BuildTarGz(map[string][]byte{
		"demo/Chart.yaml":  []byte("apiVersion: v2\nname: demo\nversion: 0.1.0\nappVersion: 1.0.0\n"),
		"demo/values.yaml": []byte("greeting: hello\n"),
		"demo/templates/configmap.yaml": []byte(`apiVersion: v1
kind: ConfigMap
metadata:
  name: {{ .Release.Name }}-cfg
data:
  greeting: {{ .Values.greeting | quote }}
`),
	})
	if err != nil {
		t.Fatalf("build chart tgz: %v", err)
	}

	chartPath := filepath.Join(t.TempDir(), "demo.tgz")
	if err := os.WriteFile(chartPath, chartBytes, 0o600); err != nil {
		t.Fatalf("write chart: %v", err)
	}

	runner := NewSDKRunner(cfg)
	info, err := runner.InstallOrUpgrade(ctx, ReleaseArgs{
		Namespace:   ns,
		ReleaseName: "demo",
		ChartPath:   chartPath,
		Values:      map[string]any{"greeting": "v1"},
		Labels: map[string]string{
			"app.kubernetes.io/managed-by": "moonrake-operator",
			"moonrake.io/plugin":           "demo",
		},
		Atomic: true,
	})
	if err != nil {
		t.Fatalf("install: %v", err)
	}
	if info.Version != 1 || info.Status != "deployed" {
		t.Fatalf("unexpected install info: %+v", info)
	}

	cm, err := cs.CoreV1().ConfigMaps(ns).Get(ctx, "demo-cfg", metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get configmap: %v", err)
	}
	if cm.Data["greeting"] != "v1" {
		t.Fatalf("unexpected data: %v", cm.Data)
	}
	if cm.Labels["moonrake.io/plugin"] != "demo" {
		t.Fatalf("post-renderer label missing: %v", cm.Labels)
	}

	// Upgrade idempotently.
	info, err = runner.InstallOrUpgrade(ctx, ReleaseArgs{
		Namespace:   ns,
		ReleaseName: "demo",
		ChartPath:   chartPath,
		Values:      map[string]any{"greeting": "v2"},
		Labels: map[string]string{
			"app.kubernetes.io/managed-by": "moonrake-operator",
			"moonrake.io/plugin":           "demo",
		},
		Atomic: true,
	})
	if err != nil {
		t.Fatalf("upgrade: %v", err)
	}
	if info.Version != 2 || info.Status != "deployed" {
		t.Fatalf("unexpected upgrade info: %+v", info)
	}

	cm, err = cs.CoreV1().ConfigMaps(ns).Get(ctx, "demo-cfg", metav1.GetOptions{})
	if err != nil {
		t.Fatalf("get upgraded configmap: %v", err)
	}
	if cm.Data["greeting"] != "v2" {
		t.Fatalf("expected v2 data, got %v", cm.Data)
	}

	// Uninstall and verify idempotency on second call.
	if err := runner.Uninstall(ctx, ns, "demo"); err != nil {
		t.Fatalf("uninstall: %v", err)
	}
	if _, err := cs.CoreV1().ConfigMaps(ns).Get(ctx, "demo-cfg", metav1.GetOptions{}); !apierrors.IsNotFound(err) {
		t.Fatalf("expected configmap deleted, got err=%v", err)
	}
	if err := runner.Uninstall(ctx, ns, "demo"); err != nil {
		t.Fatalf("second uninstall should be idempotent: %v", err)
	}
}

func localAssets() string {
	dirs, _ := filepath.Glob("../../bin/k8s/*")
	if len(dirs) == 0 {
		return ""
	}
	return dirs[len(dirs)-1]
}
