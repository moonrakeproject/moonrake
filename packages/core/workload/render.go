// Package workload renders deterministic, runtime-agnostic container workload
// plans and secret-tainted outputs from declarative plugin WorkloadSpec
// manifests using Go text/template and gojq `when` expressions.
package workload

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"maps"
	"math/big"
	"net/url"
	"path"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"text/template"
	"time"

	"github.com/itchyny/gojq"

	"github.com/moonrakeproject/moonrake/packages/core/oci"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
)

const (
	whenEvalTimeout       = 2 * time.Second
	defaultSecretLength   = 32
	alphanumericAlphabet  = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"
	defaultReplicaCount   = 1
	maxSecretKeyByteRange = 256

	// OutputsSecretSuffix is appended to an Instance name to form the managed
	// secret name holding its sensitive outputs.
	OutputsSecretSuffix = "-outputs"
	// SecretsSecretSuffix is appended to an Instance name to form the managed
	// secret name holding its generated immutable secrets.
	SecretsSecretSuffix = "-secrets"

	// ProtocolTCP is the default transport protocol for rendered ports.
	ProtocolTCP = "TCP"
)

var (
	exactSecretRefPattern = regexp.MustCompile(`^\s*\{\{\s*\.secrets\.([A-Za-z0-9_.-]+)\s*\}\}\s*$`)
	outputFieldRefPattern = regexp.MustCompile(`\.outputs\.([A-Za-z_][A-Za-z0-9_]*)`)
	outputIndexRefPattern = regexp.MustCompile(`index\s+\.outputs\s+"([A-Za-z_][A-Za-z0-9_]*)"`)
	secretRefPattern      = regexp.MustCompile(`\.secrets\b`)
	invalidKeyChars       = regexp.MustCompile(`[^A-Za-z0-9._-]+`)
)

// OutputsSecretName returns the managed secret name holding sensitive outputs
// for an instance (<instance>-outputs).
func OutputsSecretName(instanceName string) string {
	return instanceName + OutputsSecretSuffix
}

// SecretsSecretName returns the managed secret name holding generated
// immutable secrets for an instance (<instance>-secrets).
func SecretsSecretName(instanceName string) string {
	return instanceName + SecretsSecretSuffix
}

// ConfigMapName returns the managed config bundle name holding non-secret
// files for an instance (<instance>-config).
func ConfigMapName(instanceName string) string {
	return instanceName + "-config"
}

// FilesSecretName returns the managed secret name holding secret files for an
// instance (<instance>-files).
func FilesSecretName(instanceName string) string {
	return instanceName + "-files"
}

// RenderArgs holds all inputs needed to render a declarative WorkloadSpec and
// its outputs.
type RenderArgs struct {
	Spec        oci.WorkloadSpec
	Outputs     []oci.OutputManifest
	Settings    map[string]any
	Secrets     map[string]string
	Instance    string
	Component   string
	Environment string
	Project     string
	Namespace   string
	// ServiceHost optionally overrides the rendered .service.host template value.
	// When empty, it defaults to "<instance>.<namespace>.svc".
	ServiceHost     string
	Domains         []string
	DefaultReplicas *int32
	// RouteScheme is "https" or "http" (from the configured ingress/gateway).
	RouteScheme string
}

// RenderedEnvVar is a resolved container environment variable backed either by
// a literal Value or a reference to a generated secret key.
type RenderedEnvVar struct {
	Name         string
	Value        string
	SecretKeyRef *spec.SecretKeyRef
}

// RenderedPort is a resolved container and service port.
type RenderedPort struct {
	Name     string
	Port     int32
	Protocol string
}

// RenderedFileMount describes one mounted config or secret file inside a container.
type RenderedFileMount struct {
	Name      string
	MountPath string
	SubPath   string
	ReadOnly  bool
}

// RenderedVolume is a resolved persistent volume specification.
type RenderedVolume struct {
	Name      string
	MountPath string
	Size      string
}

// RenderedResources holds rendered CPU and memory request/limit strings.
type RenderedResources struct {
	CPURequest    string
	MemoryRequest string
	CPULimit      string
	MemoryLimit   string
}

// RenderedHTTPGet describes a resolved HTTP GET health probe handler.
type RenderedHTTPGet struct {
	Path string
	Port int32
}

// RenderedTCPSocket describes a resolved TCP socket health probe handler.
type RenderedTCPSocket struct {
	Port int32
}

// RenderedProbe describes a resolved container readiness or liveness probe.
type RenderedProbe struct {
	HTTPGet             *RenderedHTTPGet
	TCPSocket           *RenderedTCPSocket
	Exec                []string
	InitialDelaySeconds int32
	PeriodSeconds       int32
}

