package oci

import (
	"bytes"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
)

// Workload kinds supported by declarative plugin component types.
const (
	WorkloadKindStateless = "stateless"
	WorkloadKindStateful  = "stateful"
)

// Secret generator formats supported by WorkloadSecretSpec.Generate.
const (
	SecretGenerateAlphanumeric = "alphanumeric"
	SecretGenerateHex          = "hex"
	SecretGenerateBase64       = "base64"
)

// StringOrInt accepts either a JSON string or a JSON number and stores its
// string representation.
type StringOrInt string

// UnmarshalJSON parses either a JSON string or JSON number into a StringOrInt.
func (s *StringOrInt) UnmarshalJSON(data []byte) error {
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		*s = ""
		return nil
	}
	if trimmed[0] == '"' {
		var str string
		if err := json.Unmarshal(trimmed, &str); err != nil {
			return err
		}
		*s = StringOrInt(str)
		return nil
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.UseNumber()
	var num json.Number
	if err := dec.Decode(&num); err != nil {
		return fmt.Errorf("expected string or number, got %s", string(trimmed))
	}
	*s = StringOrInt(num.String())
	return nil
}

// MarshalJSON encodes StringOrInt as a JSON string.
func (s StringOrInt) MarshalJSON() ([]byte, error) {
	return json.Marshal(string(s))
}

// WorkloadSpec declaratively describes the container workload that a Moonrake
// runtime reconciles for a plugin component type.
type WorkloadSpec struct {
	Kind           string                        `json:"kind"`
	Image          string                        `json:"image"`
	Replicas       StringOrInt                   `json:"replicas,omitempty"`
	Command        []WorkloadArg                 `json:"command,omitempty"`
	Args           []WorkloadArg                 `json:"args,omitempty"`
	Env            map[string]WorkloadEnvValue   `json:"env,omitempty"`
	InheritEnvVars bool                          `json:"inheritEnvVars,omitempty"`
	Ports          []WorkloadPort                `json:"ports,omitempty"`
	Secrets        map[string]WorkloadSecretSpec `json:"secrets,omitempty"`
	Files          []WorkloadFile                `json:"files,omitempty"`
	Volumes        []WorkloadVolume              `json:"volumes,omitempty"`
	Resources      *WorkloadResources            `json:"resources,omitempty"`
	Probes         *WorkloadProbes               `json:"probes,omitempty"`
	Route          *WorkloadRoute                `json:"route,omitempty"`
}

// IsZero reports whether w has no fields populated.
func (w WorkloadSpec) IsZero() bool {
	return w.Kind == "" &&
		w.Image == "" &&
		w.Replicas == "" &&
		len(w.Command) == 0 &&
		len(w.Args) == 0 &&
		len(w.Env) == 0 &&
		!w.InheritEnvVars &&
		len(w.Ports) == 0 &&
		len(w.Secrets) == 0 &&
		len(w.Files) == 0 &&
		len(w.Volumes) == 0 &&
		w.Resources == nil &&
		w.Probes == nil &&
		w.Route == nil
}

// WorkloadArg represents either a literal/templated argument string or a
// conditional argument block ({ when, value }) whose value may be a single
// string or an array of strings.
type WorkloadArg struct {
	When   string   `json:"when,omitempty"`
	Values []string `json:"-"`
}

// UnmarshalJSON accepts either a JSON string or { "when": "...", "value": "foo" | ["a", "b"] }.
func (a *WorkloadArg) UnmarshalJSON(data []byte) error {
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		*a = WorkloadArg{}
		return nil
	}
	if trimmed[0] == '"' {
		var str string
		if err := json.Unmarshal(trimmed, &str); err != nil {
			return err
		}
		a.When = ""
		a.Values = []string{str}
		return nil
	}
	var obj struct {
		When  string          `json:"when,omitempty"`
		Value json.RawMessage `json:"value"`
	}
	if err := json.Unmarshal(trimmed, &obj); err != nil {
		return fmt.Errorf("parse workload arg: %w", err)
	}
	valTrimmed := bytes.TrimSpace(obj.Value)
	if len(valTrimmed) == 0 || bytes.Equal(valTrimmed, []byte("null")) {
		return fmt.Errorf("workload arg object missing required field \"value\"")
	}
	if valTrimmed[0] == '"' {
		var single string
		if err := json.Unmarshal(valTrimmed, &single); err != nil {
			return fmt.Errorf("parse workload arg value: %w", err)
		}
		a.When = obj.When
		a.Values = []string{single}
		return nil
	}
	var multi []string
	if err := json.Unmarshal(valTrimmed, &multi); err != nil {
		return fmt.Errorf("workload arg \"value\" must be a string or string array: %w", err)
	}
	a.When = obj.When
	a.Values = multi
	return nil
}

