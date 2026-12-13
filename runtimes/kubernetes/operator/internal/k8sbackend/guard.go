package k8sbackend

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"

	"k8s.io/apimachinery/pkg/api/meta"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"

	coreworkload "github.com/moonrakeproject/moonrake/packages/core/workload"
	v1alpha1 "github.com/moonrakeproject/moonrake/state/crd/api/v1alpha1"
)

// Guard limits preventing oversized or abusive rendered payloads.
const (
	MaxRenderedBytes   = 4 << 20 // 4 MiB total YAML per instance
	MaxRenderedObjects = 100
)

// IsHardDenied reports whether gvk is unconditionally forbidden in component
// instances (cluster-scoped or privilege/control-plane resources).
func IsHardDenied(gvk schema.GroupVersionKind) bool {
	if gvk.Group == "rbac.authorization.k8s.io" ||
		gvk.Group == "admissionregistration.k8s.io" ||
		gvk.Group == "apiextensions.k8s.io" ||
		gvk.Group == "certificates.k8s.io" ||
		gvk.Group == "apiregistration.k8s.io" ||
		gvk.Group == v1alpha1.GroupVersion.Group {
		return true
	}
	if gvk.Group == "" {
		switch gvk.Kind {
		case "Namespace", "ServiceAccount", "Node", "PersistentVolume", "LimitRange", "ResourceQuota":
			return true
		}
	}
	return false
}

// IsDefaultAllowed reports whether gvk is a safe built-in workload resource
// permitted without third-party CRD approval.
func IsDefaultAllowed(gvk schema.GroupVersionKind) bool {
	switch gvk.Group {
	case "":
		switch gvk.Kind {
		case "ConfigMap", "Secret", "Service", "PersistentVolumeClaim":
			return true
		}
	case "apps":
		switch gvk.Kind {
		case "Deployment", "StatefulSet":
			return true
		}
	case "batch":
		switch gvk.Kind {
		case "Job", "CronJob":
			return true
		}
	case "autoscaling":
		if gvk.Kind == "HorizontalPodAutoscaler" {
			return true
		}
	case "policy":
		if gvk.Kind == "PodDisruptionBudget" {
			return true
		}
	case "gateway.networking.k8s.io":
		if gvk.Kind == "HTTPRoute" {
			return true
		}
	}
	return false
}

// ValidateObjectArgs configures fail-closed validation of one rendered
// Kubernetes object prior to Server-Side Apply.
type ValidateObjectArgs struct {
	Object             *unstructured.Unstructured
	InstanceName       string
	Namespace          string
	RESTMapper         meta.RESTMapper
	DeclaredCRDs       []ResourceRef
	ApprovedCRDs       []string
	AllowedBuiltInGVKs []string // canonical GVKs ("group/version/Kind") explicitly permitted for built-in templates
}