// RenderedRoute is a resolved external HTTP route target.
type RenderedRoute struct {
	Host       string
	Hosts      []string
	Port       int32
	PathPrefix string
	URL        string
}

// OutputsResult splits rendered outputs into non-sensitive status entries and
// sensitive secret data.
type OutputsResult struct {
	StatusOutputs map[string]spec.OutputValue
	SecretData    map[string][]byte
}

// RenderedWorkload is the concrete, deterministic result of rendering a
// declarative WorkloadSpec.
type RenderedWorkload struct {
	Kind           string
	Image          string
	Replicas       int32
	Command        []string
	Args           []string
	Env            []RenderedEnvVar
	InheritEnvVars bool
	Ports          []RenderedPort
	ConfigFiles    map[string]string
	ConfigMounts   []RenderedFileMount
	SecretFiles    map[string][]byte
	SecretMounts   []RenderedFileMount
	Volumes        []RenderedVolume
	Resources      RenderedResources
	ReadinessProbe *RenderedProbe
	LivenessProbe  *RenderedProbe
	Route          *RenderedRoute
	Outputs        *OutputsResult
}

// EvalWhen evaluates a gojq boolean expression against settings. Empty
// expressions evaluate to true.
func EvalWhen(ctx context.Context, expr string, settings map[string]any) (bool, error) {
	trimmed := strings.TrimSpace(expr)
	if trimmed == "" {
		return true, nil
	}
	query, err := gojq.Parse(trimmed)
	if err != nil {
		return false, fmt.Errorf("parse when expression %q: %w", expr, err)
	}
	if settings == nil {
		settings = map[string]any{}
	}
	runCtx, cancel := context.WithTimeout(ctx, whenEvalTimeout)
	defer cancel()

	iter := query.RunWithContext(runCtx, settings)
	v, ok := iter.Next()
	if !ok {
		return false, nil
	}
	if err, isErr := v.(error); isErr {
		return false, fmt.Errorf("evaluate when expression %q: %w", expr, err)
	}
	return isTruthy(v), nil
}

func isTruthy(v any) bool {
	switch val := v.(type) {
	case nil:
		return false
	case bool:
		return val
	case string:
		return val != ""
	case int:
		return val != 0
	case int64:
		return val != 0
	case float64:
		return val != 0
	case *big.Int:
		return val != nil && val.Sign() != 0
	default:
		return true
	}
}

// TemplateFuncs returns the built-in template helpers available to all
// workload and output templates.
func TemplateFuncs() template.FuncMap {
	return template.FuncMap{
		"pgToJdbc":   pgToJdbc,
		"pgUser":     pgUser,
		"pgPassword": pgPassword,
		"imageRef":   imageRef,
		"trim":       func(v any) string { return strings.TrimSpace(asString(v)) },
		"lower":      func(v any) string { return strings.ToLower(asString(v)) },
		"upper":      func(v any) string { return strings.ToUpper(asString(v)) },
		"default":    defaultValue,
		"json":       toJSON,
	}
}

func asString(v any) string {
	switch val := v.(type) {
	case nil:
		return ""
	case string:
		return val
	case oci.StringOrInt:
		return string(val)
	case fmt.Stringer:
		return val.String()
	default:
		return fmt.Sprint(val)
	}
}

func defaultValue(def, val any) any {
	if val == nil {
		return def
	}
	if s, ok := val.(string); ok && s == "" {
		return def
	}
	return val
}

func toJSON(v any) (string, error) {
	b, err := json.Marshal(v)
	if err != nil {
		return "", err
	}
	return string(b), nil
}

// pgToJdbc converts postgresql://user:pass@host:port/db?... (or postgres://...)
// to jdbc:postgresql://host:port/db?... with credentials stripped.
func pgToJdbc(raw any) string {
	s := strings.TrimSpace(asString(raw))
	if s == "" {
		return ""
	}
	if strings.HasPrefix(s, "jdbc:") {
		return s
	}
	u, err := url.Parse(s)
	if err != nil || u.Host == "" {
		return ""
	}
	var b strings.Builder
	b.WriteString("jdbc:postgresql://")
	b.WriteString(u.Host)
	b.WriteString(u.EscapedPath())
	if u.RawQuery != "" {
		b.WriteByte('?')
		b.WriteString(u.RawQuery)
	}
	if u.Fragment != "" {
		b.WriteByte('#')
		b.WriteString(u.Fragment)
	}
	return b.String()
}

