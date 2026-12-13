package k8sbackend

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strings"
	"time"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/util/jsonpath"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/controller/controllerutil"

	"github.com/moonrakeproject/moonrake/packages/core/oci"
	coreworkload "github.com/moonrakeproject/moonrake/packages/core/workload"
	"github.com/moonrakeproject/moonrake/runtimes/kubernetes/operator/internal/workload"
	v1alpha1 "github.com/moonrakeproject/moonrake/state/crd/api/v1alpha1"
)

const (
	inventorySuffix = "-inventory"
	inventoryKey    = "resources.json"

	// DefaultRequeueAfter is used to re-poll CRD status or async Secrets.
	DefaultRequeueAfter = 5 * time.Second
)

// InventoryConfigMapName returns the owned ConfigMap name storing applied
// resource references for pruning (<instance>-inventory).
func InventoryConfigMapName(instanceName string) string {
	return instanceName + inventorySuffix
}

// InventoryItem identifies one previously applied Kubernetes object for pruning.
type InventoryItem struct {
	APIVersion string `json:"apiVersion"`
	Kind       string `json:"kind"`
	Name       string `json:"name"`
}

func (i InventoryItem) key() string {
	return i.APIVersion + "|" + i.Kind + "|" + i.Name
}

// ReconcileArgs configures one reconciliation pass of the unified Kubernetes
// manifest / CRD / Helm applier.
type ReconcileArgs struct {
	Client      client.Client
	APIReader   client.Reader
	Scheme      *runtime.Scheme
	RESTMapper  meta.RESTMapper
	Instance    *v1alpha1.Instance
	Component   *v1alpha1.Component
	Environment string
	Project     string
	Plugin      string
	Artifact    *oci.CachedArtifact
	Config      *Config
	// InlineYAML optionally supplies pre-rendered inline YAML or JSON manifests
	// instead of reading from Artifact (used by Moonrake's built-in core-resource
	// templates). No Go template evaluation is performed on InlineYAML.
	InlineYAML         string
	InlineName         string
	AllowedBuiltInGVKs []string
	ApprovedCRDs       []string
	Settings           map[string]any
	ResourceData       map[string]any
	Outputs            []oci.OutputManifest
	// ResourceFacts and SensitiveResourceKeys optionally supply canonical
	// .resource.* values for core-resource templates.
	ResourceFacts         map[string]string
	SensitiveResourceKeys map[string]bool
	GatewayAPI            bool
	Gateway               workload.GatewayConfig
}

// ReconcileResult reports the reconciled state, outputs, runtime summary, and
// optional requeue interval for CRD/async-output polling.
type ReconcileResult struct {
	Runtime      *v1alpha1.InstanceRuntimeStatus
	Outputs      *workload.OutputsResult
	URL          string
	Image        string
	Available    bool
	AvailReason  string
	AvailMessage string
	RequeueAfter time.Duration
}

