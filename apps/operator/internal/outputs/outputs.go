// Package outputs extracts declared plugin component outputs from deployed
// Kubernetes resources and splits non-sensitive status outputs from sensitive
// Secret data.
package outputs

import (
	"bytes"
	"context"
	"fmt"
	"maps"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"text/template"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"sigs.k8s.io/controller-runtime/pkg/client"

	v1alpha1 "github.com/moonrakeproject/moonrake/apps/operator/api/v1alpha1"
	"github.com/moonrakeproject/moonrake/apps/operator/internal/oci"
)

// SecretName returns the managed Secret name holding sensitive outputs for an
// instance.
func SecretName(instanceName string) string {
	return instanceName + v1alpha1.OutputsSecretSuffix
}

var (
	outputFieldRefPattern = regexp.MustCompile(`\.outputs\.([A-Za-z_][A-Za-z0-9_]*)`)
	outputIndexRefPattern = regexp.MustCompile(`index\s+\.outputs\s+"([A-Za-z_][A-Za-z0-9_]*)"`)
)

// ExtractArgs configures output extraction for a single Instance.
type ExtractArgs struct {
	// Reader reads Secrets and Services directly from the API server.
	Reader client.Reader
	// Namespace is the Environment namespace (<project>-<environment>).
	Namespace string
	// InstanceName is the Instance name.
	InstanceName string
	// ComponentName is the Component name (defaults to InstanceName when empty).
	ComponentName string
	// Declared lists the outputs from the plugin component type manifest.
	Declared []oci.OutputManifest
}

// Result holds extracted outputs separated into status metadata and sensitive
// Secret data, plus any outputs whose backing resources do not exist yet.
type Result struct {
	// StatusOutputs maps output name to its status entry. Sensitive outputs
	// always have an empty Value and Sensitive=true.
	StatusOutputs map[string]v1alpha1.OutputValue
	// SecretData maps each sensitive output name to its raw value bytes for
	// storage in <instance>-outputs.
	SecretData map[string][]byte
	// Missing lists declared output names whose source resource or referenced
	// output is not yet available.
	Missing []string
}

// Extract evaluates args.Declared against Kubernetes resources in
// args.Namespace. Non-template sources (secret, service, literal) are extracted
// first, followed by template expressions that may reference them via
// {{.outputs.KEY}}, {{.instance}}, and {{.namespace}}.
func Extract(ctx context.Context, args ExtractArgs) (*Result, error) {
	res := &Result{
		StatusOutputs: map[string]v1alpha1.OutputValue{},
		SecretData:    map[string][]byte{},
	}
	if len(args.Declared) == 0 {
		return res, nil
	}

	resolved := make(map[string]string, len(args.Declared))
	sensitiveSet := make(map[string]bool)
	missingSet := make(map[string]bool)
	var templates []oci.OutputManifest

	record := func(o oci.OutputManifest, val string, sensitive bool) {
		resolved[o.Name] = val
		if sensitive {
			sensitiveSet[o.Name] = true
			res.StatusOutputs[o.Name] = v1alpha1.OutputValue{Sensitive: true}
			res.SecretData[o.Name] = []byte(val)
		} else {
			res.StatusOutputs[o.Name] = v1alpha1.OutputValue{Value: val, Sensitive: false}
		}
	}

	// Pass 1: direct sources (secret, service, literal).
	for _, o := range args.Declared {
		if o.Source == "" {
			continue
		}
		if strings.HasPrefix(o.Source, "template:") {
			templates = append(templates, o)
			continue
		}
		val, found, err := extractDirect(ctx, args, o.Source)
		if err != nil {
			return nil, fmt.Errorf("output %q: %w", o.Name, err)
		}
		if !found {
			missingSet[o.Name] = true
			continue
		}
		record(o, val, o.Sensitive)
	}

	// Pass 2: multi-pass resolution for template expressions referencing
	// {{.instance}}, {{.namespace}}, and {{.outputs.KEY}} so declaration order
	// between interdependent templates does not matter.
	pending := templates
	for pass := 0; len(pending) > 0 && pass < len(templates); pass++ {
		var next []oci.OutputManifest
		progressed := false
		for _, o := range pending {
			expr := strings.TrimPrefix(o.Source, "template:")
			val, found, tainted, err := expandTemplate(expr, args.InstanceName, args.Namespace, resolved, sensitiveSet)
			if err != nil {
				return nil, fmt.Errorf("output %q: %w", o.Name, err)
			}
			if !found {
				next = append(next, o)
				continue
			}
			record(o, val, o.Sensitive || tainted)
			progressed = true
		}
		pending = next
		if !progressed {
			break
		}
	}
	if len(pending) > 0 {
		if cycleName := detectTemplateCycle(pending); cycleName != "" {
			return nil, fmt.Errorf("output %q: cyclic template output dependency detected", cycleName)
		}
		for _, o := range pending {
			missingSet[o.Name] = true
		}
	}

	if len(missingSet) > 0 {
		res.Missing = make([]string, 0, len(missingSet))
		for name := range missingSet {
			res.Missing = append(res.Missing, name)
		}
		slices.Sort(res.Missing)
	}
	return res, nil
}