// ValidateObject enforces namespace jailing, GVK allowlist/approval, reserved
// Secret protection, Helm hook rejection, and Pod security hardening.
func ValidateObject(args ValidateObjectArgs) error {
	obj := args.Object
	if obj == nil {
		return fmt.Errorf("rendered object is nil")
	}

	gvk := obj.GroupVersionKind()
	if gvk.Kind == "" || gvk.Version == "" {
		return fmt.Errorf("rendered object missing apiVersion or kind")
	}
	name := strings.TrimSpace(obj.GetName())
	if name == "" {
		return fmt.Errorf("rendered %s missing metadata.name", gvk.String())
	}

	// Reject Helm lifecycle hooks (pre-install, post-upgrade, etc.).
	if ann := obj.GetAnnotations(); ann != nil {
		if hook, ok := ann["helm.sh/hook"]; ok && strings.TrimSpace(hook) != "" {
			return fmt.Errorf("%s %q uses unsupported helm.sh/hook %q", gvk.Kind, name, hook)
		}
	}

	// 1. Hard-denied control-plane / RBAC / Moonrake CRDs.
	if IsHardDenied(gvk) {
		return fmt.Errorf("resource %s %q is forbidden in Moonrake component instances", FormatGVK(obj.GetAPIVersion(), gvk.Kind), name)
	}

	// 2. Namespace jail: reject cluster-scoped objects and cross-namespace escapes.
	if ns := strings.TrimSpace(obj.GetNamespace()); ns != "" && ns != args.Namespace {
		return fmt.Errorf("%s %q targets namespace %q outside instance namespace %q", gvk.Kind, name, ns, args.Namespace)
	}
	if args.RESTMapper != nil {
		mapping, err := args.RESTMapper.RESTMapping(gvk.GroupKind(), gvk.Version)
		if err != nil {
			return fmt.Errorf("resolve CRD/resource %s: %w", FormatGVK(obj.GetAPIVersion(), gvk.Kind), err)
		}
		if mapping.Scope.Name() != meta.RESTScopeNameNamespace {
			return fmt.Errorf("cluster-scoped resource %s %q is not allowed in component instances", FormatGVK(obj.GetAPIVersion(), gvk.Kind), name)
		}
	}

	// 3. Default allowlist OR explicitly allowed built-in GVK OR declared + approved third-party CRD.
	canonical := FormatGVK(obj.GetAPIVersion(), gvk.Kind)
	if !IsDefaultAllowed(gvk) && !slices.Contains(args.AllowedBuiltInGVKs, canonical) {
		declared := false
		for _, rr := range args.DeclaredCRDs {
			if rr.String() == canonical {
				declared = true
				break
			}
		}
		if !declared {
			return fmt.Errorf("resource %s %q is not declared in requiredResources", canonical, name)
		}
		if !slices.Contains(args.ApprovedCRDs, canonical) {
			return fmt.Errorf("resource %s %q is not approved in Plugin.spec.approvedRuntimePermissions", canonical, name)
		}
	}

	// 4. Protect reserved platform Secrets and enforce <instance>- prefix on Secrets.
	if gvk.Group == "" && gvk.Kind == "Secret" {
		if name == v1alpha1.EnvironmentVariablesSecret ||
			name == coreworkload.OutputsSecretName(args.InstanceName) ||
			name == coreworkload.SecretsSecretName(args.InstanceName) ||
			name == coreworkload.FilesSecretName(args.InstanceName) ||
			strings.HasSuffix(name, v1alpha1.OutputsSecretSuffix) {
			return fmt.Errorf("secret %q conflicts with a Moonrake-reserved Secret name", name)
		}
		if name != args.InstanceName && !strings.HasPrefix(name, args.InstanceName+"-") {
			return fmt.Errorf("secret %q must be prefixed with %q", name, args.InstanceName+"-")
		}
	}

	// Protect Moonrake inventory ConfigMap name.
	if gvk.Group == "" && gvk.Kind == "ConfigMap" && name == InventoryConfigMapName(args.InstanceName) {
		return fmt.Errorf("configmap %q conflicts with Moonrake inventory ConfigMap", name)
	}

	// 5. Inspect PodSpec security fields on standard workload kinds.
	if podSpec, found := extractPodSpec(obj); found {
		if err := validatePodSpec(gvk.Kind, name, podSpec); err != nil {
			return err
		}
	}

	return nil
}

func extractPodSpec(obj *unstructured.Unstructured) (map[string]any, bool) {
	switch obj.GetKind() {
	case "Pod":
		spec, ok, _ := unstructured.NestedMap(obj.Object, "spec")
		return spec, ok
	case "Deployment", "StatefulSet", "ReplicaSet", "ReplicationController", "DaemonSet", "Job":
		spec, ok, _ := unstructured.NestedMap(obj.Object, "spec", "template", "spec")
		return spec, ok
	case "CronJob":
		spec, ok, _ := unstructured.NestedMap(obj.Object, "spec", "jobTemplate", "spec", "template", "spec")
		return spec, ok
	default:
		return nil, false
	}
}