// Reconcile runs the unified Render -> Guard -> Label/Own -> SSA Apply -> Prune
// -> Health -> Output Extract pipeline for one Instance.
func Reconcile(ctx context.Context, args ReconcileArgs) (*ReconcileResult, error) {
	if args.Instance == nil || args.Component == nil {
		return nil, fmt.Errorf("instance and component are required")
	}
	if args.Config == nil && strings.TrimSpace(args.InlineYAML) == "" {
		return nil, fmt.Errorf("kubernetes backend config or inline YAML is required")
	}

	inst := args.Instance
	labels := workload.Labels(args.Project, args.Environment, args.Component.Name, inst.Name, args.Plugin)
	defaultSelector := workload.SelectorLabels(args.Component.Name, inst.Name)

	var secretSpecs map[string]oci.WorkloadSecretSpec
	if args.Config != nil {
		secretSpecs = args.Config.Secrets
	}
	secretsMap, err := workload.ReconcileSecrets(ctx, workload.ReconcileSecretsArgs{
		Client:    args.Client,
		APIReader: args.APIReader,
		Scheme:    args.Scheme,
		Instance:  inst,
		Labels:    labels,
		Specs:     secretSpecs,
	})
	if err != nil {
		return nil, err
	}

	serviceHost := fmt.Sprintf("%s.%s.svc", inst.Name, inst.Namespace)
	data := map[string]any{
		"settings":    nonNilMap(args.Settings),
		"secrets":     secretsMap,
		"instance":    inst.Name,
		"component":   args.Component.Name,
		"environment": args.Environment,
		"project":     args.Project,
		"namespace":   inst.Namespace,
		"domains":     inst.Spec.Domains,
		"service": map[string]any{
			"host": serviceHost,
		},
		"gateway": map[string]any{
			"enabled":   args.GatewayAPI && args.Gateway.Name != "",
			"namespace": args.Gateway.Namespace,
			"name":      args.Gateway.Name,
			"listener":  args.Gateway.Listener,
		},
	}
	if len(args.ResourceData) > 0 {
		data["resource"] = args.ResourceData
	}

	// 1. Render manifests or Helm chart.
	var objects []*unstructured.Unstructured
	switch {
	case strings.TrimSpace(args.InlineYAML) != "":
		name := args.InlineName
		if name == "" {
			name = "builtin"
		}
		objects, err = DecodeInlineManifests(name, args.InlineYAML)
	case args.Config.Type == TypeManifests:
		objects, err = RenderManifestFiles(args.Artifact, args.Config.Manifests, data)
	case args.Config.Type == TypeHelm:
		objects, err = RenderHelmChart(args.Artifact, args.Config.Helm, inst.Name, inst.Namespace, data)
	default:
		return nil, fmt.Errorf("unsupported kubernetes backend type %q", args.Config.Type)
	}
	if err != nil {
		return nil, err
	}

	var declaredCRDs []ResourceRef
	if args.Config != nil {
		declaredCRDs = args.Config.RequiredResources
	}

	// 2. Fail-closed security guard over every rendered object before writing anything.
	seenObjects := make(map[string]struct{}, len(objects))
	for _, obj := range objects {
		if err := ValidateObject(ValidateObjectArgs{
			Object:             obj,
			InstanceName:       inst.Name,
			Namespace:          inst.Namespace,
			RESTMapper:         args.RESTMapper,
			DeclaredCRDs:       declaredCRDs,
			ApprovedCRDs:       args.ApprovedCRDs,
			AllowedBuiltInGVKs: args.AllowedBuiltInGVKs,
		}); err != nil {
			return nil, err
		}
		item := InventoryItem{
			APIVersion: obj.GetAPIVersion(),
			Kind:       obj.GetKind(),
			Name:       obj.GetName(),
		}
		if _, dup := seenObjects[item.key()]; dup {
			return nil, fmt.Errorf("duplicate rendered object %s %q", item.Kind, item.Name)
		}
		seenObjects[item.key()] = struct{}{}
	}

	// 3. Apply every rendered object via SSA with Moonrake labels and OwnerReference.
	currentInventory := make([]InventoryItem, 0, len(objects))
	appliedObjects := make([]*unstructured.Unstructured, 0, len(objects))
	hasCRD := false
	for _, obj := range objects {
		if !IsDefaultAllowed(obj.GroupVersionKind()) {
			hasCRD = true
		}
		if err := prepareObjectForApply(obj, inst, args.Scheme, labels); err != nil {
			return nil, err
		}
		if err := verifyOwnershipBeforeApply(ctx, args.Client, inst, obj); err != nil {
			return nil, err
		}
		// Clean status subresource before applying desired spec.
		unstructured.RemoveNestedField(obj.Object, "status")
		applyObj := obj.DeepCopy()
		if err := args.Client.Apply(
			ctx,
			client.ApplyConfigurationFromUnstructured(applyObj),
			client.FieldOwner(v1alpha1.FieldManager),
			client.ForceOwnership,
		); err != nil {
			return nil, fmt.Errorf("apply %s %s/%s: %w", obj.GetKind(), inst.Namespace, obj.GetName(), err)
		}
		appliedObjects = append(appliedObjects, applyObj)
		currentInventory = append(currentInventory, InventoryItem{
			APIVersion: obj.GetAPIVersion(),
			Kind:       obj.GetKind(),
			Name:       obj.GetName(),
		})
	}

	// 4. Prune any previously applied owned objects no longer in the rendered set.
	if err := syncAndPruneInventory(ctx, args, labels, currentInventory); err != nil {
		return nil, err
	}

	// 5. Render optional PodSelector override and list live Pods.
	podSelector := defaultSelector
	var customPodSelector map[string]string
	if args.Config != nil && len(args.Config.PodSelector) > 0 {
		customPodSelector = make(map[string]string, len(args.Config.PodSelector))
		for k, v := range args.Config.PodSelector {
			rv, err := coreworkload.RenderTemplate(v, data)
			if err != nil {
				return nil, fmt.Errorf("render podSelector[%q]: %w", k, err)
			}
			customPodSelector[k] = strings.TrimSpace(rv)
		}
		podSelector = customPodSelector
	}

	pods, err := workload.ListPodSummaries(ctx, args.Client, inst.Namespace, podSelector)
	if err != nil {
		return nil, err
	}

	// 6. Compute aggregate readiness across all applied objects.
	available, availReason, availMsg, desiredReps, readyReps, image := computeAggregateHealth(appliedObjects, pods)

	// 7. Extract declared Kubernetes backend outputs (fromSecret / fromObject).
	extracted, sensitiveExtracted, pendingOutputMsg, err := extractBackendOutputs(
		ctx, args, args.Outputs, data,
	)
	if err != nil {
		return nil, err
	}

	// Merge any runtime-provided ResourceFacts with extracted values when
	// building final component outputs.
	resourceFacts := maps.Clone(args.ResourceFacts)
	sensitiveResourceKeys := maps.Clone(args.SensitiveResourceKeys)
	if len(args.ResourceFacts) > 0 {
		// Allow template-backed core resources (e.g. CNPG) to inject extracted
		// secret values directly into .resource.* when keys match.
		for k, v := range extracted {
			if _, exists := resourceFacts[k]; exists {
				resourceFacts[k] = v
			}
		}
	}

	var outputsRes *workload.OutputsResult
	if pendingOutputMsg == "" {
		coreOuts, err := coreworkload.RenderOutputsWithFacts(coreworkload.RenderOutputsWithFactsArgs{
			Declared:              args.Outputs,
			BaseData:              data,
			Secrets:               secretsMap,
			ResourceFacts:         resourceFacts,
			SensitiveResourceKeys: sensitiveResourceKeys,
			ExtractedOutputs:      extracted,
			SensitiveExtracted:    sensitiveExtracted,
		})
		if err != nil {
			return nil, err
		}
		outputsRes = toV1Alpha1Outputs(coreOuts)
	} else {
		outputsRes = &workload.OutputsResult{
			StatusOutputs: map[string]v1alpha1.OutputValue{},
			SecretData:    map[string][]byte{},
		}
		if available {
			available = false
			availReason = v1alpha1.ReasonDeploying
			availMsg = pendingOutputMsg
		}
	}

	var requeueAfter time.Duration
	if pendingOutputMsg != "" || (!available && hasCRD) {
		requeueAfter = DefaultRequeueAfter
	}

	rt := &v1alpha1.InstanceRuntimeStatus{
		Image:             image,
		DesiredReplicas:   desiredReps,
		ReadyReplicas:     readyReps,
		AvailableReplicas: readyReps,
		UpdatedReplicas:   readyReps,
		Pods:              pods,
		PodSelector:       customPodSelector,
	}

	return &ReconcileResult{
		Runtime:      rt,
		Outputs:      outputsRes,
		Image:        image,
		Available:    available,
		AvailReason:  availReason,
		AvailMessage: availMsg,
		RequeueAfter: requeueAfter,
	}, nil
}