// pgUser extracts the URL-decoded username from a postgresql:// URI.
func pgUser(raw any) string {
	s := strings.TrimSpace(asString(raw))
	if s == "" {
		return ""
	}
	u, err := url.Parse(s)
	if err != nil || u.User == nil {
		return ""
	}
	return u.User.Username()
}

// pgPassword extracts the URL-decoded password from a postgresql:// URI.
func pgPassword(raw any) string {
	s := strings.TrimSpace(asString(raw))
	if s == "" {
		return ""
	}
	u, err := url.Parse(s)
	if err != nil || u.User == nil {
		return ""
	}
	pw, _ := u.User.Password()
	return pw
}

// imageRef joins image and tag safely, handling registry ports (e.g.
// localhost:5000/app + 1.0 -> localhost:5000/app:1.0) while leaving images
// that already carry a tag (nginx:1.27) or digest (@sha256:...) untouched.
func imageRef(image, tag any) string {
	img := strings.TrimSpace(asString(image))
	t := strings.TrimSpace(asString(tag))
	if img == "" {
		return ""
	}
	if t == "" {
		return img
	}
	if strings.Contains(img, "@") {
		return img
	}
	lastSlash := strings.LastIndex(img, "/")
	tail := img[lastSlash+1:]
	if strings.Contains(tail, ":") {
		return img
	}
	if strings.HasPrefix(t, "@") {
		return img + t
	}
	return img + ":" + t
}

// RenderTemplate renders a Go text/template string using Option("missingkey=zero")
// and Moonrake's built-in template helpers.
func RenderTemplate(tmplStr string, data map[string]any) (string, error) {
	if !strings.Contains(tmplStr, "{{") {
		return tmplStr, nil
	}
	tmpl, err := template.New("workload").Option("missingkey=zero").Funcs(TemplateFuncs()).Parse(tmplStr)
	if err != nil {
		return "", fmt.Errorf("parse template %q: %w", tmplStr, err)
	}
	var buf bytes.Buffer
	if err := tmpl.Execute(&buf, data); err != nil {
		return "", fmt.Errorf("execute template %q: %w", tmplStr, err)
	}
	return buf.String(), nil
}

// GenerateSecretValue creates a cryptographically random secret value matching secretSpec.
func GenerateSecretValue(secretSpec oci.WorkloadSecretSpec) (string, error) {
	length := secretSpec.Length
	if length <= 0 {
		length = defaultSecretLength
	}
	switch secretSpec.Generate {
	case oci.SecretGenerateAlphanumeric:
		return randomFromAlphabet(alphanumericAlphabet, length)
	case oci.SecretGenerateHex:
		byteLen := (length + 1) / 2
		buf := make([]byte, byteLen)
		if _, err := rand.Read(buf); err != nil {
			return "", fmt.Errorf("generate hex secret: %w", err)
		}
		return hex.EncodeToString(buf)[:length], nil
	case oci.SecretGenerateBase64:
		byteLen := (length*3)/4 + 2
		buf := make([]byte, byteLen)
		if _, err := rand.Read(buf); err != nil {
			return "", fmt.Errorf("generate base64 secret: %w", err)
		}
		return base64.RawURLEncoding.EncodeToString(buf)[:length], nil
	default:
		return "", fmt.Errorf("unsupported secret generator %q", secretSpec.Generate)
	}
}

func randomFromAlphabet(alphabet string, length int) (string, error) {
	alphaLen := len(alphabet)
	limit := maxSecretKeyByteRange - (maxSecretKeyByteRange % alphaLen)
	out := make([]byte, 0, length)
	buf := make([]byte, length*2)
	for len(out) < length {
		if _, err := rand.Read(buf); err != nil {
			return "", fmt.Errorf("generate random secret: %w", err)
		}
		for _, b := range buf {
			if int(b) >= limit {
				continue
			}
			out = append(out, alphabet[int(b)%alphaLen])
			if len(out) == length {
				break
			}
		}
	}
	return string(out), nil
}