func extractDirect(ctx context.Context, args ExtractArgs, source string) (val string, found bool, err error) {
	kind, rest, ok := strings.Cut(source, ":")
	if !ok {
		return "", false, fmt.Errorf("invalid output source %q: expected <kind>:<spec>", source)
	}

	switch kind {
	case "literal":
		return rest, true, nil

	case "secret":
		rawName, key, hasKey := strings.Cut(rest, ":")
		if !hasKey || rawName == "" || key == "" {
			return "", false, fmt.Errorf("invalid secret source %q: expected secret:<name>:<key>", source)
		}
		name, err := expandBasic(rawName, args.InstanceName, args.Namespace)
		if err != nil {
			return "", false, fmt.Errorf("expand secret name %q: %w", rawName, err)
		}
		componentName := args.ComponentName
		if componentName == "" {
			componentName = args.InstanceName
		}
		if name == v1alpha1.EnvironmentVariablesSecret {
			return "", false, fmt.Errorf("secret %q is forbidden: cannot read environment variables secret", name)
		}
		if args.Reader == nil {
			return "", false, nil
		}
		var secret corev1.Secret
		if err := args.Reader.Get(ctx, client.ObjectKey{Namespace: args.Namespace, Name: name}, &secret); err != nil {
			if apierrors.IsNotFound(err) {
				return "", false, nil
			}
			return "", false, fmt.Errorf("get secret %s/%s: %w", args.Namespace, name, err)
		}
		if err := validateSecretOwnership(&secret, componentName, args.InstanceName); err != nil {
			return "", false, err
		}
		data, exists := secret.Data[key]
		if !exists {
			return "", false, nil
		}
		return string(data), true, nil

	case "service":
		rawName, field, hasField := strings.Cut(rest, ":")
		if !hasField || rawName == "" || field == "" {
			return "", false, fmt.Errorf("invalid service source %q: expected service:<name>:host|port", source)
		}
		name, err := expandBasic(rawName, args.InstanceName, args.Namespace)
		if err != nil {
			return "", false, fmt.Errorf("expand service name %q: %w", rawName, err)
		}
		switch {
		case field == "host":
			return fmt.Sprintf("%s.%s.svc", name, args.Namespace), true, nil
		case field == "port" || strings.HasPrefix(field, "port:"):
			if args.Reader == nil {
				return "", false, nil
			}
			portName := strings.TrimPrefix(field, "port:")
			if field == "port" {
				portName = ""
			}
			var svc corev1.Service
			if err := args.Reader.Get(ctx, client.ObjectKey{Namespace: args.Namespace, Name: name}, &svc); err != nil {
				if apierrors.IsNotFound(err) {
					return "", false, nil
				}
				return "", false, fmt.Errorf("get service %s/%s: %w", args.Namespace, name, err)
			}
			if len(svc.Spec.Ports) == 0 {
				return "", false, nil
			}
			if portName == "" {
				return strconv.Itoa(int(svc.Spec.Ports[0].Port)), true, nil
			}
			for _, p := range svc.Spec.Ports {
				if p.Name == portName {
					return strconv.Itoa(int(p.Port)), true, nil
				}
			}
			return "", false, nil
		default:
			return "", false, fmt.Errorf("unsupported service output field %q in %q", field, source)
		}

	default:
		return "", false, fmt.Errorf("unsupported output source kind %q", kind)
	}
}

func expandBasic(expr, instance, namespace string) (string, error) {
	if !strings.Contains(expr, "{{") {
		return expr, nil
	}
	tmpl, err := template.New("name").Option("missingkey=error").Parse(expr)
	if err != nil {
		return "", err
	}
	var buf bytes.Buffer
	if err := tmpl.Execute(&buf, map[string]any{
		"instance":  instance,
		"namespace": namespace,
	}); err != nil {
		return "", err
	}
	return buf.String(), nil
}