func prepareObjectForApply(
	obj *unstructured.Unstructured,
	inst *v1alpha1.Instance,
	scheme *runtime.Scheme,
	labels map[string]string,
) error {
	obj.SetNamespace(inst.Namespace)
	existingLabels := obj.GetLabels()
	if existingLabels == nil {
		existingLabels = map[string]string{}
	}
	for k, v := range labels {
		existingLabels[k] = v
	}
	obj.SetLabels(existingLabels)

	// Inject Moonrake discovery labels into Pod templates and disable
	// ServiceAccount token automounting on all workload PodSpecs.
	switch obj.GetKind() {
	case "Pod":
		if err := unstructured.SetNestedField(obj.Object, false, "spec", "automountServiceAccountToken"); err != nil {
			return fmt.Errorf("disable automountServiceAccountToken on %s %q: %w", obj.GetKind(), obj.GetName(), err)
		}
	case "Deployment", "StatefulSet", "ReplicaSet", "ReplicationController", "DaemonSet", "Job":
		mergeNestedLabels(obj, labels, "spec", "template", "metadata", "labels")
		if err := unstructured.SetNestedField(obj.Object, false, "spec", "template", "spec", "automountServiceAccountToken"); err != nil {
			return fmt.Errorf("disable automountServiceAccountToken on %s %q: %w", obj.GetKind(), obj.GetName(), err)
		}
	case "CronJob":
		mergeNestedLabels(obj, labels, "spec", "jobTemplate", "spec", "template", "metadata", "labels")
		if err := unstructured.SetNestedField(obj.Object, false, "spec", "jobTemplate", "spec", "template", "spec", "automountServiceAccountToken"); err != nil {
			return fmt.Errorf("disable automountServiceAccountToken on %s %q: %w", obj.GetKind(), obj.GetName(), err)
		}
	}

	if err := controllerutil.SetControllerReference(inst, obj, scheme); err != nil {
		return fmt.Errorf("set owner reference on %s %q: %w", obj.GetKind(), obj.GetName(), err)
	}
	return nil
}

