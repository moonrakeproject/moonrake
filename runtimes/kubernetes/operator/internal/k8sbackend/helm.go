package k8sbackend

import (
	"fmt"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strconv"
	"strings"

	"helm.sh/helm/v3/pkg/chart/loader"
	"helm.sh/helm/v3/pkg/chartutil"
	"helm.sh/helm/v3/pkg/engine"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"

	"github.com/moonrakeproject/moonrake/packages/core/oci"
	coreworkload "github.com/moonrakeproject/moonrake/packages/core/workload"
)

// RenderHelmChart loads a local or build-vendored Helm chart from artifact's
// Kubernetes runtime bundle, renders templated values, and runs Helm's template
// engine offline (with lookup disabled) to produce unstructured objects.
func RenderHelmChart(
	artifact *oci.CachedArtifact,
	cfg *HelmConfig,
	instanceName, namespace string,
	data map[string]any,
) ([]*unstructured.Unstructured, error) {
	if artifact == nil {
		return nil, fmt.Errorf("plugin artifact is nil")
	}
	if cfg == nil || strings.TrimSpace(cfg.Chart) == "" {
		return nil, fmt.Errorf("helm chart path is required")
	}

	chartPath, err := resolveSafeChartPath(artifact, cfg.Chart)
	if err != nil {
		return nil, err
	}

	chrt, err := loader.Load(chartPath)
	if err != nil {
		return nil, fmt.Errorf("load helm chart %q: %w", cfg.Chart, err)
	}
	if err := chrt.Validate(); err != nil {
		return nil, fmt.Errorf("invalid helm chart %q: %w", cfg.Chart, err)
	}
	if len(chrt.CRDObjects()) > 0 {
		return nil, fmt.Errorf("helm chart %q bundles cluster-scoped CRDs in crds/; install CRDs separately as a cluster admin", cfg.Chart)
	}

	values, err := renderHelmValues(cfg.Values, data)
	if err != nil {
		return nil, fmt.Errorf("render helm values: %w", err)
	}

	releaseName := instanceName
	if strings.TrimSpace(cfg.ReleaseName) != "" {
		rn, err := coreworkload.RenderTemplate(cfg.ReleaseName, data)
		if err != nil {
			return nil, fmt.Errorf("render helm releaseName: %w", err)
		}
		if trimmed := strings.TrimSpace(rn); trimmed != "" {
			releaseName = trimmed
		}
	}

	opts := chartutil.ReleaseOptions{
		Name:      releaseName,
		Namespace: namespace,
		Revision:  1,
		IsInstall: true,
		IsUpgrade: false,
	}
	caps := chartutil.DefaultCapabilities.Copy()
	renderVals, err := chartutil.ToRenderValues(chrt, values, opts, caps)
	if err != nil {
		return nil, fmt.Errorf("build helm render values: %w", err)
	}

	// Offline engine with zero REST config: Helm's lookup() function is disabled.
	eng := engine.Engine{
		Strict:   false,
		LintMode: false,
	}
	files, err := eng.Render(chrt, renderVals)
	if err != nil {
		return nil, fmt.Errorf("render helm chart %q: %w", cfg.Chart, err)
	}

	fileNames := make([]string, 0, len(files))
	for name := range files {
		fileNames = append(fileNames, name)
	}
	slices.Sort(fileNames)

	var (
		objects    []*unstructured.Unstructured
		totalBytes int
	)
	for _, name := range fileNames {
		if strings.HasSuffix(name, "NOTES.txt") ||
			strings.HasPrefix(path.Base(name), "_") ||
			strings.Contains(name, "/templates/tests/") {
			continue
		}
		content := strings.TrimSpace(files[name])
		if content == "" {
			continue
		}
		totalBytes += len(content)
		if totalBytes > MaxRenderedBytes {
			return nil, fmt.Errorf("rendered helm chart %q exceeds limit of %d bytes", cfg.Chart, MaxRenderedBytes)
		}
		objs, err := decodeYAMLDocuments(name, []byte(content))
		if err != nil {
			return nil, err
		}
		for _, obj := range objs {
			if isHelmTestHookOnly(obj) {
				continue
			}
			objects = append(objects, obj)
		}
		if len(objects) > MaxRenderedObjects {
			return nil, fmt.Errorf("rendered helm chart %q exceeds limit of %d objects", cfg.Chart, MaxRenderedObjects)
		}
	}

	return objects, nil
}