// MarshalJSON encodes a plain single argument as a JSON string and conditional
// or multi-value arguments as an object.
func (a WorkloadArg) MarshalJSON() ([]byte, error) {
	if a.When == "" && len(a.Values) == 1 {
		return json.Marshal(a.Values[0])
	}
	if len(a.Values) == 1 {
		return json.Marshal(struct {
			When  string `json:"when,omitempty"`
			Value string `json:"value"`
		}{
			When:  a.When,
			Value: a.Values[0],
		})
	}
	return json.Marshal(struct {
		When  string   `json:"when,omitempty"`
		Value []string `json:"value"`
	}{
		When:  a.When,
		Value: a.Values,
	})
}

// WorkloadEnvValue represents either a plain/templated env var value string or
// a conditional env value ({ when, value }).
type WorkloadEnvValue struct {
	When  string `json:"when,omitempty"`
	Value string `json:"value"`
}

// UnmarshalJSON accepts either a JSON string or { "when": "...", "value": "bar" }.
func (e *WorkloadEnvValue) UnmarshalJSON(data []byte) error {
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		*e = WorkloadEnvValue{}
		return nil
	}
	if trimmed[0] == '"' {
		var str string
		if err := json.Unmarshal(trimmed, &str); err != nil {
			return err
		}
		e.When = ""
		e.Value = str
		return nil
	}
	var obj struct {
		When  string `json:"when,omitempty"`
		Value string `json:"value"`
	}
	if err := json.Unmarshal(trimmed, &obj); err != nil {
		return fmt.Errorf("parse workload env value: %w", err)
	}
	e.When = obj.When
	e.Value = obj.Value
	return nil
}

// MarshalJSON encodes an unconditional env value as a plain JSON string and a
// conditional env value as an object.
func (e WorkloadEnvValue) MarshalJSON() ([]byte, error) {
	if e.When == "" {
		return json.Marshal(e.Value)
	}
	return json.Marshal(struct {
		When  string `json:"when,omitempty"`
		Value string `json:"value"`
	}{
		When:  e.When,
		Value: e.Value,
	})
}

// WorkloadPort defines one container and Service port.
type WorkloadPort struct {
	Name     string      `json:"name"`
	Port     StringOrInt `json:"port"`
	Protocol string      `json:"protocol,omitempty"`
}

// WorkloadSecretSpec describes one operator-generated immutable secret key.
type WorkloadSecretSpec struct {
	Generate string `json:"generate"`
	Length   int    `json:"length,omitempty"`
}

// WorkloadFile defines one rendered config or secret file mounted into the container.
type WorkloadFile struct {
	Path    string `json:"path"`
	Content string `json:"content"`
	Secret  bool   `json:"secret,omitempty"`
	When    string `json:"when,omitempty"`
}

// WorkloadVolume defines one persistent volume mounted into the container.
type WorkloadVolume struct {
	Name      string `json:"name"`
	MountPath string `json:"mountPath"`
	Size      string `json:"size"`
	When      string `json:"when,omitempty"`
}

// WorkloadResources holds templatable CPU and memory request/limit strings.
type WorkloadResources struct {
	CPU         string `json:"cpu,omitempty"`
	Memory      string `json:"memory,omitempty"`
	CPULimit    string `json:"cpuLimit,omitempty"`
	MemoryLimit string `json:"memoryLimit,omitempty"`
}

// WorkloadProbes configures container readiness and liveness probes.
type WorkloadProbes struct {
	Readiness *WorkloadProbe `json:"readiness,omitempty"`
	Liveness  *WorkloadProbe `json:"liveness,omitempty"`
}

// WorkloadProbe defines a single HTTP, TCP, or Exec container probe.
type WorkloadProbe struct {
	HTTPGet             *WorkloadHTTPGetAction   `json:"httpGet,omitempty"`
	TCPSocket           *WorkloadTCPSocketAction `json:"tcpSocket,omitempty"`
	Exec                []string                 `json:"exec,omitempty"`
	InitialDelaySeconds int32                    `json:"initialDelaySeconds,omitempty"`
	PeriodSeconds       int32                    `json:"periodSeconds,omitempty"`
}

// WorkloadHTTPGetAction defines an HTTP GET probe handler.
type WorkloadHTTPGetAction struct {
	Path string      `json:"path"`
	Port StringOrInt `json:"port"`
}

// WorkloadTCPSocketAction defines a TCP socket probe handler.
type WorkloadTCPSocketAction struct {
	Port StringOrInt `json:"port"`
}

// WorkloadRoute defines an optional external HTTP route for a workload.
type WorkloadRoute struct {
	When       string      `json:"when,omitempty"`
	Host       string      `json:"host,omitempty"`
	Port       StringOrInt `json:"port,omitempty"`
	PathPrefix string      `json:"pathPrefix,omitempty"`
}