func mergeNestedLabels(obj *unstructured.Unstructured, labels map[string]string, fields ...string) {
	existing, _, _ := unstructured.NestedStringMap(obj.Object, fields...)
	if existing == nil {
		existing = map[string]string{}
	}
	for k, v := range labels {
		existing[k] = v
	}
	_ = unstructured.SetNestedStringMap(obj.Object, existing, fields...)
}

func verifyOwnershipBeforeApply(ctx context.Context, c client.Client, inst *v1alpha1.Instance, want *unstructured.Unstructured) error {
	existing := &unstructured.Unstructured{}
	existing.SetGroupVersionKind(want.GroupVersionKind())
	err := c.Get(ctx, client.ObjectKey{Namespace: inst.Namespace, Name: want.GetName()}, existing)
	if apierrors.IsNotFound(err) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("get existing %s %s/%s: %w", want.GetKind(), inst.Namespace, want.GetName(), err)
	}
	if !metav1.IsControlledBy(existing, inst) {
		return fmt.Errorf("%s %s/%s exists and is not owned by instance %q", want.GetKind(), inst.Namespace, want.GetName(), inst.Name)
	}
	return nil
}

func syncAndPruneInventory(
	ctx context.Context,
	args ReconcileArgs,
	labels map[string]string,
	current []InventoryItem,
) error {
	invName := InventoryConfigMapName(args.Instance.Name)
	key := client.ObjectKey{Namespace: args.Instance.Namespace, Name: invName}

	var prev []InventoryItem
	var existingCM corev1.ConfigMap
	err := args.Client.Get(ctx, key, &existingCM)
	exists := err == nil
	if err != nil && !apierrors.IsNotFound(err) {
		return fmt.Errorf("get inventory configmap %s: %w", key, err)
	}
	if exists {
		if !metav1.IsControlledBy(&existingCM, args.Instance) {
			return fmt.Errorf("inventory configmap %s exists and is not owned by instance %q", key, args.Instance.Name)
		}
		if raw := existingCM.Data[inventoryKey]; raw != "" {
			_ = json.Unmarshal([]byte(raw), &prev)
		}
	}

	currentSet := make(map[string]struct{}, len(current))
	for _, item := range current {
		currentSet[item.key()] = struct{}{}
	}

	// Prune objects that were previously applied by this instance but are no
	// longer present in the rendered set.
	for _, old := range prev {
		if _, stillPresent := currentSet[old.key()]; stillPresent {
			continue
		}
		gv, parseErr := schema.ParseGroupVersion(old.APIVersion)
		if parseErr != nil {
			continue
		}
		stale := &unstructured.Unstructured{}
		stale.SetGroupVersionKind(gv.WithKind(old.Kind))
		getErr := args.Client.Get(ctx, client.ObjectKey{Namespace: args.Instance.Namespace, Name: old.Name}, stale)
		if apierrors.IsNotFound(getErr) || meta.IsNoMatchError(getErr) {
			continue
		}
		if getErr != nil {
			return fmt.Errorf("get stale %s %s/%s: %w", old.Kind, args.Instance.Namespace, old.Name, getErr)
		}
		if !metav1.IsControlledBy(stale, args.Instance) {
			continue
		}
		if delErr := client.IgnoreNotFound(args.Client.Delete(ctx, stale)); delErr != nil {
			return fmt.Errorf("prune stale %s %s/%s: %w", old.Kind, args.Instance.Namespace, old.Name, delErr)
		}
	}

	// Persist sorted inventory.
	slices.SortFunc(current, func(a, b InventoryItem) int {
		return strings.Compare(a.key(), b.key())
	})
	rawJSON, err := json.Marshal(current)
	if err != nil {
		return fmt.Errorf("marshal inventory: %w", err)
	}

	cm := &corev1.ConfigMap{ObjectMeta: metav1.ObjectMeta{Name: invName, Namespace: args.Instance.Namespace}}
	_, err = controllerutil.CreateOrUpdate(ctx, args.Client, cm, func() error {
		if !cm.CreationTimestamp.IsZero() && !metav1.IsControlledBy(cm, args.Instance) {
			return fmt.Errorf("inventory configmap %s exists and is not owned by instance %q", key, args.Instance.Name)
		}
		cm.Labels = maps.Clone(labels)
		cm.Data = map[string]string{inventoryKey: string(rawJSON)}
		return controllerutil.SetControllerReference(args.Instance, cm, args.Scheme)
	})
	return err
}

