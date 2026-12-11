// Package outputs extracts declared plugin service outputs from deployed
// Kubernetes resources and splits non-sensitive status outputs from sensitive
// Secret data.
package outputs

import (
	"bytes"
	"context"
	"fmt"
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

// ExtractArgs configures output extraction for a single ServiceInstance.
type ExtractArgs struct {
	// Reader reads Secrets and Services directly from the API server.
	Reader client.Reader
	// Namespace is the Environment namespace (<project>-<environment>).
	Namespace string
	// InstanceName is the ServiceInstance name.
	InstanceName string
	// Declared lists the outputs from the plugin service type manifest.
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
	missingSet := make(map[string]bool)
	var templates []oci.OutputManifest

	record := func(o oci.OutputManifest, val string) {
		resolved[o.Name] = val
		if o.Sensitive {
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
		record(o, val)
	}

	// Pass 2: template expressions referencing {{.instance}}, {{.namespace}}, {{.outputs.KEY}}.
	for _, o := range templates {
		expr := strings.TrimPrefix(o.Source, "template:")
		val, found, err := expandTemplate(expr, args.InstanceName, args.Namespace, resolved)
		if err != nil {
			return nil, fmt.Errorf("output %q: %w", o.Name, err)
		}
		if !found {
			missingSet[o.Name] = true
			continue
		}
		record(o, val)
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

func expandTemplate(expr, instance, namespace string, resolved map[string]string) (string, bool, error) {
	tmpl, err := template.New("output").Option("missingkey=error").Parse(expr)
	if err != nil {
		return "", false, fmt.Errorf("parse template %q: %w", expr, err)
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
			return "", false, nil
		}
		return "", false, fmt.Errorf("execute template %q: %w", expr, err)
	}
	return buf.String(), true, nil
}