func validateSecretOwnership(secret *corev1.Secret, componentName, instanceName string) error {
	if secret.Name == v1alpha1.EnvironmentVariablesSecret {
		return fmt.Errorf("secret %q is forbidden: cannot read environment variables secret", secret.Name)
	}
	if ownerComp := secret.Labels[v1alpha1.LabelComponent]; ownerComp != "" {
		if ownerComp != componentName {
			return fmt.Errorf("secret %q belongs to component %q, not %q", secret.Name, ownerComp, componentName)
		}
		return nil
	}
	if ownerInst := secret.Labels[v1alpha1.LabelInstance]; ownerInst != "" {
		if ownerInst != instanceName {
			return fmt.Errorf("secret %q belongs to instance %q, not %q", secret.Name, ownerInst, instanceName)
		}
		return nil
	}
	if appInst := secret.Labels["app.kubernetes.io/instance"]; appInst != "" {
		if appInst == instanceName {
			return nil
		}
		return fmt.Errorf("secret %q belongs to instance %q, not %q", secret.Name, appInst, instanceName)
	}
	if strings.HasPrefix(secret.Name, instanceName+"-") {
		return nil
	}
	return fmt.Errorf("secret %q is not owned by component %q", secret.Name, componentName)
}

func expandTemplate(
	expr, instance, namespace string,
	resolved map[string]string,
	sensitiveSet map[string]bool,
) (val string, found bool, tainted bool, err error) {
	tmpl, err := template.New("output").Option("missingkey=error").Parse(expr)
	if err != nil {
		return "", false, false, fmt.Errorf("parse template %q: %w", expr, err)
	}
	var buf bytes.Buffer
	err = tmpl.Execute(&buf, map[string]any{
		"instance":  instance,
		"namespace": namespace,
		"outputs":   resolved,
	})
	if err != nil {
		// Missing key in .outputs means a prerequisite output is not ready yet.
		if strings.Contains(err.Error(), "map has no entry for key") {
			return "", false, false, nil
		}
		return "", false, false, fmt.Errorf("execute template %q: %w", expr, err)
	}
	out := buf.String()
	return out, true, templateUsesSensitive(tmpl, expr, instance, namespace, resolved, sensitiveSet, out), nil
}

func templateUsesSensitive(
	tmpl *template.Template,
	expr, instance, namespace string,
	resolved map[string]string,
	sensitiveSet map[string]bool,
	rendered string,
) bool {
	if len(sensitiveSet) == 0 {
		return false
	}
	for _, ref := range extractTemplateOutputRefs(expr) {
		if sensitiveSet[ref] {
			return true
		}
	}

	// Probe with sensitive keys removed to catch indirect forms like
	// {{with .outputs}}{{.SECRET}}{{end}} or {{index .outputs "SECRET"}}.
	nonSensitive := make(map[string]string, len(resolved))
	mutated := maps.Clone(resolved)
	for k, v := range resolved {
		if !sensitiveSet[k] {
			nonSensitive[k] = v
			continue
		}
		marker := "__moonrake_taint_probe_" + k + "__"
		if v == marker {
			marker += "_alt"
		}
		mutated[k] = marker
	}

	var probeBuf bytes.Buffer
	if err := tmpl.Execute(&probeBuf, map[string]any{
		"instance":  instance,
		"namespace": namespace,
		"outputs":   nonSensitive,
	}); err != nil || probeBuf.String() != rendered {
		return true
	}

	probeBuf.Reset()
	if err := tmpl.Execute(&probeBuf, map[string]any{
		"instance":  instance,
		"namespace": namespace,
		"outputs":   mutated,
	}); err != nil || probeBuf.String() != rendered {
		return true
	}
	return false
}

func extractTemplateOutputRefs(expr string) []string {
	var refs []string
	for _, m := range outputFieldRefPattern.FindAllStringSubmatch(expr, -1) {
		refs = append(refs, m[1])
	}
	for _, m := range outputIndexRefPattern.FindAllStringSubmatch(expr, -1) {
		refs = append(refs, m[1])
	}
	return refs
}

func detectTemplateCycle(pending []oci.OutputManifest) string {
	pendingSet := make(map[string]bool, len(pending))
	deps := make(map[string][]string, len(pending))
	for _, o := range pending {
		pendingSet[o.Name] = true
	}
	for _, o := range pending {
		expr := strings.TrimPrefix(o.Source, "template:")
		for _, ref := range extractTemplateOutputRefs(expr) {
			if pendingSet[ref] {
				deps[o.Name] = append(deps[o.Name], ref)
			}
		}
	}

	const (
		unvisited = 0
		visiting  = 1
		visited   = 2
	)
	state := make(map[string]int, len(pending))
	var dfs func(name string) string
	dfs = func(name string) string {
		state[name] = visiting
		for _, next := range deps[name] {
			if state[next] == visiting {
				return next
			}
			if state[next] == unvisited {
				if cyc := dfs(next); cyc != "" {
					return cyc
				}
			}
		}
		state[name] = visited
		return ""
	}
	for _, o := range pending {
		if state[o.Name] == unvisited {
			if cyc := dfs(o.Name); cyc != "" {
				return cyc
			}
		}
	}
	return ""
}