func extractBackendOutputs(
	ctx context.Context,
	args ReconcileArgs,
	outputs []oci.OutputManifest,
	data map[string]any,
) (extracted map[string]string, sensitive map[string]bool, pendingMsg string, err error) {
	extracted = make(map[string]string)
	sensitive = make(map[string]bool)
	reader := args.APIReader
	if reader == nil {
		reader = args.Client
	}

	for _, o := range outputs {
		rawRef := o.Backends[RuntimeName]
		if len(bytes.TrimSpace(rawRef)) == 0 {
			continue
		}
		ref, err := ParseOutputRef(rawRef)
		if err != nil {
			return nil, nil, "", fmt.Errorf("output %q: %w", o.Name, err)
		}
		if ref == nil {
			continue
		}
		switch {
		case ref.FromSecret != nil:
			secName, err := coreworkload.RenderTemplate(ref.FromSecret.Name, data)
			if err != nil {
				return nil, nil, "", fmt.Errorf("output %q secret name: %w", o.Name, err)
			}
			secName = strings.TrimSpace(secName)
			if err := validateOutputSecretName(args.Instance.Name, secName); err != nil {
				return nil, nil, "", fmt.Errorf("output %q: %w", o.Name, err)
			}
			var sec corev1.Secret
			if getErr := reader.Get(ctx, client.ObjectKey{Namespace: args.Instance.Namespace, Name: secName}, &sec); getErr != nil {
				if apierrors.IsNotFound(getErr) {
					return nil, nil, fmt.Sprintf("waiting for secret %q for output %s", secName, o.Name), nil
				}
				return nil, nil, "", fmt.Errorf("output %q get secret %s/%s: %w", o.Name, args.Instance.Namespace, secName, getErr)
			}
			if ownerInst := sec.Labels[v1alpha1.LabelInstance]; ownerInst != "" && ownerInst != args.Instance.Name {
				return nil, nil, "", fmt.Errorf("output %q cannot read secret %q belonging to instance %q", o.Name, secName, ownerInst)
			}
			if sec.Labels[v1alpha1.LabelSecretScope] != "" || sec.Labels[v1alpha1.LabelSecretBucket] != "" {
				return nil, nil, "", fmt.Errorf("output %q cannot read moonrake vault secret %q", o.Name, secName)
			}
			valBytes, ok := sec.Data[ref.FromSecret.Key]
			if !ok {
				return nil, nil, fmt.Sprintf("waiting for key %q in secret %q for output %s", ref.FromSecret.Key, secName, o.Name), nil
			}
			extracted[o.Name] = string(valBytes)
			// Always taint values extracted from Kubernetes Secrets so secret
			// material never leaks into plaintext Instance status.
			sensitive[o.Name] = true

		case ref.FromObject != nil:
			objName, err := coreworkload.RenderTemplate(ref.FromObject.Name, data)
			if err != nil {
				return nil, nil, "", fmt.Errorf("output %q object name: %w", o.Name, err)
			}
			objName = strings.TrimSpace(objName)
			if objName != args.Instance.Name && !strings.HasPrefix(objName, args.Instance.Name+"-") {
				return nil, nil, "", fmt.Errorf("output %q object %q must belong to instance %q", o.Name, objName, args.Instance.Name)
			}
			gv, err := schema.ParseGroupVersion(strings.TrimSpace(ref.FromObject.APIVersion))
			if err != nil {
				return nil, nil, "", fmt.Errorf("output %q apiVersion %q: %w", o.Name, ref.FromObject.APIVersion, err)
			}
			gvk := gv.WithKind(strings.TrimSpace(ref.FromObject.Kind))
			if gvk.Version == "" || gvk.Kind == "" {
				return nil, nil, "", fmt.Errorf("output %q invalid apiVersion %q or kind %q", o.Name, ref.FromObject.APIVersion, ref.FromObject.Kind)
			}
			if (gvk.Group == "" && gvk.Kind == "Secret") || IsHardDenied(gvk) {
				return nil, nil, "", fmt.Errorf("output %q cannot read forbidden resource %s via fromObject", o.Name, FormatGVK(ref.FromObject.APIVersion, ref.FromObject.Kind))
			}
			if args.RESTMapper != nil {
				mapping, mapErr := args.RESTMapper.RESTMapping(gvk.GroupKind(), gvk.Version)
				if mapErr != nil {
					return nil, nil, "", fmt.Errorf("output %q resolve %s: %w", o.Name, gvk, mapErr)
				}
				if mapping.Scope.Name() != meta.RESTScopeNameNamespace {
					return nil, nil, "", fmt.Errorf("output %q cannot read cluster-scoped resource %s", o.Name, gvk)
				}
			}
			u := &unstructured.Unstructured{}
			u.SetGroupVersionKind(gvk)
			if getErr := reader.Get(ctx, client.ObjectKey{Namespace: args.Instance.Namespace, Name: objName}, u); getErr != nil {
				if apierrors.IsNotFound(getErr) {
					return nil, nil, fmt.Sprintf("waiting for %s %q for output %s", gvk.Kind, objName, o.Name), nil
				}
				return nil, nil, "", fmt.Errorf("output %q get %s %s/%s: %w", o.Name, gvk.Kind, args.Instance.Namespace, objName, getErr)
			}
			if ownerInst := u.GetLabels()[v1alpha1.LabelInstance]; ownerInst != "" && ownerInst != args.Instance.Name {
				return nil, nil, "", fmt.Errorf("output %q cannot read %s %q belonging to instance %q", o.Name, gvk.Kind, objName, ownerInst)
			}
			if u.GetLabels()[v1alpha1.LabelSecretBucket] != "" || u.GetLabels()[v1alpha1.LabelSecretScope] != "" ||
				strings.HasSuffix(objName, v1alpha1.InstanceSealedSecretsSuffix) {
				return nil, nil, "", fmt.Errorf("output %q cannot read moonrake sealed secret %s %q", o.Name, gvk.Kind, objName)
			}
			val, found, err := evalJSONPath(u.Object, ref.FromObject.JSONPath)
			if err != nil {
				return nil, nil, "", fmt.Errorf("output %q jsonPath %q: %w", o.Name, ref.FromObject.JSONPath, err)
			}
			if !found || strings.TrimSpace(val) == "" {
				return nil, nil, fmt.Sprintf("waiting for %s %q field %s for output %s", gvk.Kind, objName, ref.FromObject.JSONPath, o.Name), nil
			}
			extracted[o.Name] = val
			if o.Sensitive {
				sensitive[o.Name] = true
			}
		}
	}

	return extracted, sensitive, "", nil
}