// Render evaluates args.Spec and args.Outputs into a deterministic RenderedWorkload.
func Render(ctx context.Context, args RenderArgs) (*RenderedWorkload, error) {
	settings := args.Settings
	if settings == nil {
		settings = map[string]any{}
	}
	secrets := args.Secrets
	if secrets == nil {
		secrets = map[string]string{}
	}
	component := args.Component
	if component == "" {
		component = args.Instance
	}

	serviceHost := args.ServiceHost
	if serviceHost == "" {
		serviceHost = fmt.Sprintf("%s.%s.svc", args.Instance, args.Namespace)
	}
	servicePorts := make(map[string]string, len(args.Spec.Ports))

	data := map[string]any{
		"settings":    settings,
		"secrets":     secrets,
		"instance":    args.Instance,
		"component":   component,
		"environment": args.Environment,
		"project":     args.Project,
		"namespace":   args.Namespace,
		"service": map[string]any{
			"host": serviceHost,
			"port": servicePorts,
		},
		"route": map[string]any{
			"url": "",
		},
	}

	// 1. Render ports first so .service.port.<name> is available everywhere.
	renderedPorts := make([]RenderedPort, 0, len(args.Spec.Ports))
	for _, p := range args.Spec.Ports {
		portNum, err := renderPortNumber(string(p.Port), data)
		if err != nil {
			return nil, fmt.Errorf("render port %q: %w", p.Name, err)
		}
		proto := ProtocolTCP
		if p.Protocol != "" {
			proto = strings.ToUpper(p.Protocol)
		}
		renderedPorts = append(renderedPorts, RenderedPort{
			Name:     p.Name,
			Port:     portNum,
			Protocol: proto,
		})
		servicePorts[p.Name] = strconv.Itoa(int(portNum))
	}

	// 2. Render route so .route.url is available to env, files, and outputs.
	renderedRoute, err := renderRoute(ctx, args, renderedPorts, data)
	if err != nil {
		return nil, err
	}
	if renderedRoute != nil {
		data["route"] = map[string]any{"url": renderedRoute.URL}
	}

	// 3. Render image & replicas.
	renderedImage, err := RenderTemplate(args.Spec.Image, data)
	if err != nil {
		return nil, fmt.Errorf("render image: %w", err)
	}
	renderedImage = strings.TrimSpace(renderedImage)
	if renderedImage == "" {
		return nil, fmt.Errorf("rendered workload image is empty")
	}

	replicas, err := renderReplicas(string(args.Spec.Replicas), args.DefaultReplicas, data)
	if err != nil {
		return nil, err
	}

	// 4. Render command & args.
	command, err := renderArgsList(ctx, args.Spec.Command, settings, data)
	if err != nil {
		return nil, fmt.Errorf("render command: %w", err)
	}
	containerArgs, err := renderArgsList(ctx, args.Spec.Args, settings, data)
	if err != nil {
		return nil, fmt.Errorf("render args: %w", err)
	}

	// 5. Render env vars (sorted by name for deterministic manifests).
	envVars, err := renderEnvVars(ctx, args.Spec.Env, args.Instance, settings, secrets, data)
	if err != nil {
		return nil, err
	}

	// 6. Render files (config vs secret files).
	configFiles, configMounts, secretFiles, secretMounts, err := renderFiles(ctx, args.Spec.Files, settings, data)
	if err != nil {
		return nil, err
	}

	// 7. Render volumes.
	volumes, err := renderVolumes(ctx, args.Spec.Volumes, settings, data)
	if err != nil {
		return nil, err
	}

	// 8. Render resources.
	resources, err := renderResources(args.Spec.Resources, data)
	if err != nil {
		return nil, err
	}

	// 9. Render probes.
	var readinessProbe, livenessProbe *RenderedProbe
	if args.Spec.Probes != nil {
		if args.Spec.Probes.Readiness != nil {
			readinessProbe, err = renderProbe(args.Spec.Probes.Readiness, renderedPorts, data)
			if err != nil {
				return nil, fmt.Errorf("render readiness probe: %w", err)
			}
		}
		if args.Spec.Probes.Liveness != nil {
			livenessProbe, err = renderProbe(args.Spec.Probes.Liveness, renderedPorts, data)
			if err != nil {
				return nil, fmt.Errorf("render liveness probe: %w", err)
			}
		}
	}

	// 10. Render platform-owned outputs with automatic secret taint propagation.
	outputsRes, err := RenderOutputs(args.Outputs, data, secrets)
	if err != nil {
		return nil, err
	}

	return &RenderedWorkload{
		Kind:           args.Spec.Kind,
		Image:          renderedImage,
		Replicas:       replicas,
		Command:        command,
		Args:           containerArgs,
		Env:            envVars,
		InheritEnvVars: args.Spec.InheritEnvVars,
		Ports:          renderedPorts,
		ConfigFiles:    configFiles,
		ConfigMounts:   configMounts,
		SecretFiles:    secretFiles,
		SecretMounts:   secretMounts,
		Volumes:        volumes,
		Resources:      resources,
		ReadinessProbe: readinessProbe,
		LivenessProbe:  livenessProbe,
		Route:          renderedRoute,
		Outputs:        outputsRes,
	}, nil
}