func isHelmTestHookOnly(obj *unstructured.Unstructured) bool {
	if obj == nil {
		return false
	}
	hook := strings.TrimSpace(obj.GetAnnotations()["helm.sh/hook"])
	if hook == "" {
		return false
	}
	for _, p := range strings.Split(hook, ",") {
		switch strings.TrimSpace(p) {
		case "test", "test-success", "test-failure":
		default:
			return false
		}
	}
	return true
}

func resolveSafeChartPath(artifact *oci.CachedArtifact, relChart string) (string, error) {
	rtDir := artifact.RuntimeDir(RuntimeName)
	if rtDir == "" {
		return "", fmt.Errorf("plugin artifact does not contain a kubernetes runtime bundle")
	}
	cleaned := path.Clean(strings.TrimPrefix(relChart, "./"))
	if cleaned == "" || cleaned == "." || strings.HasPrefix(cleaned, "/") || strings.Contains(cleaned, "\\") ||
		cleaned == ".." || strings.HasPrefix(cleaned, "../") {
		return "", fmt.Errorf("invalid helm chart path %q", relChart)
	}
	absDir, err := filepath.Abs(rtDir)
	if err != nil {
		return "", fmt.Errorf("resolve runtime dir: %w", err)
	}
	target := filepath.Join(absDir, filepath.FromSlash(cleaned))
	rel, err := filepath.Rel(absDir, target)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
		return "", fmt.Errorf("helm chart path %q escapes runtime bundle", relChart)
	}
	info, err := os.Lstat(target)
	if err != nil {
		return "", fmt.Errorf("helm chart %q not found in runtime bundle: %w", relChart, err)
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return "", fmt.Errorf("helm chart path %q must not be a symlink", relChart)
	}
	return target, nil
}

// renderHelmValues recursively evaluates Go text/template strings inside a
// Helm values map, coercing pure numeric/boolean template results back to
// typed YAML scalars where appropriate.
func renderHelmValues(raw map[string]any, data map[string]any) (map[string]any, error) {
	if len(raw) == 0 {
		return map[string]any{}, nil
	}
	out := make(map[string]any, len(raw))
	for k, v := range raw {
		rv, err := renderHelmValue(v, data)
		if err != nil {
			return nil, fmt.Errorf("values.%s: %w", k, err)
		}
		out[k] = rv
	}
	return out, nil
}

func renderHelmValue(v any, data map[string]any) (any, error) {
	switch val := v.(type) {
	case string:
		if !strings.Contains(val, "{{") {
			return val, nil
		}
		rendered, err := coreworkload.RenderTemplate(val, data)
		if err != nil {
			return nil, err
		}
		// Coerce exact single-expression templates that resolve to bool or int.
		trimmed := strings.TrimSpace(val)
		if strings.HasPrefix(trimmed, "{{") && strings.HasSuffix(trimmed, "}}") && strings.Count(trimmed, "{{") == 1 {
			rTrim := strings.TrimSpace(rendered)
			if rTrim == "true" {
				return true, nil
			}
			if rTrim == "false" {
				return false, nil
			}
			if n, err := strconv.ParseInt(rTrim, 10, 64); err == nil {
				return n, nil
			}
		}
		return rendered, nil
	case map[string]any:
		return renderHelmValues(val, data)
	case []any:
		out := make([]any, len(val))
		for i, item := range val {
			rv, err := renderHelmValue(item, data)
			if err != nil {
				return nil, fmt.Errorf("[%d]: %w", i, err)
			}
			out[i] = rv
		}
		return out, nil
	default:
		return val, nil
	}
}