// Validate checks that WorkloadSpec is well-formed.
func (w *WorkloadSpec) Validate() error {
	if w == nil {
		return fmt.Errorf("workload is required")
	}
	if w.Kind != WorkloadKindStateless && w.Kind != WorkloadKindStateful {
		return fmt.Errorf("workload.kind %q must be %q or %q", w.Kind, WorkloadKindStateless, WorkloadKindStateful)
	}
	if strings.TrimSpace(w.Image) == "" {
		return fmt.Errorf("workload.image is required")
	}

	seenPorts := make(map[string]struct{}, len(w.Ports))
	for i, p := range w.Ports {
		if strings.TrimSpace(p.Name) == "" {
			return fmt.Errorf("workload.ports[%d] missing required field \"name\"", i)
		}
		if _, dup := seenPorts[p.Name]; dup {
			return fmt.Errorf("workload has duplicate port name %q", p.Name)
		}
		seenPorts[p.Name] = struct{}{}
		if strings.TrimSpace(string(p.Port)) == "" {
			return fmt.Errorf("workload.ports[%d] (%q) missing required field \"port\"", i, p.Name)
		}
		if p.Protocol != "" && !slices.Contains([]string{"TCP", "UDP", "SCTP"}, strings.ToUpper(p.Protocol)) {
			return fmt.Errorf("workload.ports[%d] (%q) has unsupported protocol %q", i, p.Name, p.Protocol)
		}
	}

	for key, secretSpec := range w.Secrets {
		if strings.TrimSpace(key) == "" {
			return fmt.Errorf("workload.secrets contains empty key")
		}
		switch secretSpec.Generate {
		case SecretGenerateAlphanumeric, SecretGenerateHex, SecretGenerateBase64:
		default:
			return fmt.Errorf("workload.secrets[%q] has unsupported generator %q", key, secretSpec.Generate)
		}
		if secretSpec.Length < 0 || secretSpec.Length > 1024 {
			return fmt.Errorf("workload.secrets[%q] length %d must be between 0 and 1024", key, secretSpec.Length)
		}
	}

	seenFiles := make(map[string]struct{}, len(w.Files))
	for i, f := range w.Files {
		if strings.TrimSpace(f.Path) == "" || !strings.HasPrefix(f.Path, "/") {
			return fmt.Errorf("workload.files[%d] path %q must be an absolute path", i, f.Path)
		}
		if _, dup := seenFiles[f.Path]; dup {
			return fmt.Errorf("workload has duplicate file path %q", f.Path)
		}
		seenFiles[f.Path] = struct{}{}
	}

	seenVolumes := make(map[string]struct{}, len(w.Volumes))
	for i, v := range w.Volumes {
		if strings.TrimSpace(v.Name) == "" {
			return fmt.Errorf("workload.volumes[%d] missing required field \"name\"", i)
		}
		if _, dup := seenVolumes[v.Name]; dup {
			return fmt.Errorf("workload has duplicate volume name %q", v.Name)
		}
		seenVolumes[v.Name] = struct{}{}
		if strings.TrimSpace(v.MountPath) == "" || !strings.HasPrefix(v.MountPath, "/") {
			return fmt.Errorf("workload.volumes[%d] (%q) mountPath %q must be an absolute path", i, v.Name, v.MountPath)
		}
		if strings.TrimSpace(v.Size) == "" {
			return fmt.Errorf("workload.volumes[%d] (%q) missing required field \"size\"", i, v.Name)
		}
	}

	if w.Probes != nil {
		if err := validateProbe("readiness", w.Probes.Readiness); err != nil {
			return err
		}
		if err := validateProbe("liveness", w.Probes.Liveness); err != nil {
			return err
		}
	}

	return nil
}

func validateProbe(name string, p *WorkloadProbe) error {
	if p == nil {
		return nil
	}
	handlers := 0
	if p.HTTPGet != nil {
		handlers++
		if strings.TrimSpace(p.HTTPGet.Path) == "" || !strings.HasPrefix(p.HTTPGet.Path, "/") {
			return fmt.Errorf("workload.probes.%s.httpGet.path %q must start with '/'", name, p.HTTPGet.Path)
		}
		if strings.TrimSpace(string(p.HTTPGet.Port)) == "" {
			return fmt.Errorf("workload.probes.%s.httpGet.port is required", name)
		}
	}
	if p.TCPSocket != nil {
		handlers++
		if strings.TrimSpace(string(p.TCPSocket.Port)) == "" {
			return fmt.Errorf("workload.probes.%s.tcpSocket.port is required", name)
		}
	}
	if len(p.Exec) > 0 {
		handlers++
	}
	if handlers != 1 {
		return fmt.Errorf("workload.probes.%s must specify exactly one of httpGet, tcpSocket, or exec", name)
	}
	if p.InitialDelaySeconds < 0 {
		return fmt.Errorf("workload.probes.%s.initialDelaySeconds must be >= 0", name)
	}
	if p.PeriodSeconds < 0 {
		return fmt.Errorf("workload.probes.%s.periodSeconds must be >= 0", name)
	}
	return nil
}
