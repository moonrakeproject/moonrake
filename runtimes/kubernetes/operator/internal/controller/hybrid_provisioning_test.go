package controller_test

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	appsv1 "k8s.io/api/apps/v1"
	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	apiextensionsv1 "k8s.io/apiextensions-apiserver/pkg/apis/apiextensions/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"sigs.k8s.io/controller-runtime/pkg/client"

	"github.com/moonrakeproject/moonrake/packages/core/oci"
	"github.com/moonrakeproject/moonrake/runtimes/kubernetes/operator/internal/k8sbackend"
	v1alpha1 "github.com/moonrakeproject/moonrake/state/crd/api/v1alpha1"
)

func pushTestPluginWithBundles(t *testing.T, repoTag string, manifest *oci.Manifest, runtimeBundles map[string][]byte) (ref, digest string) {
	t.Helper()
	input := oci.ArtifactInput{
		Manifest:       manifest,
		RuntimeBundles: runtimeBundles,
	}
	ref = registryHost + "/" + repoTag
	var err error
	digest, err = oci.Push(t.Context(), ref, input, oci.PushOptions{Insecure: true})
	if err != nil {
		t.Fatalf("push plugin %s: %v", ref, err)
	}
	return ref, digest
}

func TestHybridPluginK8sManifestsApplyPruneAndOutputs(t *testing.T) {
	ctx := t.Context()
	newProject(t, "hyb-k8s", "prod")
	envNS := "hyb-k8s-prod"

	manifestYAML := `apiVersion: v1
kind: ConfigMap
metadata:
  name: {{ .instance }}-cfg
data:
  greeting: {{ .settings.greeting }}
---
apiVersion: v1
kind: Secret
metadata:
  name: {{ .instance }}-cred
type: Opaque
stringData:
  token: "tok-{{ .settings.greeting }}"
{{ if .settings.enableExtra -}}
---
apiVersion: v1
kind: ConfigMap
metadata:
  name: {{ .instance }}-extra
data:
  note: extra-enabled
{{ end -}}
`

	k8sTarGz, err := oci.BuildTarGz(map[string][]byte{
		"manifests/app.yaml": []byte(manifestYAML),
	})
	if err != nil {
		t.Fatalf("build k8s bundle tar.gz: %v", err)
	}

	k8sConfig, err := json.Marshal(k8sbackend.Config{
		Type:      k8sbackend.TypeManifests,
		Manifests: []string{"manifests/app.yaml"},
		PodSelector: map[string]string{
			"app.example.io/instance": "{{ .instance }}",
		},
	})
	if err != nil {
		t.Fatalf("marshal k8s config: %v", err)
	}

	k8sSettingsSchema := json.RawMessage(`{
		"type": "object",
		"properties": {
			"greeting": { "type": "string", "default": "hello" },
			"enableExtra": { "type": "boolean", "default": true }
		},
		"additionalProperties": false
	}`)

	manifest := &oci.Manifest{
		Name:             "hyb-manifests",
		DisplayName:      "Hybrid Manifests",
		Version:          "1.0.0",
		PluginAPIVersion: "1.0",
		ComponentTypes: []oci.ComponentTypeManifest{
			{
				ID:            "widget",
				DisplayName:   "Widget",
				SchemaVersion: 1,
				Provisions: []oci.ProvisionSpec{
					{
						ID:             "k8s-manifests",
						DisplayName:    "Kubernetes Manifests",
						Runtime:        k8sbackend.RuntimeName,
						Config:         k8sConfig,
						SettingsSchema: k8sSettingsSchema,
						Outputs: []oci.OutputManifest{
							{
								Name: "GREETING",
								Backends: map[string]json.RawMessage{
									k8sbackend.RuntimeName: json.RawMessage(`{"fromObject":{"apiVersion":"v1","kind":"ConfigMap","name":"{{ .instance }}-cfg","jsonPath":"{.data.greeting}"}}`),
								},
							},
							{
								Name: "API_TOKEN",
								Backends: map[string]json.RawMessage{
									k8sbackend.RuntimeName: json.RawMessage(`{"fromSecret":{"name":"{{ .instance }}-cred","key":"token"}}`),
								},
							},
						},
					},
					{
						ID:          "portable-kv",
						DisplayName: "Portable KV",
						Resource: &oci.CoreResourceSpec{
							Kind: oci.CoreResourceKV,
							KV: &oci.KVResourceSpec{
								Version: "8",
							},
						},
					},
				},
			},
		},
	}

	ref, _ := pushTestPluginWithBundles(t, "plugins/hyb-manifests:1.0.0", manifest, map[string][]byte{
		k8sbackend.RuntimeName: k8sTarGz,
	})

	plugin := &v1alpha1.Plugin{
		ObjectMeta: metav1.ObjectMeta{Name: "hyb-manifests"},
		Spec: v1alpha1.PluginSpec{
			Ref:   ref,
			Scope: v1alpha1.PluginScope{Type: v1alpha1.PluginScopeCluster},
		},
	}
	create(t, plugin)

	eventually(t, func() error {
		if err := k8s.Get(ctx, client.ObjectKeyFromObject(plugin), plugin); err != nil {
			return err
		}
		if plugin.Status.Phase != v1alpha1.PluginPhaseReady {
			return fmt.Errorf("plugin phase=%s conditions=%+v", plugin.Status.Phase, plugin.Status.Conditions)
		}
		if len(plugin.Status.ComponentTypes) != 1 || len(plugin.Status.ComponentTypes[0].Providers) != 2 {
			return fmt.Errorf("unexpected componentTypes/providers: %+v", plugin.Status.ComponentTypes)
		}
		for _, prov := range plugin.Status.ComponentTypes[0].Providers {
			if !prov.Available {
				return fmt.Errorf("expected provider %q available, got unavailable (%s)", prov.ID, prov.UnavailableReason)
			}
		}
		return nil
	})

	comp := &v1alpha1.Component{
		ObjectMeta: metav1.ObjectMeta{
			Namespace: "hyb-k8s",
			Name:      "cache",
		},
		Spec: v1alpha1.ComponentSpec{
			Plugin:        "hyb-manifests",
			ComponentType: "widget",
			Provider:      "k8s-manifests",
			Settings:      &apiextensionsv1.JSON{Raw: []byte(`{"greeting":"v1","enableExtra":true}`)},
		},
	}
	create(t, comp)

	// Wait for Instance reconciliation: SSA apply, inventory tracking, podSelector, and output extraction.
	var inst v1alpha1.Instance
	eventually(t, func() error {
		if err := k8s.Get(ctx, client.ObjectKey{Namespace: envNS, Name: "cache"}, &inst); err != nil {
			return err
		}
		if inst.Status.Provider != "k8s-manifests" {
			return fmt.Errorf("instance status.provider = %q, want k8s-manifests", inst.Status.Provider)
		}
		var cfg corev1.ConfigMap
		if err := k8s.Get(ctx, client.ObjectKey{Namespace: envNS, Name: "cache-cfg"}, &cfg); err != nil {
			return err
		}
		if cfg.Data["greeting"] != "v1" {
			return fmt.Errorf("cache-cfg greeting = %q, want v1", cfg.Data["greeting"])
		}
		var extra corev1.ConfigMap
		if err := k8s.Get(ctx, client.ObjectKey{Namespace: envNS, Name: "cache-extra"}, &extra); err != nil {
			return err
		}
		var inv corev1.ConfigMap
		if err := k8s.Get(ctx, client.ObjectKey{Namespace: envNS, Name: k8sbackend.InventoryConfigMapName("cache")}, &inv); err != nil {
			return err
		}
		if inst.Status.ComponentOutputs["GREETING"].Value != "v1" {
			return fmt.Errorf("status output GREETING = %+v, want v1", inst.Status.ComponentOutputs["GREETING"])
		}
		var outSecret corev1.Secret
		if err := k8s.Get(ctx, client.ObjectKey{Namespace: envNS, Name: "cache-outputs"}, &outSecret); err != nil {
			return err
		}
		if string(outSecret.Data["API_TOKEN"]) != "tok-v1" {
			return fmt.Errorf("output API_TOKEN = %q, want tok-v1", string(outSecret.Data["API_TOKEN"]))
		}
		return nil
	})

	if inst.Status.Runtime == nil || inst.Status.Runtime.PodSelector["app.example.io/instance"] != "cache" {
		t.Fatalf("expected runtime podSelector app.example.io/instance=cache, got %+v", inst.Status.Runtime)
	}
	tokenOut, ok := inst.Status.ComponentOutputs["API_TOKEN"]
	if !ok || !tokenOut.Sensitive || tokenOut.Value != "" {
		t.Fatalf("expected API_TOKEN output to be marked sensitive with redacted value, got %+v", inst.Status.ComponentOutputs)
	}
	greetingOut := inst.Status.ComponentOutputs["GREETING"]
	if greetingOut.Sensitive || greetingOut.Value != "v1" {
		t.Fatalf("expected GREETING output v1 non-sensitive, got %+v", greetingOut)
	}

	// Update settings to disable cache-extra and change greeting -> verify SSA update + inventory prune!
	if err := k8s.Get(ctx, client.ObjectKeyFromObject(comp), comp); err != nil {
		t.Fatal(err)
	}
	base := comp.DeepCopy()
	comp.Spec.Settings = &apiextensionsv1.JSON{Raw: []byte(`{"greeting":"v2","enableExtra":false}`)}
	if err := k8s.Patch(ctx, comp, client.MergeFrom(base)); err != nil {
		t.Fatalf("patch component settings: %v", err)
	}

	eventually(t, func() error {
		var extra corev1.ConfigMap
		err := k8s.Get(ctx, client.ObjectKey{Namespace: envNS, Name: "cache-extra"}, &extra)
		if !apierrors.IsNotFound(err) {
			return fmt.Errorf("expected cache-extra to be pruned, got err=%w", err)
		}
		var cfg corev1.ConfigMap
		if err := k8s.Get(ctx, client.ObjectKey{Namespace: envNS, Name: "cache-cfg"}, &cfg); err != nil {
			return err
		}
		if cfg.Data["greeting"] != "v2" {
			return fmt.Errorf("cache-cfg greeting = %q, want v2", cfg.Data["greeting"])
		}
		var curInst v1alpha1.Instance
		if err := k8s.Get(ctx, client.ObjectKey{Namespace: envNS, Name: "cache"}, &curInst); err != nil {
			return err
		}
		if curInst.Status.ComponentOutputs["GREETING"].Value != "v2" {
			return fmt.Errorf("status output GREETING = %+v, want v2", curInst.Status.ComponentOutputs["GREETING"])
		}
		var outSecret corev1.Secret
		if err := k8s.Get(ctx, client.ObjectKey{Namespace: envNS, Name: "cache-outputs"}, &outSecret); err != nil {
			return err
		}
		if string(outSecret.Data["API_TOKEN"]) != "tok-v2" {
			return fmt.Errorf("output API_TOKEN = %q, want tok-v2", string(outSecret.Data["API_TOKEN"]))
		}
		return nil
	})
}