func renderPortNumber(raw string, data map[string]any) (int32, error) {
	rendered, err := RenderTemplate(raw, data)
	if err != nil {
		return 0, err
	}
	rendered = strings.TrimSpace(rendered)
	n, err := strconv.Atoi(rendered)
	if err != nil || n < 1 || n > 65535 {
		return 0, fmt.Errorf("invalid port %q (rendered %q)", raw, rendered)
	}
	return int32(n), nil
}

func resolvePortRef(raw string, ports []RenderedPort, data map[string]any) (int32, error) {
	rendered, err := RenderTemplate(raw, data)
	if err != nil {
		return 0, err
	}
	rendered = strings.TrimSpace(rendered)
	if rendered == "" && len(ports) > 0 {
		return ports[0].Port, nil
	}
	for _, p := range ports {
		if p.Name == rendered {
			return p.Port, nil
		}
	}
	n, err := strconv.Atoi(rendered)
	if err != nil || n < 1 || n > 65535 {
		return 0, fmt.Errorf("invalid port reference %q (rendered %q)", raw, rendered)
	}
	return int32(n), nil
}

func renderReplicas(raw string, override *int32, data map[string]any) (int32, error) {
	if strings.TrimSpace(raw) == "" {
		if override != nil {
			return *override, nil
		}
		return defaultReplicaCount, nil
	}
	rendered, err := RenderTemplate(raw, data)
	if err != nil {
		return 0, fmt.Errorf("render replicas: %w", err)
	}
	rendered = strings.TrimSpace(rendered)
	if rendered == "" || rendered == "<no value>" {
		if override != nil {
			return *override, nil
		}
		return defaultReplicaCount, nil
	}
	n, err := strconv.ParseInt(rendered, 10, 32)
	if err != nil || n < 0 {
		return 0, fmt.Errorf("invalid replicas %q (rendered %q)", raw, rendered)
	}
	return int32(n), nil
}

func renderArgsList(ctx context.Context, items []oci.WorkloadArg, settings, data map[string]any) ([]string, error) {
	if len(items) == 0 {
		return nil, nil
	}
	out := make([]string, 0, len(items))
	for _, item := range items {
		ok, err := EvalWhen(ctx, item.When, settings)
		if err != nil {
			return nil, err
		}
		if !ok {
			continue
		}
		for _, v := range item.Values {
			rendered, err := RenderTemplate(v, data)
			if err != nil {
				return nil, err
			}
			out = append(out, rendered)
		}
	}
	return out, nil
}

func renderEnvVars(
	ctx context.Context,
	envMap map[string]oci.WorkloadEnvValue,
	instance string,
	settings map[string]any,
	secrets map[string]string,
	data map[string]any,
) ([]RenderedEnvVar, error) {
	if len(envMap) == 0 {
		return nil, nil
	}
	keys := make([]string, 0, len(envMap))
	for k := range envMap {
		keys = append(keys, k)
	}
	slices.Sort(keys)

	out := make([]RenderedEnvVar, 0, len(keys))
	for _, name := range keys {
		ev := envMap[name]
		ok, err := EvalWhen(ctx, ev.When, settings)
		if err != nil {
			return nil, fmt.Errorf("env %q: %w", name, err)
		}
		if !ok {
			continue
		}
		if m := exactSecretRefPattern.FindStringSubmatch(ev.Value); m != nil {
			if _, exists := secrets[m[1]]; exists {
				out = append(out, RenderedEnvVar{
					Name: name,
					SecretKeyRef: &spec.SecretKeyRef{
						Name: SecretsSecretName(instance),
						Key:  m[1],
					},
				})
				continue
			}
		}
		rendered, err := RenderTemplate(ev.Value, data)
		if err != nil {
			return nil, fmt.Errorf("render env %q: %w", name, err)
		}
		out = append(out, RenderedEnvVar{
			Name:  name,
			Value: rendered,
		})
	}
	return out, nil
}