func validateOutputSecretName(instanceName, secName string) error {
	if secName == v1alpha1.EnvironmentVariablesSecret ||
		secName == v1alpha1.ChangesetSecretsName ||
		secName == v1alpha1.ProjectSecretsSecret ||
		secName == v1alpha1.EnvironmentSecretsSecret ||
		strings.HasPrefix(secName, v1alpha1.InstanceSecretsPrefix) ||
		strings.HasPrefix(secName, v1alpha1.StoreSecretsPrefix) ||
		strings.HasSuffix(secName, v1alpha1.OutputsSecretSuffix) ||
		strings.HasSuffix(secName, coreworkload.SecretsSecretSuffix) ||
		strings.HasSuffix(secName, "-files") ||
		strings.HasSuffix(secName, "-pull") {
		return fmt.Errorf("cannot read reserved secret %q", secName)
	}
	if secName != instanceName && !strings.HasPrefix(secName, instanceName+"-") {
		return fmt.Errorf("secret %q must be prefixed with %q", secName, instanceName+"-")
	}
	return nil
}

func evalJSONPath(obj map[string]any, expr string) (string, bool, error) {
	jp := jsonpath.New("output").AllowMissingKeys(true)
	if err := jp.Parse(expr); err != nil {
		return "", false, err
	}
	var buf bytes.Buffer
	if err := jp.Execute(&buf, obj); err != nil {
		return "", false, err
	}
	out := strings.TrimSpace(buf.String())
	if out == "" {
		return "", false, nil
	}
	return out, true, nil
}