func TestHybridPluginCoreResourceKV(t *testing.T) {
	ctx := t.Context()
	newProject(t, "hyb-core", "prod")
	envNS := "hyb-core-prod"

	manifest := &oci.Manifest{
		Name:             "hyb-core",
		DisplayName:      "Hybrid Core KV",
		Version:          "1.0.0",
		PluginAPIVersion: "1.0",
		ComponentTypes: []oci.ComponentTypeManifest{
			{
				ID:            "kv",
				DisplayName:   "KV",
				SchemaVersion: 1,
				SettingsSchema: json.RawMessage(`{
					"type": "object",
					"properties": {
						"version": { "type": "string", "default": "8" }
					},
					"additionalProperties": false
				}`),
				Provisions: []oci.ProvisionSpec{
					{
						ID:          "core",
						DisplayName: "Valkey",
						Resource: &oci.CoreResourceSpec{
							Kind: oci.CoreResourceKV,
							KV: &oci.KVResourceSpec{
								Version: "{{ .settings.version }}",
							},
						},
					},
				},
				Outputs: []oci.OutputManifest{
					{Name: "REDIS_HOST", Value: "{{ .resource.host }}"},
					{Name: "REDIS_PORT", Value: "{{ .resource.port }}"},
					{Name: "REDIS_PASSWORD", Value: "{{ .resource.password }}", Sensitive: true},
					{Name: "REDIS_URL", Value: "{{ .resource.url }}", Sensitive: true},
				},
			},
		},
	}

	ref, _ := pushTestPlugin(t, "plugins/hyb-core:1.0.0", manifest)
	plugin := &v1alpha1.Plugin{
		ObjectMeta: metav1.ObjectMeta{Name: "hyb-core"},
		Spec: v1alpha1.PluginSpec{
			Ref:   ref,
			Scope: v1alpha1.PluginScope{Type: v1alpha1.PluginScopeCluster},
		},
	}
	create(t, plugin)

	eventually(t, func() error {
		if err := k8s.Get(ctx, client.ObjectKeyFromObject(plugin), plugin); err != nil {
			return err
		}
		if plugin.Status.Phase != v1alpha1.PluginPhaseReady {
			return fmt.Errorf("plugin phase=%s", plugin.Status.Phase)
		}
		return nil
	})

	comp := &v1alpha1.Component{
		ObjectMeta: metav1.ObjectMeta{
			Namespace: "hyb-core",
			Name:      "sessions",
		},
		Spec: v1alpha1.ComponentSpec{
			Plugin:        "hyb-core",
			ComponentType: "kv",
			Settings:      &apiextensionsv1.JSON{Raw: []byte(`{"version":"8"}`)},
		},
	}
	create(t, comp)

	eventually(t, func() error {
		var inst v1alpha1.Instance
		if err := k8s.Get(ctx, client.ObjectKey{Namespace: envNS, Name: "sessions"}, &inst); err != nil {
			return err
		}
		if inst.Status.Provider != "core" {
			return fmt.Errorf("instance status.provider = %q, want core", inst.Status.Provider)
		}
		var sts appsv1.StatefulSet
		if err := k8s.Get(ctx, client.ObjectKey{Namespace: envNS, Name: "sessions"}, &sts); err != nil {
			return err
		}
		if len(sts.Spec.Template.Spec.Containers) == 0 || sts.Spec.Template.Spec.Containers[0].Image != "valkey/valkey:8-alpine" {
			return fmt.Errorf("unexpected statefulset containers: %+v", sts.Spec.Template.Spec.Containers)
		}
		if inst.Status.ComponentOutputs["REDIS_HOST"].Value != "sessions.hyb-core-prod.svc" ||
			inst.Status.ComponentOutputs["REDIS_PORT"].Value != "6379" ||
			!inst.Status.ComponentOutputs["REDIS_PASSWORD"].Sensitive ||
			!inst.Status.ComponentOutputs["REDIS_URL"].Sensitive {
			return fmt.Errorf("unexpected status outputs: %+v", inst.Status.ComponentOutputs)
		}
		var outSecret corev1.Secret
		if err := k8s.Get(ctx, client.ObjectKey{Namespace: envNS, Name: "sessions-outputs"}, &outSecret); err != nil {
			return err
		}
		if len(outSecret.Data["REDIS_PASSWORD"]) == 0 || len(outSecret.Data["REDIS_URL"]) == 0 {
			return fmt.Errorf("unexpected secret outputs: hasPw=%v hasUrl=%v",
				len(outSecret.Data["REDIS_PASSWORD"]) > 0,
				len(outSecret.Data["REDIS_URL"]) > 0,
			)
		}
		return nil
	})
}