func renderFiles(
	ctx context.Context,
	files []oci.WorkloadFile,
	settings map[string]any,
	data map[string]any,
) (
	configFiles map[string]string,
	configMounts []RenderedFileMount,
	secretFiles map[string][]byte,
	secretMounts []RenderedFileMount,
	err error,
) {
	if len(files) == 0 {
		return nil, nil, nil, nil, nil
	}
	usedConfigKeys := map[string]bool{}
	usedSecretKeys := map[string]bool{}

	for i, f := range files {
		ok, evalErr := EvalWhen(ctx, f.When, settings)
		if evalErr != nil {
			return nil, nil, nil, nil, fmt.Errorf("file %q: %w", f.Path, evalErr)
		}
		if !ok {
			continue
		}
		mountPath, pathErr := RenderTemplate(f.Path, data)
		if pathErr != nil {
			return nil, nil, nil, nil, fmt.Errorf("render file path %q: %w", f.Path, pathErr)
		}
		mountPath = strings.TrimSpace(mountPath)
		if !strings.HasPrefix(mountPath, "/") {
			return nil, nil, nil, nil, fmt.Errorf("rendered file path %q must be absolute", mountPath)
		}
		content, contentErr := RenderTemplate(f.Content, data)
		if contentErr != nil {
			return nil, nil, nil, nil, fmt.Errorf("render file %q content: %w", mountPath, contentErr)
		}

		if f.Secret {
			if secretFiles == nil {
				secretFiles = map[string][]byte{}
			}
			key := uniqueDataKey(mountPath, i, usedSecretKeys)
			secretFiles[key] = []byte(content)
			secretMounts = append(secretMounts, RenderedFileMount{
				Name:      "files",
				MountPath: mountPath,
				SubPath:   key,
				ReadOnly:  true,
			})
		} else {
			if configFiles == nil {
				configFiles = map[string]string{}
			}
			key := uniqueDataKey(mountPath, i, usedConfigKeys)
			configFiles[key] = content
			configMounts = append(configMounts, RenderedFileMount{
				Name:      "config",
				MountPath: mountPath,
				SubPath:   key,
				ReadOnly:  true,
			})
		}
	}
	return configFiles, configMounts, secretFiles, secretMounts, nil
}

func uniqueDataKey(mountPath string, index int, used map[string]bool) string {
	base := path.Base(mountPath)
	sanitized := invalidKeyChars.ReplaceAllString(base, "-")
	sanitized = strings.Trim(sanitized, ".-")
	if sanitized == "" {
		sanitized = fmt.Sprintf("file-%d", index)
	}
	key := sanitized
	if used[key] {
		key = fmt.Sprintf("%d-%s", index, sanitized)
	}
	used[key] = true
	return key
}

func renderVolumes(ctx context.Context, volumes []oci.WorkloadVolume, settings, data map[string]any) ([]RenderedVolume, error) {
	if len(volumes) == 0 {
		return nil, nil
	}
	out := make([]RenderedVolume, 0, len(volumes))
	for _, v := range volumes {
		ok, err := EvalWhen(ctx, v.When, settings)
		if err != nil {
			return nil, fmt.Errorf("volume %q: %w", v.Name, err)
		}
		if !ok {
			continue
		}
		mountPath, err := RenderTemplate(v.MountPath, data)
		if err != nil {
			return nil, fmt.Errorf("render volume %q mountPath: %w", v.Name, err)
		}
		sizeStr, err := RenderTemplate(v.Size, data)
		if err != nil {
			return nil, fmt.Errorf("render volume %q size: %w", v.Name, err)
		}
		sizeStr = strings.TrimSpace(sizeStr)
		if sizeStr == "" || sizeStr == "<no value>" {
			return nil, fmt.Errorf("volume %q rendered empty size", v.Name)
		}
		out = append(out, RenderedVolume{
			Name:      v.Name,
			MountPath: strings.TrimSpace(mountPath),
			Size:      sizeStr,
		})
	}
	return out, nil
}

func renderResources(res *oci.WorkloadResources, data map[string]any) (RenderedResources, error) {
	if res == nil {
		return RenderedResources{}, nil
	}
	renderField := func(name, raw string) (string, error) {
		if strings.TrimSpace(raw) == "" {
			return "", nil
		}
		rendered, err := RenderTemplate(raw, data)
		if err != nil {
			return "", fmt.Errorf("render resource %s: %w", name, err)
		}
		rendered = strings.TrimSpace(rendered)
		if rendered == "" || rendered == "<no value>" {
			return "", nil
		}
		return rendered, nil
	}

	var out RenderedResources
	var err error
	if out.CPURequest, err = renderField("cpu", res.CPU); err != nil {
		return RenderedResources{}, err
	}
	if out.MemoryRequest, err = renderField("memory", res.Memory); err != nil {
		return RenderedResources{}, err
	}
	if out.CPULimit, err = renderField("cpuLimit", res.CPULimit); err != nil {
		return RenderedResources{}, err
	}
	if out.MemoryLimit, err = renderField("memoryLimit", res.MemoryLimit); err != nil {
		return RenderedResources{}, err
	}
	return out, nil
}