func computeAggregateHealth(
	applied []*unstructured.Unstructured,
	pods []v1alpha1.InstancePodSummary,
) (available bool, reason, message string, desiredReplicas, readyReplicas int32, image string) {
	for _, p := range pods {
		if p.Ready {
			readyReplicas++
		}
		if image == "" && p.Image != "" {
			image = p.Image
		}
	}

	if len(applied) == 0 {
		return true, v1alpha1.ReasonAvailable, "reconciled", 0, readyReplicas, image
	}

	allReady := true
	var pendingMsgs []string

	for _, obj := range applied {
		kind := obj.GetKind()
		switch kind {
		case "Deployment":
			want, ok, _ := unstructured.NestedInt64(obj.Object, "spec", "replicas")
			if !ok {
				want = 1
			}
			desiredReplicas += int32(want)
			if image == "" {
				image = firstContainerImage(obj, "spec", "template", "spec", "containers")
			}
			obsGen, _, _ := unstructured.NestedInt64(obj.Object, "status", "observedGeneration")
			avail, _, _ := unstructured.NestedInt64(obj.Object, "status", "availableReplicas")
			updated, _, _ := unstructured.NestedInt64(obj.Object, "status", "updatedReplicas")
			if obsGen < obj.GetGeneration() || avail < want || updated < want {
				allReady = false
				pendingMsgs = append(pendingMsgs, fmt.Sprintf("Deployment %q: %d/%d replicas available", obj.GetName(), avail, want))
			}

		case "StatefulSet":
			want, ok, _ := unstructured.NestedInt64(obj.Object, "spec", "replicas")
			if !ok {
				want = 1
			}
			desiredReplicas += int32(want)
			if image == "" {
				image = firstContainerImage(obj, "spec", "template", "spec", "containers")
			}
			obsGen, _, _ := unstructured.NestedInt64(obj.Object, "status", "observedGeneration")
			ready, _, _ := unstructured.NestedInt64(obj.Object, "status", "readyReplicas")
			updated, _, _ := unstructured.NestedInt64(obj.Object, "status", "updatedReplicas")
			if obsGen < obj.GetGeneration() || ready < want || updated < want {
				allReady = false
				pendingMsgs = append(pendingMsgs, fmt.Sprintf("StatefulSet %q: %d/%d replicas ready", obj.GetName(), ready, want))
			}

		case "Service", "ConfigMap", "Secret", "PersistentVolumeClaim", "PodDisruptionBudget", "HorizontalPodAutoscaler", "HTTPRoute":
			// Non-workload supporting objects are considered ready once applied.

		case "CronJob":
			// Scheduled CronJobs are considered ready once applied.
			if image == "" {
				image = firstContainerImage(obj, "spec", "jobTemplate", "spec", "template", "spec", "containers")
			}

		case "Job":
			if image == "" {
				image = firstContainerImage(obj, "spec", "template", "spec", "containers")
			}
			jobReady, msg := evaluateJobReadiness(obj)
			if !jobReady {
				allReady = false
				pendingMsgs = append(pendingMsgs, fmt.Sprintf("Job %q: %s", obj.GetName(), msg))
			}

		default:
			// Third-party CRD (e.g. CloudNativePG Cluster, Strimzi Kafka, etc.).
			if reps, ok, _ := unstructured.NestedInt64(obj.Object, "spec", "instances"); ok && reps > 0 {
				desiredReplicas += int32(reps)
			}
			if img, ok, _ := unstructured.NestedString(obj.Object, "spec", "imageName"); ok && image == "" {
				image = img
			}
			crdReady, msg := evaluateCRDReadiness(obj)
			if !crdReady {
				allReady = false
				pendingMsgs = append(pendingMsgs, fmt.Sprintf("%s %q: %s", kind, obj.GetName(), msg))
			}
		}
	}

	if !allReady {
		return false, v1alpha1.ReasonDeploying, strings.Join(pendingMsgs, "; "), desiredReplicas, readyReplicas, image
	}
	return true, v1alpha1.ReasonAvailable, fmt.Sprintf("%d objects reconciled and ready", len(applied)), desiredReplicas, readyReplicas, image
}