func TestHybridPluginBatchJobAndCronJob(t *testing.T) {
	ctx := t.Context()
	newProject(t, "hyb-batch", "prod")
	envNS := "hyb-batch-prod"

	cronManifest := `apiVersion: batch/v1
kind: CronJob
metadata:
  name: {{ .instance }}
spec:
  schedule: "*/5 * * * *"
  jobTemplate:
    spec:
      template:
        spec:
          restartPolicy: OnFailure
          containers:
            - name: runner
              image: busybox:1.36
`
	jobManifest := `apiVersion: batch/v1
kind: Job
metadata:
  name: {{ .instance }}
spec:
  template:
    spec:
      restartPolicy: Never
      containers:
        - name: runner
          image: busybox:1.36
`
	k8sTarGz, err := oci.BuildTarGz(map[string][]byte{
		"manifests/cronjob.yaml": []byte(cronManifest),
		"manifests/job.yaml":     []byte(jobManifest),
	})
	if err != nil {
		t.Fatalf("build k8s bundle tar.gz: %v", err)
	}

	cronCfg, err := json.Marshal(k8sbackend.Config{
		Type:      k8sbackend.TypeManifests,
		Manifests: []string{"manifests/cronjob.yaml"},
	})
	if err != nil {
		t.Fatalf("marshal cron config: %v", err)
	}
	jobCfg, err := json.Marshal(k8sbackend.Config{
		Type:      k8sbackend.TypeManifests,
		Manifests: []string{"manifests/job.yaml"},
	})
	if err != nil {
		t.Fatalf("marshal job config: %v", err)
	}

	manifest := &oci.Manifest{
		Name:             "hyb-batch",
		DisplayName:      "Hybrid Batch",
		Version:          "1.0.0",
		PluginAPIVersion: "1.0",
		ComponentTypes: []oci.ComponentTypeManifest{
			{
				ID:            "cron",
				DisplayName:   "Cron",
				SchemaVersion: 1,
				Provisions: []oci.ProvisionSpec{{
					ID:          "k8s-cron",
					DisplayName: "Kubernetes CronJob",
					Runtime:     k8sbackend.RuntimeName,
					Config:      cronCfg,
				}},
			},
			{
				ID:            "job",
				DisplayName:   "Job",
				SchemaVersion: 1,
				Provisions: []oci.ProvisionSpec{{
					ID:          "k8s-job",
					DisplayName: "Kubernetes Job",
					Runtime:     k8sbackend.RuntimeName,
					Config:      jobCfg,
				}},
			},
		},
	}

	ref, _ := pushTestPluginWithBundles(t, "plugins/hyb-batch:1.0.0", manifest, map[string][]byte{
		k8sbackend.RuntimeName: k8sTarGz,
	})
	plugin := &v1alpha1.Plugin{
		ObjectMeta: metav1.ObjectMeta{Name: "hyb-batch"},
		Spec: v1alpha1.PluginSpec{
			Ref:   ref,
			Scope: v1alpha1.PluginScope{Type: v1alpha1.PluginScopeCluster},
		},
	}
	create(t, plugin)

	eventually(t, func() error {
		if err := k8s.Get(ctx, client.ObjectKeyFromObject(plugin), plugin); err != nil {
			return err
		}
		if plugin.Status.Phase != v1alpha1.PluginPhaseReady {
			return fmt.Errorf("plugin phase=%s", plugin.Status.Phase)
		}
		return nil
	})

	// 1. CronJob with empty status should become Available immediately.
	create(t, &v1alpha1.Component{
		ObjectMeta: metav1.ObjectMeta{Namespace: "hyb-batch", Name: "nightly"},
		Spec: v1alpha1.ComponentSpec{
			Plugin:        "hyb-batch",
			ComponentType: "cron",
		},
	})
	eventually(t, func() error {
		var cj batchv1.CronJob
		if err := k8s.Get(ctx, client.ObjectKey{Namespace: envNS, Name: "nightly"}, &cj); err != nil {
			return err
		}
		var inst v1alpha1.Instance
		if err := k8s.Get(ctx, client.ObjectKey{Namespace: envNS, Name: "nightly"}, &inst); err != nil {
			return err
		}
		cond := meta.FindStatusCondition(inst.Status.Conditions, v1alpha1.ConditionAvailable)
		if cond == nil || cond.Status != metav1.ConditionTrue {
			return fmt.Errorf("cronjob instance not available yet: cond=%+v", cond)
		}
		if inst.Status.Image != "busybox:1.36" {
			return fmt.Errorf("cronjob instance image = %q, want busybox:1.36", inst.Status.Image)
		}
		return nil
	})

	// 2. Job starts Deploying, stays Deploying while active, and transitions to Available via Owns(&batchv1.Job{}) when Complete.
	create(t, &v1alpha1.Component{
		ObjectMeta: metav1.ObjectMeta{Namespace: "hyb-batch", Name: "migrate"},
		Spec: v1alpha1.ComponentSpec{
			Plugin:        "hyb-batch",
			ComponentType: "job",
		},
	})
	var job batchv1.Job
	eventually(t, func() error {
		if err := k8s.Get(ctx, client.ObjectKey{Namespace: envNS, Name: "migrate"}, &job); err != nil {
			return err
		}
		var inst v1alpha1.Instance
		if err := k8s.Get(ctx, client.ObjectKey{Namespace: envNS, Name: "migrate"}, &inst); err != nil {
			return err
		}
		cond := meta.FindStatusCondition(inst.Status.Conditions, v1alpha1.ConditionAvailable)
		if cond == nil || cond.Status != metav1.ConditionFalse || cond.Reason != v1alpha1.ReasonDeploying {
			return fmt.Errorf("initial job instance cond = %+v, want False/Deploying", cond)
		}
		return nil
	})

	start := metav1.Now()
	job.Status.StartTime = &start
	job.Status.Active = 1
	if err := k8s.Status().Update(ctx, &job); err != nil {
		t.Fatalf("update job running status: %v", err)
	}
	eventually(t, func() error {
		var inst v1alpha1.Instance
		if err := k8s.Get(ctx, client.ObjectKey{Namespace: envNS, Name: "migrate"}, &inst); err != nil {
			return err
		}
		cond := meta.FindStatusCondition(inst.Status.Conditions, v1alpha1.ConditionAvailable)
		if cond == nil || cond.Status != metav1.ConditionFalse || !strings.Contains(cond.Message, "job running") {
			return fmt.Errorf("running job instance cond = %+v, want False containing 'job running'", cond)
		}
		return nil
	})

	if err := k8s.Get(ctx, client.ObjectKeyFromObject(&job), &job); err != nil {
		t.Fatal(err)
	}
	done := metav1.Now()
	job.Status.Active = 0
	job.Status.Succeeded = 1
	job.Status.CompletionTime = &done
	job.Status.Conditions = []batchv1.JobCondition{
		{Type: batchv1.JobSuccessCriteriaMet, Status: corev1.ConditionTrue},
		{Type: batchv1.JobComplete, Status: corev1.ConditionTrue},
	}
	if err := k8s.Status().Update(ctx, &job); err != nil {
		t.Fatalf("update job complete status: %v", err)
	}
	eventually(t, func() error {
		var inst v1alpha1.Instance
		if err := k8s.Get(ctx, client.ObjectKey{Namespace: envNS, Name: "migrate"}, &inst); err != nil {
			return err
		}
		cond := meta.FindStatusCondition(inst.Status.Conditions, v1alpha1.ConditionAvailable)
		if cond == nil || cond.Status != metav1.ConditionTrue {
			return fmt.Errorf("complete job instance cond = %+v, want True", cond)
		}
		return nil
	})

	// 3. Failed Job stays Deploying (never falsely Available) and surfaces failure reason via watch.
	create(t, &v1alpha1.Component{
		ObjectMeta: metav1.ObjectMeta{Namespace: "hyb-batch", Name: "migrate-fail"},
		Spec: v1alpha1.ComponentSpec{
			Plugin:        "hyb-batch",
			ComponentType: "job",
		},
	})
	var failJob batchv1.Job
	eventually(t, func() error {
		return k8s.Get(ctx, client.ObjectKey{Namespace: envNS, Name: "migrate-fail"}, &failJob)
	})
	failStart := metav1.Now()
	failJob.Status.StartTime = &failStart
	failJob.Status.Failed = 1
	failJob.Status.Conditions = []batchv1.JobCondition{
		{Type: batchv1.JobFailureTarget, Status: corev1.ConditionTrue, Message: "BackoffLimitExceeded"},
		{Type: batchv1.JobFailed, Status: corev1.ConditionTrue, Message: "BackoffLimitExceeded"},
	}
	if err := k8s.Status().Update(ctx, &failJob); err != nil {
		t.Fatalf("update failed job status: %v", err)
	}
	eventually(t, func() error {
		var inst v1alpha1.Instance
		if err := k8s.Get(ctx, client.ObjectKey{Namespace: envNS, Name: "migrate-fail"}, &inst); err != nil {
			return err
		}
		cond := meta.FindStatusCondition(inst.Status.Conditions, v1alpha1.ConditionAvailable)
		if cond == nil || cond.Status != metav1.ConditionFalse || !strings.Contains(cond.Message, "BackoffLimitExceeded") {
			return fmt.Errorf("failed job instance cond = %+v, want False containing 'BackoffLimitExceeded'", cond)
		}
		return nil
	})
}