func renderProbe(p *oci.WorkloadProbe, ports []RenderedPort, data map[string]any) (*RenderedProbe, error) {
	if p == nil {
		return nil, nil
	}
	out := &RenderedProbe{
		InitialDelaySeconds: p.InitialDelaySeconds,
		PeriodSeconds:       p.PeriodSeconds,
	}
	switch {
	case p.HTTPGet != nil:
		probePath, err := RenderTemplate(p.HTTPGet.Path, data)
		if err != nil {
			return nil, err
		}
		portNum, err := resolvePortRef(string(p.HTTPGet.Port), ports, data)
		if err != nil {
			return nil, err
		}
		out.HTTPGet = &RenderedHTTPGet{
			Path: strings.TrimSpace(probePath),
			Port: portNum,
		}
	case p.TCPSocket != nil:
		portNum, err := resolvePortRef(string(p.TCPSocket.Port), ports, data)
		if err != nil {
			return nil, err
		}
		out.TCPSocket = &RenderedTCPSocket{
			Port: portNum,
		}
	case len(p.Exec) > 0:
		cmd := make([]string, 0, len(p.Exec))
		for _, arg := range p.Exec {
			rendered, err := RenderTemplate(arg, data)
			if err != nil {
				return nil, err
			}
			cmd = append(cmd, rendered)
		}
		out.Exec = cmd
	default:
		return nil, fmt.Errorf("probe has no handler")
	}
	return out, nil
}

func renderRoute(ctx context.Context, args RenderArgs, ports []RenderedPort, data map[string]any) (*RenderedRoute, error) {
	scheme := args.RouteScheme
	if scheme == "" {
		scheme = "http"
	}
	if args.Spec.Route != nil {
		ok, err := EvalWhen(ctx, args.Spec.Route.When, args.Settings)
		if err != nil {
			return nil, fmt.Errorf("route when: %w", err)
		}
		if !ok {
			return nil, nil
		}
		host, err := RenderTemplate(args.Spec.Route.Host, data)
		if err != nil {
			return nil, fmt.Errorf("render route host: %w", err)
		}
		host = strings.TrimSpace(host)
		if host == "<no value>" {
			host = ""
		}
		var hosts []string
		if host != "" {
			hosts = []string{host}
		} else if len(args.Domains) > 0 {
			hosts = slices.Clone(args.Domains)
			host = hosts[0]
		}
		if host == "" {
			return nil, nil
		}
		portNum, err := resolvePortRef(string(args.Spec.Route.Port), ports, data)
		if err != nil {
			return nil, fmt.Errorf("render route port: %w", err)
		}
		pathPrefix, err := RenderTemplate(args.Spec.Route.PathPrefix, data)
		if err != nil {
			return nil, fmt.Errorf("render route pathPrefix: %w", err)
		}
		pathPrefix = strings.TrimSpace(pathPrefix)
		if pathPrefix == "<no value>" {
			pathPrefix = ""
		}
		routeURL := scheme + "://" + host
		if pathPrefix != "" && pathPrefix != "/" {
			if !strings.HasPrefix(pathPrefix, "/") {
				pathPrefix = "/" + pathPrefix
			}
			routeURL += pathPrefix
		}
		return &RenderedRoute{
			Host:       host,
			Hosts:      hosts,
			Port:       portNum,
			PathPrefix: pathPrefix,
			URL:        routeURL,
		}, nil
	}

	// Fallback: if Instance.spec.domains is configured and the workload exposes
	// at least one port, route domains to the primary port.
	if len(args.Domains) > 0 && len(ports) > 0 {
		hosts := slices.Clone(args.Domains)
		return &RenderedRoute{
			Host:  hosts[0],
			Hosts: hosts,
			Port:  ports[0].Port,
			URL:   scheme + "://" + hosts[0],
		}, nil
	}
	return nil, nil
}