func validatePodSpec(kind, name string, podSpec map[string]any) error {
	for _, flag := range []string{"hostNetwork", "hostPID", "hostIPC"} {
		if v, ok := podSpec[flag].(bool); ok && v {
			return fmt.Errorf("%s %q sets forbidden pod field %s=true", kind, name, flag)
		}
	}
	if v, ok := podSpec["automountServiceAccountToken"].(bool); ok && v {
		return fmt.Errorf("%s %q sets forbidden automountServiceAccountToken=true", kind, name)
	}
	for _, saField := range []string{"serviceAccountName", "serviceAccount"} {
		if raw, exists := podSpec[saField]; exists && raw != nil {
			sa, ok := raw.(string)
			if !ok {
				return fmt.Errorf("%s %q sets invalid pod field %s", kind, name, saField)
			}
			if trimmed := strings.TrimSpace(sa); trimmed != "" && sa != "default" {
				return fmt.Errorf("%s %q sets forbidden pod field %s=%q", kind, name, saField, sa)
			}
		}
	}
	if vols, ok := podSpec["volumes"].([]any); ok {
		for _, raw := range vols {
			vm, ok := raw.(map[string]any)
			if !ok {
				continue
			}
			if _, hasHostPath := vm["hostPath"]; hasHostPath {
				return fmt.Errorf("%s %q uses forbidden hostPath volume", kind, name)
			}
		}
	}
	for _, field := range []string{"containers", "initContainers", "ephemeralContainers"} {
		containers, ok := podSpec[field].([]any)
		if !ok {
			continue
		}
		for _, raw := range containers {
			cm, ok := raw.(map[string]any)
			if !ok {
				continue
			}
			if err := validateContainerSpec(kind, name, cm); err != nil {
				return err
			}
		}
	}
	return nil
}

func validateContainerSpec(kind, name string, cm map[string]any) error {
	containerName := cm["name"]
	if rawPorts, exists := cm["ports"]; exists && rawPorts != nil {
		ports, ok := rawPorts.([]any)
		if !ok {
			return fmt.Errorf("%s %q sets invalid ports on container %v", kind, name, containerName)
		}
		for _, rawPort := range ports {
			pm, ok := rawPort.(map[string]any)
			if !ok {
				continue
			}
			if hp, exists := pm["hostPort"]; exists && hasForbiddenHostPort(hp) {
				return fmt.Errorf("%s %q sets forbidden hostPort=%v on container %v", kind, name, hp, containerName)
			}
		}
	}

	rawSC, exists := cm["securityContext"]
	if !exists || rawSC == nil {
		return nil
	}
	sc, ok := rawSC.(map[string]any)
	if !ok {
		return fmt.Errorf("%s %q sets invalid securityContext on container %v", kind, name, containerName)
	}
	if priv, ok := sc["privileged"].(bool); ok && priv {
		return fmt.Errorf("%s %q sets forbidden privileged=true on container %v", kind, name, containerName)
	}
	if rawProcMount, exists := sc["procMount"]; exists && rawProcMount != nil {
		pm, ok := rawProcMount.(string)
		if !ok {
			return fmt.Errorf("%s %q sets invalid procMount on container %v", kind, name, containerName)
		}
		if trimmed := strings.TrimSpace(pm); trimmed != "" && pm != "Default" {
			return fmt.Errorf("%s %q sets forbidden procMount=%q on container %v", kind, name, pm, containerName)
		}
	}
	if rawCaps, exists := sc["capabilities"]; exists && rawCaps != nil {
		caps, ok := rawCaps.(map[string]any)
		if !ok {
			return fmt.Errorf("%s %q sets invalid capabilities on container %v", kind, name, containerName)
		}
		if rawAdd, exists := caps["add"]; exists && rawAdd != nil {
			addList, ok := rawAdd.([]any)
			if !ok {
				return fmt.Errorf("%s %q sets invalid capabilities.add on container %v", kind, name, containerName)
			}
			for _, rawCap := range addList {
				capStr, ok := rawCap.(string)
				if !ok {
					return fmt.Errorf("%s %q sets invalid capability in capabilities.add on container %v", kind, name, containerName)
				}
				if strings.ToUpper(strings.TrimSpace(capStr)) != "NET_BIND_SERVICE" {
					return fmt.Errorf("%s %q sets forbidden capability %q in capabilities.add on container %v", kind, name, capStr, containerName)
				}
			}
		}
	}
	return nil
}

func hasForbiddenHostPort(v any) bool {
	switch n := v.(type) {
	case nil:
		return false
	case int:
		return n != 0
	case int32:
		return n != 0
	case int64:
		return n != 0
	case uint:
		return n != 0
	case uint32:
		return n != 0
	case uint64:
		return n != 0
	case float32:
		return n != 0
	case float64:
		return n != 0
	case json.Number:
		if i, err := n.Int64(); err == nil {
			return i != 0
		}
		if f, err := n.Float64(); err == nil {
			return f != 0
		}
		return true
	default:
		return true
	}
}