func evaluateJobReadiness(obj *unstructured.Unstructured) (bool, string) {
	statusMap, ok, _ := unstructured.NestedMap(obj.Object, "status")
	if !ok || len(statusMap) == 0 {
		return false, "waiting for job completion"
	}

	var (
		hasFailed        bool
		failedMsg        string
		hasFailureTarget bool
		failureTargetMsg string
		complete         bool
		suspended        bool
		suspendMsg       string
	)
	if conds, ok := statusMap["conditions"].([]any); ok {
		for _, raw := range conds {
			cm, ok := raw.(map[string]any)
			if !ok {
				continue
			}
			ctype, _ := cm["type"].(string)
			cstatus, _ := cm["status"].(string)
			if cstatus != "True" {
				continue
			}
			cmsg, _ := cm["message"].(string)
			creason, _ := cm["reason"].(string)
			switch ctype {
			case "Failed":
				hasFailed = true
				if msg := firstNonEmpty(cmsg, creason); msg != "" {
					failedMsg = msg
				}
			case "FailureTarget":
				hasFailureTarget = true
				if msg := firstNonEmpty(cmsg, creason); msg != "" {
					failureTargetMsg = msg
				}
			case "Complete":
				complete = true
			case "Suspended":
				suspended = true
				if suspendMsg == "" {
					suspendMsg = firstNonEmpty(cmsg, creason, "job suspended")
				}
			}
		}
	}
	if hasFailed {
		return false, firstNonEmpty(failedMsg, "job failed")
	}
	if hasFailureTarget {
		return false, firstNonEmpty(failureTargetMsg, "job failed")
	}
	if complete {
		return true, ""
	}
	if suspended {
		return false, suspendMsg
	}

	failed, _, _ := unstructured.NestedInt64(obj.Object, "status", "failed")
	active, _, _ := unstructured.NestedInt64(obj.Object, "status", "active")
	succeeded, _, _ := unstructured.NestedInt64(obj.Object, "status", "succeeded")

	if failed > 0 {
		if active > 0 {
			return false, fmt.Sprintf("job retrying (%d active, %d failed)", active, failed)
		}
		return false, fmt.Sprintf("job has %d failed attempt(s)", failed)
	}
	if active > 0 {
		return false, "job running"
	}
	if succeeded > 0 {
		want, ok, _ := unstructured.NestedInt64(obj.Object, "spec", "completions")
		if !ok || want <= 0 {
			want = 1
		}
		if succeeded >= want {
			return true, ""
		}
		return false, fmt.Sprintf("%d/%d completions succeeded", succeeded, want)
	}
	return false, "waiting for job completion"
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if strings.TrimSpace(v) != "" {
			return v
		}
	}
	return ""
}

func evaluateCRDReadiness(obj *unstructured.Unstructured) (bool, string) {
	statusMap, ok, _ := unstructured.NestedMap(obj.Object, "status")
	if !ok || len(statusMap) == 0 {
		return false, "waiting for controller status"
	}
	if conds, ok := statusMap["conditions"].([]any); ok && len(conds) > 0 {
		for _, raw := range conds {
			cm, ok := raw.(map[string]any)
			if !ok {
				continue
			}
			ctype, _ := cm["type"].(string)
			cstatus, _ := cm["status"].(string)
			cmsg, _ := cm["message"].(string)
			if ctype == "Ready" || ctype == "Available" || ctype == "Synced" {
				if cstatus == "True" {
					return true, ""
				}
				if cmsg == "" {
					cmsg = fmt.Sprintf("%s=%s", ctype, cstatus)
				}
				return false, cmsg
			}
		}
	}
	if phase, ok := statusMap["phase"].(string); ok && phase != "" {
		lower := strings.ToLower(phase)
		if lower == "ready" || lower == "running" || lower == "active" || strings.Contains(lower, "healthy") {
			return true, ""
		}
		return false, phase
	}
	return true, ""
}

func firstContainerImage(obj *unstructured.Unstructured, fields ...string) string {
	containers, ok, _ := unstructured.NestedSlice(obj.Object, fields...)
	if !ok || len(containers) == 0 {
		return ""
	}
	cm, ok := containers[0].(map[string]any)
	if !ok {
		return ""
	}
	img, _ := cm["image"].(string)
	return img
}

func nonNilMap(m map[string]any) map[string]any {
	if m == nil {
		return map[string]any{}
	}
	return m
}

func toV1Alpha1Outputs(in *coreworkload.OutputsResult) *workload.OutputsResult {
	out := &workload.OutputsResult{
		StatusOutputs: map[string]v1alpha1.OutputValue{},
		SecretData:    map[string][]byte{},
	}
	if in == nil {
		return out
	}
	for k, v := range in.StatusOutputs {
		out.StatusOutputs[k] = v1alpha1.OutputValue{
			Value:     v.Value,
			Sensitive: v.Sensitive,
		}
	}
	for k, v := range in.SecretData {
		out.SecretData[k] = slices.Clone(v)
	}
	return out
}