// RenderOutputs renders every declared component output against baseData and
// automatically taints outputs as sensitive whenever they are marked sensitive,
// reference .secrets.*, or reference another sensitive output.
func RenderOutputs(
	declared []oci.OutputManifest,
	baseData map[string]any,
	secrets map[string]string,
) (*OutputsResult, error) {
	res := &OutputsResult{
		StatusOutputs: map[string]spec.OutputValue{},
		SecretData:    map[string][]byte{},
	}
	if len(declared) == 0 {
		return res, nil
	}

	declaredSet := make(map[string]bool, len(declared))
	for _, o := range declared {
		declaredSet[o.Name] = true
	}

	resolved := make(map[string]string, len(declared))
	sensitiveSet := make(map[string]bool)
	pending := slices.Clone(declared)

	for pass := 0; len(pending) > 0 && pass < len(declared)+1; pass++ {
		var next []oci.OutputManifest
		progressed := false

		for _, o := range pending {
			deps := extractOutputRefs(o.Value)
			ready := true
			for _, dep := range deps {
				if declaredSet[dep] {
					if _, ok := resolved[dep]; !ok {
						ready = false
						break
					}
				}
			}
			if !ready {
				next = append(next, o)
				continue
			}

			val, tainted, err := renderSingleOutput(o.Value, baseData, secrets, resolved, sensitiveSet)
			if err != nil {
				return nil, fmt.Errorf("output %q: %w", o.Name, err)
			}
			sensitive := o.Sensitive || tainted
			resolved[o.Name] = val
			if sensitive {
				sensitiveSet[o.Name] = true
				res.StatusOutputs[o.Name] = spec.OutputValue{Sensitive: true}
				res.SecretData[o.Name] = []byte(val)
			} else {
				res.StatusOutputs[o.Name] = spec.OutputValue{Value: val, Sensitive: false}
			}
			progressed = true
		}

		pending = next
		if !progressed {
			break
		}
	}

	if len(pending) > 0 {
		if cyc := detectOutputCycle(pending); cyc != "" {
			return nil, fmt.Errorf("output %q: cyclic output template dependency detected", cyc)
		}
		return nil, fmt.Errorf("output %q: unresolved output dependency", pending[0].Name)
	}

	return res, nil
}

func renderSingleOutput(
	expr string,
	baseData map[string]any,
	secrets map[string]string,
	resolved map[string]string,
	sensitiveOutputs map[string]bool,
) (val string, tainted bool, err error) {
	if !strings.Contains(expr, "{{") {
		return expr, false, nil
	}
	tmpl, err := template.New("output").Option("missingkey=zero").Funcs(TemplateFuncs()).Parse(expr)
	if err != nil {
		return "", false, fmt.Errorf("parse template %q: %w", expr, err)
	}
	data := maps.Clone(baseData)
	data["outputs"] = resolved
	var buf bytes.Buffer
	if err := tmpl.Execute(&buf, data); err != nil {
		return "", false, fmt.Errorf("execute template %q: %w", expr, err)
	}
	rendered := buf.String()

	// Check direct sensitivity tainting first.
	if secretRefPattern.MatchString(expr) {
		return rendered, true, nil
	}
	for _, ref := range extractOutputRefs(expr) {
		if sensitiveOutputs[ref] {
			return rendered, true, nil
		}
	}

	// Probe with mutated secrets and sensitive outputs to catch indirect access
	// (e.g. {{with .secrets}} or {{index .outputs "SECRET"}}).
	if len(secrets) > 0 || len(sensitiveOutputs) > 0 {
		mutSecrets := make(map[string]string, len(secrets))
		for k, v := range secrets {
			marker := "__moonrake_secret_probe_" + k + "__"
			if v == marker {
				marker += "_alt"
			}
			mutSecrets[k] = marker
		}
		mutOutputs := maps.Clone(resolved)
		for k, v := range resolved {
			if !sensitiveOutputs[k] {
				continue
			}
			marker := "__moonrake_output_probe_" + k + "__"
			if v == marker {
				marker += "_alt"
			}
			mutOutputs[k] = marker
		}
		probeData := maps.Clone(baseData)
		probeData["secrets"] = mutSecrets
		probeData["outputs"] = mutOutputs
		var probeBuf bytes.Buffer
		if err := tmpl.Execute(&probeBuf, probeData); err != nil || probeBuf.String() != rendered {
			return rendered, true, nil
		}
	}

	return rendered, false, nil
}

func extractOutputRefs(expr string) []string {
	var refs []string
	for _, m := range outputFieldRefPattern.FindAllStringSubmatch(expr, -1) {
		refs = append(refs, m[1])
	}
	for _, m := range outputIndexRefPattern.FindAllStringSubmatch(expr, -1) {
		refs = append(refs, m[1])
	}
	return refs
}

func detectOutputCycle(pending []oci.OutputManifest) string {
	pendingSet := make(map[string]bool, len(pending))
	deps := make(map[string][]string, len(pending))
	for _, o := range pending {
		pendingSet[o.Name] = true
	}
	for _, o := range pending {
		for _, ref := range extractOutputRefs(o.Value) {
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
