package crd

import (
	"bytes"
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strconv"
	"strings"
	"time"

	apiextensionsv1 "k8s.io/apiextensions-apiserver/pkg/apis/apiextensions/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
	v1alpha1 "github.com/moonrakeproject/moonrake/state/crd/api/v1alpha1"
)

const (
	// AnnotationUIPosition stores optional canvas coordinates ("x,y") on a Component.
	AnnotationUIPosition = "moonrake.io/ui-position"
	// LabelSecretType marks Moonrake-managed secret categories such as "registry".
	LabelSecretType = "moonrake.io/secret-type"
	// SecretTypeRegistry labels container registry pull secrets.
	SecretTypeRegistry = "registry"
	// SecretTypeChangeset labels companion Secrets holding staged changeset secret values.
	SecretTypeChangeset = v1alpha1.SecretTypeChangeset
)

// ParsePosition decodes the moonrake.io/ui-position annotation into a spec.Position.
func ParsePosition(annotations map[string]string) *spec.Position {
	raw, ok := annotations[AnnotationUIPosition]
	if !ok || raw == "" {
		return nil
	}
	parts := strings.Split(raw, ",")
	if len(parts) != 2 {
		return nil
	}
	x, err1 := strconv.ParseFloat(strings.TrimSpace(parts[0]), 64)
	y, err2 := strconv.ParseFloat(strings.TrimSpace(parts[1]), 64)
	if err1 != nil || err2 != nil {
		return nil
	}
	return &spec.Position{X: x, Y: y}
}

// FormatPosition encodes a spec.Position into the moonrake.io/ui-position format.
func FormatPosition(p spec.Position) string {
	return fmt.Sprintf("%.2f,%.2f", p.X, p.Y)
}

// VarRefToComponentRef converts a spec.VarRef into a v1alpha1.ComponentRef.
func VarRefToComponentRef(v spec.VarRef) v1alpha1.ComponentRef {
	return v1alpha1.ComponentRef{
		Name:   v.Component,
		Output: v1alpha1.ComponentOutput(v.Output),
	}
}

// ComponentRefToVarRef converts a v1alpha1.ComponentRef into a spec.VarRef.
func ComponentRefToVarRef(c v1alpha1.ComponentRef) spec.VarRef {
	return spec.VarRef{
		Component: c.Name,
		Output:    string(c.Output),
	}
}

// ConditionsFromCRD converts Kubernetes metav1.Conditions to spec.Conditions.
func ConditionsFromCRD(in []metav1.Condition) []spec.Condition {
	if len(in) == 0 {
		return nil
	}
	out := make([]spec.Condition, len(in))
	for i, c := range in {
		out[i] = spec.Condition{
			Type:               c.Type,
			Status:             string(c.Status),
			Reason:             c.Reason,
			Message:            c.Message,
			ObservedGeneration: c.ObservedGeneration,
			LastTransitionTime: c.LastTransitionTime.Time,
		}
	}
	return out
}

// ConditionsToCRD converts spec.Conditions to Kubernetes metav1.Conditions.
func ConditionsToCRD(in []spec.Condition) []metav1.Condition {
	if len(in) == 0 {
		return nil
	}
	out := make([]metav1.Condition, len(in))
	for i, c := range in {
		out[i] = metav1.Condition{
			Type:               c.Type,
			Status:             metav1.ConditionStatus(c.Status),
			Reason:             c.Reason,
			Message:            c.Message,
			ObservedGeneration: c.ObservedGeneration,
			LastTransitionTime: metav1.NewTime(c.LastTransitionTime),
		}
	}
	return out
}

// EnvVarsFromCRD converts v1alpha1.EnvVars to spec.EnvVars.
func EnvVarsFromCRD(in []v1alpha1.EnvVar) []spec.EnvVar {
	if len(in) == 0 {
		return nil
	}
	out := make([]spec.EnvVar, len(in))
	for i, e := range in {
		ev := spec.EnvVar{Name: e.Name}
		if e.Value != nil {
			v := *e.Value
			ev.Value = &v
		}
		if e.ValueFrom != nil {
			src := &spec.EnvVarSource{}
			if e.ValueFrom.ComponentRef != nil {
				src.ComponentRef = &spec.ComponentRef{
					Name:   e.ValueFrom.ComponentRef.Name,
					Output: spec.ComponentOutput(e.ValueFrom.ComponentRef.Output),
				}
			}
			if e.ValueFrom.SecretRef != nil {
				src.SecretRef = &spec.SecretKeyRef{
					Name:  e.ValueFrom.SecretRef.Name,
					Key:   e.ValueFrom.SecretRef.Key,
					Scope: e.ValueFrom.SecretRef.Scope,
					Store: e.ValueFrom.SecretRef.Store,
				}
			}
			ev.ValueFrom = src
		}
		out[i] = ev
	}
	return out
}

// EnvVarsToCRD converts spec.EnvVars to v1alpha1.EnvVars.
func EnvVarsToCRD(in []spec.EnvVar) []v1alpha1.EnvVar {
	if len(in) == 0 {
		return nil
	}
	out := make([]v1alpha1.EnvVar, len(in))
	for i, e := range in {
		ev := v1alpha1.EnvVar{Name: e.Name}
		if e.Value != nil {
			v := *e.Value
			ev.Value = &v
		}
		if e.ValueFrom != nil {
			src := &v1alpha1.EnvVarSource{}
			if e.ValueFrom.ComponentRef != nil {
				src.ComponentRef = &v1alpha1.ComponentRef{
					Name:   e.ValueFrom.ComponentRef.Name,
					Output: v1alpha1.ComponentOutput(e.ValueFrom.ComponentRef.Output),
				}
			}
			if e.ValueFrom.SecretRef != nil {
				src.SecretRef = &v1alpha1.SecretKeyRef{
					Name:  e.ValueFrom.SecretRef.Name,
					Key:   e.ValueFrom.SecretRef.Key,
					Scope: e.ValueFrom.SecretRef.Scope,
					Store: e.ValueFrom.SecretRef.Store,
				}
			}
			ev.ValueFrom = src
		}
		out[i] = ev
	}
	return out
}

func resourcesFromCRD(r *v1alpha1.Resources) *spec.Resources {
	if r == nil {
		return nil
	}
	out := &spec.Resources{}
	if r.CPU != nil {
		out.CPU = r.CPU.String()
	}
	if r.Memory != nil {
		out.Memory = r.Memory.String()
	}
	return out
}

func resourcesToCRD(r *spec.Resources) (*v1alpha1.Resources, error) {
	if r == nil {
		return nil, nil
	}
	out := &v1alpha1.Resources{}
	if strings.TrimSpace(r.CPU) != "" {
		q, err := resource.ParseQuantity(r.CPU)
		if err != nil {
			return nil, fmt.Errorf("%w: invalid cpu quantity %q: %v", driver.ErrInvalid, r.CPU, err)
		}
		out.CPU = &q
	}
	if strings.TrimSpace(r.Memory) != "" {
		q, err := resource.ParseQuantity(r.Memory)
		if err != nil {
			return nil, fmt.Errorf("%w: invalid memory quantity %q: %v", driver.ErrInvalid, r.Memory, err)
		}
		out.Memory = &q
	}
	return out, nil
}

func rawJSONFromCRD(j *apiextensionsv1.JSON) json.RawMessage {
	if j == nil {
		return nil
	}
	trimmed := bytes.TrimSpace(j.Raw)
	if len(trimmed) == 0 {
		return nil
	}
	return append(json.RawMessage(nil), trimmed...)
}

func rawJSONToCRD(raw json.RawMessage) *apiextensionsv1.JSON {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return nil
	}
	return &apiextensionsv1.JSON{Raw: append([]byte(nil), trimmed...)}
}

func cloneInt32Ptr(p *int32) *int32 {
	if p == nil {
		return nil
	}
	v := *p
	return &v
}

func cloneBoolPtr(p *bool) *bool {
	if p == nil {
		return nil
	}
	v := *p
	return &v
}

func timePtrFromMeta(t *metav1.Time) *time.Time {
	if t == nil {
		return nil
	}
	v := t.Time
	return &v
}

func metaTimePtr(t *time.Time) *metav1.Time {
	if t == nil {
		return nil
	}
	v := metav1.NewTime(*t)
	return &v
}

// ProjectFromCRD converts a v1alpha1.Project to a spec.Project.
func ProjectFromCRD(p *v1alpha1.Project) spec.Project {
	return spec.Project{
		Name:            p.Name,
		Labels:          maps.Clone(p.Labels),
		Annotations:     maps.Clone(p.Annotations),
		Generation:      p.Generation,
		ResourceVersion: p.ResourceVersion,
		CreatedAt:       p.CreationTimestamp.Time,
		Spec: spec.ProjectSpec{
			DisplayName: p.Spec.DisplayName,
			Variables:   EnvVarsFromCRD(p.Spec.Variables),
		},
		Status: spec.ProjectStatus{
			Namespace:          p.Status.Namespace,
			Phase:              spec.ProjectPhase(p.Status.Phase),
			Environments:       slices.Clone(p.Status.Environments),
			Conditions:         ConditionsFromCRD(p.Status.Conditions),
			ObservedGeneration: p.Status.ObservedGeneration,
		},
	}
}

// ProjectToCRD converts a spec.Project to a v1alpha1.Project.
func ProjectToCRD(p spec.Project) *v1alpha1.Project {
	return &v1alpha1.Project{
		ObjectMeta: metav1.ObjectMeta{
			Name:              p.Name,
			Labels:            maps.Clone(p.Labels),
			Annotations:       maps.Clone(p.Annotations),
			Generation:        p.Generation,
			ResourceVersion:   p.ResourceVersion,
			CreationTimestamp: metav1.NewTime(p.CreatedAt),
		},
		Spec: v1alpha1.ProjectSpec{
			DisplayName: p.Spec.DisplayName,
			Variables:   EnvVarsToCRD(p.Spec.Variables),
		},
		Status: v1alpha1.ProjectStatus{
			Namespace:          p.Status.Namespace,
			Phase:              v1alpha1.ProjectPhase(p.Status.Phase),
			Environments:       slices.Clone(p.Status.Environments),
			Conditions:         ConditionsToCRD(p.Status.Conditions),
			ObservedGeneration: p.Status.ObservedGeneration,
		},
	}
}

// EnvironmentFromCRD converts a v1alpha1.Environment to a spec.Environment.
func EnvironmentFromCRD(e *v1alpha1.Environment) spec.Environment {
	return spec.Environment{
		Name:            e.Name,
		Project:         e.Namespace,
		Labels:          maps.Clone(e.Labels),
		Annotations:     maps.Clone(e.Annotations),
		Generation:      e.Generation,
		ResourceVersion: e.ResourceVersion,
		CreatedAt:       e.CreationTimestamp.Time,
		Spec: spec.EnvironmentSpec{
			DisplayName: e.Spec.DisplayName,
			Variables:   EnvVarsFromCRD(e.Spec.Variables),
		},
		Status: spec.EnvironmentStatus{
			Namespace:          e.Status.Namespace,
			Phase:              spec.EnvironmentPhase(e.Status.Phase),
			Conditions:         ConditionsFromCRD(e.Status.Conditions),
			ObservedGeneration: e.Status.ObservedGeneration,
		},
	}
}

// EnvironmentToCRD converts a spec.Environment to a v1alpha1.Environment.
func EnvironmentToCRD(e spec.Environment) *v1alpha1.Environment {
	return &v1alpha1.Environment{
		ObjectMeta: metav1.ObjectMeta{
			Name:              e.Name,
			Namespace:         e.Project,
			Labels:            maps.Clone(e.Labels),
			Annotations:       maps.Clone(e.Annotations),
			Generation:        e.Generation,
			ResourceVersion:   e.ResourceVersion,
			CreationTimestamp: metav1.NewTime(e.CreatedAt),
		},
		Spec: v1alpha1.EnvironmentSpec{
			DisplayName: e.Spec.DisplayName,
			Variables:   EnvVarsToCRD(e.Spec.Variables),
		},
		Status: v1alpha1.EnvironmentStatus{
			Namespace:          e.Status.Namespace,
			Phase:              v1alpha1.EnvironmentPhase(e.Status.Phase),
			Conditions:         ConditionsToCRD(e.Status.Conditions),
			ObservedGeneration: e.Status.ObservedGeneration,
		},
	}
}

func sourceFromCRD(s v1alpha1.Source) *spec.Source {
	if s.Type == "" && s.Config.Repo == "" && s.Config.Image == "" && s.Config.Tag == "" && s.Config.PullSecret == nil && s.Trigger == nil {
		return nil
	}
	out := &spec.Source{
		Type: spec.SourceType(s.Type),
		Config: spec.SourceConfig{
			Repo:  s.Config.Repo,
			Image: s.Config.Image,
			Tag:   s.Config.Tag,
		},
	}
	if s.Config.PullSecret != nil {
		out.Config.PullSecret = &spec.PullSecretRef{
			Name:  s.Config.PullSecret.Name,
			Scope: spec.RegistryScope(s.Config.PullSecret.Scope),
		}
	}
	if s.Trigger != nil {
		events := make([]spec.WebhookEvent, len(s.Trigger.Config.Events))
		for i, ev := range s.Trigger.Config.Events {
			events[i] = spec.WebhookEvent(ev)
		}
		out.Trigger = &spec.Trigger{
			Type: spec.TriggerType(s.Trigger.Type),
			Config: spec.TriggerConfig{
				Events: events,
				SecretRef: spec.SecretKeyRef{
					Name:  s.Trigger.Config.SecretRef.Name,
					Key:   s.Trigger.Config.SecretRef.Key,
					Scope: s.Trigger.Config.SecretRef.Scope,
					Store: s.Trigger.Config.SecretRef.Store,
				},
			},
		}
	}
	return out
}

func sourceToCRD(s *spec.Source) v1alpha1.Source {
	if s == nil {
		return v1alpha1.Source{}
	}
	out := v1alpha1.Source{
		Type: v1alpha1.SourceType(s.Type),
		Config: v1alpha1.SourceConfig{
			Repo:  s.Config.Repo,
			Image: s.Config.Image,
			Tag:   s.Config.Tag,
		},
	}
	if s.Config.PullSecret != nil {
		out.Config.PullSecret = &v1alpha1.PullSecretRef{
			Name:  s.Config.PullSecret.Name,
			Scope: v1alpha1.RegistryScope(s.Config.PullSecret.Scope),
		}
	}
	if s.Trigger != nil {
		events := make([]v1alpha1.WebhookEvent, len(s.Trigger.Config.Events))
		for i, ev := range s.Trigger.Config.Events {
			events[i] = v1alpha1.WebhookEvent(ev)
		}
		out.Trigger = &v1alpha1.Trigger{
			Type: v1alpha1.TriggerType(s.Trigger.Type),
			Config: v1alpha1.TriggerConfig{
				Events: events,
				SecretRef: v1alpha1.SecretKeyRef{
					Name:  s.Trigger.Config.SecretRef.Name,
					Key:   s.Trigger.Config.SecretRef.Key,
					Scope: s.Trigger.Config.SecretRef.Scope,
					Store: s.Trigger.Config.SecretRef.Store,
				},
			},
		}
	}
	return out
}

// ComponentFromCRD converts a v1alpha1.Component to a spec.Component.
func ComponentFromCRD(c *v1alpha1.Component) spec.Component {
	var hc *spec.HealthCheck
	if c.Spec.HealthCheck != nil {
		hc = &spec.HealthCheck{
			Path: c.Spec.HealthCheck.Path,
			Port: cloneInt32Ptr(c.Spec.HealthCheck.Port),
		}
	}
	return spec.Component{
		Name:            c.Name,
		Project:         c.Namespace,
		Labels:          maps.Clone(c.Labels),
		Annotations:     maps.Clone(c.Annotations),
		Generation:      c.Generation,
		ResourceVersion: c.ResourceVersion,
		CreatedAt:       c.CreationTimestamp.Time,
		Spec: spec.ComponentSpec{
			DisplayName:   c.Spec.DisplayName,
			Plugin:        c.Spec.Plugin,
			ComponentType: c.Spec.ComponentType,
			Provider:      c.Spec.Provider,
			SchemaVersion: c.Spec.SchemaVersion,
			Settings:      rawJSONFromCRD(c.Spec.Settings),
			Source:        sourceFromCRD(c.Spec.Source),
			Port:          c.Spec.Port,
			HealthCheck:   hc,
			Replicas:      cloneInt32Ptr(c.Spec.Replicas),
			Resources:     resourcesFromCRD(c.Spec.Resources),
			Env:           EnvVarsFromCRD(c.Spec.Env),
			Position:      ParsePosition(c.Annotations),
		},
		Status: spec.ComponentStatus{
			Instances:          slices.Clone(c.Status.Instances),
			Conditions:         ConditionsFromCRD(c.Status.Conditions),
			ObservedGeneration: c.Status.ObservedGeneration,
		},
	}
}

// ComponentToCRD converts a spec.Component to a v1alpha1.Component.
func ComponentToCRD(c spec.Component) (*v1alpha1.Component, error) {
	res, err := resourcesToCRD(c.Spec.Resources)
	if err != nil {
		return nil, err
	}
	var hc *v1alpha1.HealthCheck
	if c.Spec.HealthCheck != nil {
		hc = &v1alpha1.HealthCheck{
			Path: c.Spec.HealthCheck.Path,
			Port: cloneInt32Ptr(c.Spec.HealthCheck.Port),
		}
	}
	annotations := maps.Clone(c.Annotations)
	if c.Spec.Position != nil {
		if annotations == nil {
			annotations = map[string]string{}
		}
		annotations[AnnotationUIPosition] = FormatPosition(*c.Spec.Position)
	}
	return &v1alpha1.Component{
		ObjectMeta: metav1.ObjectMeta{
			Name:              c.Name,
			Namespace:         c.Project,
			Labels:            maps.Clone(c.Labels),
			Annotations:       annotations,
			Generation:        c.Generation,
			ResourceVersion:   c.ResourceVersion,
			CreationTimestamp: metav1.NewTime(c.CreatedAt),
		},
		Spec: v1alpha1.ComponentSpec{
			DisplayName:   c.Spec.DisplayName,
			Plugin:        c.Spec.Plugin,
			ComponentType: c.Spec.ComponentType,
			Provider:      c.Spec.Provider,
			SchemaVersion: c.Spec.SchemaVersion,
			Settings:      rawJSONToCRD(c.Spec.Settings),
			Source:        sourceToCRD(c.Spec.Source),
			Port:          c.Spec.Port,
			HealthCheck:   hc,
			Replicas:      cloneInt32Ptr(c.Spec.Replicas),
			Resources:     res,
			Env:           EnvVarsToCRD(c.Spec.Env),
		},
		Status: v1alpha1.ComponentStatus{
			Instances:          slices.Clone(c.Status.Instances),
			Conditions:         ConditionsToCRD(c.Status.Conditions),
			ObservedGeneration: c.Status.ObservedGeneration,
		},
	}, nil
}

func releaseFromCRD(r v1alpha1.Release) *spec.Release {
	if r.Type == "" && r.Config == nil {
		return nil
	}
	out := &spec.Release{Type: spec.ReleaseType(r.Type)}
	if r.Config != nil {
		out.Config = &spec.ReleaseConfig{
			Tag:    r.Config.Tag,
			Digest: r.Config.Digest,
		}
	}
	return out
}

func releaseToCRD(r *spec.Release) v1alpha1.Release {
	if r == nil {
		return v1alpha1.Release{}
	}
	out := v1alpha1.Release{Type: v1alpha1.ReleaseType(r.Type)}
	if r.Config != nil {
		out.Config = &v1alpha1.ReleaseConfig{
			Tag:    r.Config.Tag,
			Digest: r.Config.Digest,
		}
	}
	return out
}

// InstanceFromCRD converts a v1alpha1.Instance to a spec.Instance.
// If project or env are empty, they are read from Moonrake labels on the object.
func InstanceFromCRD(inst *v1alpha1.Instance, project, env string) spec.Instance {
	if project == "" {
		project = inst.Labels[v1alpha1.LabelProject]
	}
	if env == "" {
		env = inst.Labels[v1alpha1.LabelEnvironment]
	}

	var outputs *spec.Outputs
	if inst.Status.Outputs != nil {
		outputs = &spec.Outputs{
			Host:        inst.Status.Outputs.Host,
			Port:        inst.Status.Outputs.Port,
			InternalURL: inst.Status.Outputs.InternalURL,
			URL:         inst.Status.Outputs.URL,
		}
	}

	var compOutputs map[string]spec.OutputValue
	if len(inst.Status.ComponentOutputs) > 0 {
		compOutputs = make(map[string]spec.OutputValue, len(inst.Status.ComponentOutputs))
		for k, v := range inst.Status.ComponentOutputs {
			if v.Sensitive {
				compOutputs[k] = spec.OutputValue{Sensitive: true}
			} else {
				compOutputs[k] = spec.OutputValue{Value: v.Value, Sensitive: false}
			}
		}
	}

	var runtimeStatus *spec.WorkloadStatus
	if inst.Status.Runtime != nil {
		rt := inst.Status.Runtime
		replicas := make([]spec.ReplicaStatus, len(rt.Pods))
		for i, pod := range rt.Pods {
			replicas[i] = spec.ReplicaStatus{
				Name:      pod.Name,
				Phase:     pod.Phase,
				Ready:     pod.Ready,
				Restarts:  pod.Restarts,
				Image:     pod.Image,
				StartedAt: timePtrFromMeta(pod.StartedAt),
			}
		}
		runtimeStatus = &spec.WorkloadStatus{
			Phase:             spec.InstancePhase(inst.Status.Phase),
			Revision:          rt.Revision,
			Image:             rt.Image,
			DesiredReplicas:   rt.DesiredReplicas,
			ReadyReplicas:     rt.ReadyReplicas,
			AvailableReplicas: rt.AvailableReplicas,
			UpdatedReplicas:   rt.UpdatedReplicas,
			Replicas:          replicas,
			PodSelector:       maps.Clone(rt.PodSelector),
		}
	}

	var revisions []spec.InstanceRevisionSummary
	if len(inst.Status.Revisions) > 0 {
		revisions = make([]spec.InstanceRevisionSummary, len(inst.Status.Revisions))
		for i, rev := range inst.Status.Revisions {
			revisions[i] = spec.InstanceRevisionSummary{
				Revision:  rev.Revision,
				Image:     rev.Image,
				Settings:  rawJSONFromCRD(rev.Settings),
				CreatedAt: rev.CreatedAt.Time,
			}
		}
	}

	return spec.Instance{
		Name:            inst.Name,
		Project:         project,
		Environment:     env,
		Labels:          maps.Clone(inst.Labels),
		Annotations:     maps.Clone(inst.Annotations),
		Generation:      inst.Generation,
		ResourceVersion: inst.ResourceVersion,
		CreatedAt:       inst.CreationTimestamp.Time,
		Spec: spec.InstanceSpec{
			Component:     inst.Spec.Component,
			Provider:      inst.Spec.Provider,
			Release:       releaseFromCRD(inst.Spec.Release),
			SchemaVersion: inst.Spec.SchemaVersion,
			Settings:      rawJSONFromCRD(inst.Spec.Settings),
			Replicas:      cloneInt32Ptr(inst.Spec.Replicas),
			Resources:     resourcesFromCRD(inst.Spec.Resources),
			Env:           EnvVarsFromCRD(inst.Spec.Env),
			Domains:       slices.Clone(inst.Spec.Domains),
		},
		Status: spec.InstanceStatus{
			Digest:              inst.Status.Digest,
			Image:               inst.Status.Image,
			Phase:               spec.InstancePhase(inst.Status.Phase),
			Provider:            inst.Status.Provider,
			URL:                 inst.Status.URL,
			ReadyReplicas:       inst.Status.ReadyReplicas,
			LastDeployedAt:      timePtrFromMeta(inst.Status.LastDeployedAt),
			LastResolvedRequest: inst.Status.LastResolvedRequest,
			Outputs:             outputs,
			ComponentOutputs:    compOutputs,
			Runtime:             runtimeStatus,
			Revisions:           revisions,
			Conditions:          ConditionsFromCRD(inst.Status.Conditions),
			ObservedGeneration:  inst.Status.ObservedGeneration,
		},
	}
}

// InstanceToCRD converts a spec.Instance to a v1alpha1.Instance.
func InstanceToCRD(inst spec.Instance) (*v1alpha1.Instance, error) {
	res, err := resourcesToCRD(inst.Spec.Resources)
	if err != nil {
		return nil, err
	}

	labels := maps.Clone(inst.Labels)
	if inst.Project != "" || inst.Environment != "" || inst.Spec.Component != "" {
		if labels == nil {
			labels = map[string]string{}
		}
		if inst.Project != "" {
			labels[v1alpha1.LabelProject] = inst.Project
		}
		if inst.Environment != "" {
			labels[v1alpha1.LabelEnvironment] = inst.Environment
		}
		if inst.Spec.Component != "" {
			labels[v1alpha1.LabelComponent] = inst.Spec.Component
		}
	}

	var outputs *v1alpha1.Outputs
	if inst.Status.Outputs != nil {
		outputs = &v1alpha1.Outputs{
			Host:        inst.Status.Outputs.Host,
			Port:        inst.Status.Outputs.Port,
			InternalURL: inst.Status.Outputs.InternalURL,
			URL:         inst.Status.Outputs.URL,
		}
	}

	var compOutputs map[string]v1alpha1.OutputValue
	if len(inst.Status.ComponentOutputs) > 0 {
		compOutputs = make(map[string]v1alpha1.OutputValue, len(inst.Status.ComponentOutputs))
		for k, v := range inst.Status.ComponentOutputs {
			if v.Sensitive {
				compOutputs[k] = v1alpha1.OutputValue{Sensitive: true}
			} else {
				compOutputs[k] = v1alpha1.OutputValue{Value: v.Value, Sensitive: false}
			}
		}
	}

	var runtimeStatus *v1alpha1.InstanceRuntimeStatus
	if inst.Status.Runtime != nil {
		rt := inst.Status.Runtime
		pods := make([]v1alpha1.InstancePodSummary, len(rt.Replicas))
		for i, rep := range rt.Replicas {
			pods[i] = v1alpha1.InstancePodSummary{
				Name:      rep.Name,
				Phase:     rep.Phase,
				Ready:     rep.Ready,
				Restarts:  rep.Restarts,
				Image:     rep.Image,
				StartedAt: metaTimePtr(rep.StartedAt),
			}
		}
		runtimeStatus = &v1alpha1.InstanceRuntimeStatus{
			Revision:          rt.Revision,
			Image:             rt.Image,
			DesiredReplicas:   rt.DesiredReplicas,
			ReadyReplicas:     rt.ReadyReplicas,
			AvailableReplicas: rt.AvailableReplicas,
			UpdatedReplicas:   rt.UpdatedReplicas,
			Pods:              pods,
			PodSelector:       maps.Clone(rt.PodSelector),
		}
	}

	var revisions []v1alpha1.InstanceRevisionSummary
	if len(inst.Status.Revisions) > 0 {
		revisions = make([]v1alpha1.InstanceRevisionSummary, len(inst.Status.Revisions))
		for i, rev := range inst.Status.Revisions {
			revisions[i] = v1alpha1.InstanceRevisionSummary{
				Revision:  rev.Revision,
				Image:     rev.Image,
				Settings:  rawJSONToCRD(rev.Settings),
				CreatedAt: metav1.NewTime(rev.CreatedAt),
			}
		}
	}

	ns := ""
	if inst.Project != "" && inst.Environment != "" {
		ns = v1alpha1.EnvironmentNamespace(inst.Project, inst.Environment)
	}

	return &v1alpha1.Instance{
		ObjectMeta: metav1.ObjectMeta{
			Name:              inst.Name,
			Namespace:         ns,
			Labels:            labels,
			Annotations:       maps.Clone(inst.Annotations),
			Generation:        inst.Generation,
			ResourceVersion:   inst.ResourceVersion,
			CreationTimestamp: metav1.NewTime(inst.CreatedAt),
		},
		Spec: v1alpha1.InstanceSpec{
			Component:     inst.Spec.Component,
			Provider:      inst.Spec.Provider,
			Release:       releaseToCRD(inst.Spec.Release),
			SchemaVersion: inst.Spec.SchemaVersion,
			Settings:      rawJSONToCRD(inst.Spec.Settings),
			Replicas:      cloneInt32Ptr(inst.Spec.Replicas),
			Resources:     res,
			Env:           EnvVarsToCRD(inst.Spec.Env),
			Domains:       slices.Clone(inst.Spec.Domains),
		},
		Status: v1alpha1.InstanceStatus{
			Digest:              inst.Status.Digest,
			Image:               inst.Status.Image,
			Phase:               v1alpha1.InstancePhase(inst.Status.Phase),
			Provider:            inst.Status.Provider,
			URL:                 inst.Status.URL,
			ReadyReplicas:       inst.Status.ReadyReplicas,
			LastDeployedAt:      metaTimePtr(inst.Status.LastDeployedAt),
			LastResolvedRequest: inst.Status.LastResolvedRequest,
			Outputs:             outputs,
			ComponentOutputs:    compOutputs,
			Runtime:             runtimeStatus,
			Revisions:           revisions,
			Conditions:          ConditionsToCRD(inst.Status.Conditions),
			ObservedGeneration:  inst.Status.ObservedGeneration,
		},
	}, nil
}

// PluginFromCRD converts a v1alpha1.Plugin to a spec.Plugin.
func PluginFromCRD(p *v1alpha1.Plugin) spec.Plugin {
	var pullRef *spec.LocalObjectRef
	if p.Spec.PullSecretRef != nil {
		pullRef = &spec.LocalObjectRef{Name: p.Spec.PullSecretRef.Name}
	}

	approved := make([]spec.PluginCapability, len(p.Spec.ApprovedCapabilities))
	for i, c := range p.Spec.ApprovedCapabilities {
		approved[i] = spec.PluginCapability(c)
	}
	if len(approved) == 0 {
		approved = nil
	}

	declared := make([]spec.PluginCapability, len(p.Status.DeclaredCapabilities))
	for i, c := range p.Status.DeclaredCapabilities {
		declared[i] = spec.PluginCapability(c)
	}
	if len(declared) == 0 {
		declared = nil
	}

	var compTypes []spec.PluginComponentTypeSummary
	if len(p.Status.ComponentTypes) > 0 {
		compTypes = make([]spec.PluginComponentTypeSummary, len(p.Status.ComponentTypes))
		for i, ct := range p.Status.ComponentTypes {
			var outs []spec.PluginOutputSummary
			if len(ct.Outputs) > 0 {
				outs = make([]spec.PluginOutputSummary, len(ct.Outputs))
				for j, o := range ct.Outputs {
					outs[j] = spec.PluginOutputSummary{
						Name:        o.Name,
						Description: o.Description,
						Sensitive:   o.Sensitive,
					}
				}
			}
			var providers []spec.PluginProviderSummary
			if len(ct.Providers) > 0 {
				providers = make([]spec.PluginProviderSummary, len(ct.Providers))
				for j, pr := range ct.Providers {
					providers[j] = spec.PluginProviderSummary{
						ID:                pr.ID,
						DisplayName:       pr.DisplayName,
						Description:       pr.Description,
						Runtime:           pr.Runtime,
						Available:         pr.Available,
						UnavailableReason: pr.UnavailableReason,
					}
				}
			}
			compTypes[i] = spec.PluginComponentTypeSummary{
				ID:                ct.ID,
				DisplayName:       ct.DisplayName,
				Icon:              ct.Icon,
				Description:       ct.Description,
				SchemaVersion:     ct.SchemaVersion,
				CoreResource:      ct.CoreResource,
				SupportedRuntimes: slices.Clone(ct.SupportedRuntimes),
				Providers:         providers,
				Outputs:           outs,
			}
		}
	}

	var panels []spec.PluginPanelSummary
	if len(p.Status.Panels) > 0 {
		panels = make([]spec.PluginPanelSummary, len(p.Status.Panels))
		for i, pnl := range p.Status.Panels {
			panels[i] = spec.PluginPanelSummary{
				ID:             pnl.ID,
				Title:          pnl.Title,
				Icon:           pnl.Icon,
				ComponentTypes: slices.Clone(pnl.ComponentTypes),
			}
		}
	}

	var actions []spec.PluginActionSummary
	if len(p.Status.Actions) > 0 {
		actions = make([]spec.PluginActionSummary, len(p.Status.Actions))
		for i, act := range p.Status.Actions {
			actions[i] = spec.PluginActionSummary{
				ID:             act.ID,
				DisplayName:    act.DisplayName,
				Description:    act.Description,
				ComponentTypes: slices.Clone(act.ComponentTypes),
				Role:           spec.PluginActionRole(act.Role),
				Mutating:       act.Mutating,
				Streaming:      act.Streaming,
			}
		}
	}

	return spec.Plugin{
		Name:            p.Name,
		Labels:          maps.Clone(p.Labels),
		Annotations:     maps.Clone(p.Annotations),
		Generation:      p.Generation,
		ResourceVersion: p.ResourceVersion,
		CreatedAt:       p.CreationTimestamp.Time,
		Spec: spec.PluginSpec{
			Ref:           p.Spec.Ref,
			PullSecretRef: pullRef,
			Scope: spec.PluginScope{
				Type:     spec.PluginScopeType(p.Spec.Scope.Type),
				Projects: slices.Clone(p.Spec.Scope.Projects),
			},
			Enabled:                    cloneBoolPtr(p.Spec.Enabled),
			ApprovedCapabilities:       approved,
			ApprovedRuntimePermissions: cloneStringSliceMap(p.Spec.ApprovedRuntimePermissions),
		},
		Status: spec.PluginStatus{
			Phase:                      spec.PluginPhase(p.Status.Phase),
			Version:                    p.Status.Version,
			DisplayName:                p.Status.DisplayName,
			Description:                p.Status.Description,
			ResolvedDigest:             p.Status.ResolvedDigest,
			PluginAPIVersion:           p.Status.PluginAPIVersion,
			BackendEndpoint:            p.Status.BackendEndpoint,
			UIEntry:                    p.Status.UIEntry,
			ComponentTypes:             compTypes,
			Panels:                     panels,
			Actions:                    actions,
			DeclaredCapabilities:       declared,
			DeclaredRuntimePermissions: cloneStringSliceMap(p.Status.DeclaredRuntimePermissions),
			Conditions:                 ConditionsFromCRD(p.Status.Conditions),
			ObservedGeneration:         p.Status.ObservedGeneration,
		},
	}
}

// PluginToCRD converts a spec.Plugin to a v1alpha1.Plugin.
func PluginToCRD(p spec.Plugin) *v1alpha1.Plugin {
	var pullRef *v1alpha1.LocalObjectReference
	if p.Spec.PullSecretRef != nil {
		pullRef = &v1alpha1.LocalObjectReference{Name: p.Spec.PullSecretRef.Name}
	}

	var approved []v1alpha1.PluginCapability
	if len(p.Spec.ApprovedCapabilities) > 0 {
		approved = make([]v1alpha1.PluginCapability, len(p.Spec.ApprovedCapabilities))
		for i, c := range p.Spec.ApprovedCapabilities {
			approved[i] = v1alpha1.PluginCapability(c)
		}
	}

	var declared []v1alpha1.PluginCapability
	if len(p.Status.DeclaredCapabilities) > 0 {
		declared = make([]v1alpha1.PluginCapability, len(p.Status.DeclaredCapabilities))
		for i, c := range p.Status.DeclaredCapabilities {
			declared[i] = v1alpha1.PluginCapability(c)
		}
	}

	var compTypes []v1alpha1.PluginComponentTypeSummary
	if len(p.Status.ComponentTypes) > 0 {
		compTypes = make([]v1alpha1.PluginComponentTypeSummary, len(p.Status.ComponentTypes))
		for i, ct := range p.Status.ComponentTypes {
			var outs []v1alpha1.PluginOutputSummary
			if len(ct.Outputs) > 0 {
				outs = make([]v1alpha1.PluginOutputSummary, len(ct.Outputs))
				for j, o := range ct.Outputs {
					outs[j] = v1alpha1.PluginOutputSummary{
						Name:        o.Name,
						Description: o.Description,
						Sensitive:   o.Sensitive,
					}
				}
			}
			var providers []v1alpha1.PluginProviderSummary
			if len(ct.Providers) > 0 {
				providers = make([]v1alpha1.PluginProviderSummary, len(ct.Providers))
				for j, pr := range ct.Providers {
					providers[j] = v1alpha1.PluginProviderSummary{
						ID:                pr.ID,
						DisplayName:       pr.DisplayName,
						Description:       pr.Description,
						Runtime:           pr.Runtime,
						Available:         pr.Available,
						UnavailableReason: pr.UnavailableReason,
					}
				}
			}
			compTypes[i] = v1alpha1.PluginComponentTypeSummary{
				ID:                ct.ID,
				DisplayName:       ct.DisplayName,
				Icon:              ct.Icon,
				Description:       ct.Description,
				SchemaVersion:     ct.SchemaVersion,
				CoreResource:      ct.CoreResource,
				SupportedRuntimes: slices.Clone(ct.SupportedRuntimes),
				Providers:         providers,
				Outputs:           outs,
			}
		}
	}

	var panels []v1alpha1.PluginPanelSummary
	if len(p.Status.Panels) > 0 {
		panels = make([]v1alpha1.PluginPanelSummary, len(p.Status.Panels))
		for i, pnl := range p.Status.Panels {
			panels[i] = v1alpha1.PluginPanelSummary{
				ID:             pnl.ID,
				Title:          pnl.Title,
				Icon:           pnl.Icon,
				ComponentTypes: slices.Clone(pnl.ComponentTypes),
			}
		}
	}

	var actions []v1alpha1.PluginActionSummary
	if len(p.Status.Actions) > 0 {
		actions = make([]v1alpha1.PluginActionSummary, len(p.Status.Actions))
		for i, act := range p.Status.Actions {
			actions[i] = v1alpha1.PluginActionSummary{
				ID:             act.ID,
				DisplayName:    act.DisplayName,
				Description:    act.Description,
				ComponentTypes: slices.Clone(act.ComponentTypes),
				Role:           v1alpha1.PluginActionRole(act.Role),
				Mutating:       act.Mutating,
				Streaming:      act.Streaming,
			}
		}
	}

	return &v1alpha1.Plugin{
		ObjectMeta: metav1.ObjectMeta{
			Name:              p.Name,
			Labels:            maps.Clone(p.Labels),
			Annotations:       maps.Clone(p.Annotations),
			Generation:        p.Generation,
			ResourceVersion:   p.ResourceVersion,
			CreationTimestamp: metav1.NewTime(p.CreatedAt),
		},
		Spec: v1alpha1.PluginSpec{
			Ref:           p.Spec.Ref,
			PullSecretRef: pullRef,
			Scope: v1alpha1.PluginScope{
				Type:     v1alpha1.PluginScopeType(p.Spec.Scope.Type),
				Projects: slices.Clone(p.Spec.Scope.Projects),
			},
			Enabled:                    cloneBoolPtr(p.Spec.Enabled),
			ApprovedCapabilities:       approved,
			ApprovedRuntimePermissions: cloneStringSliceMap(p.Spec.ApprovedRuntimePermissions),
		},
		Status: v1alpha1.PluginStatus{
			Phase:                      v1alpha1.PluginPhase(p.Status.Phase),
			Version:                    p.Status.Version,
			DisplayName:                p.Status.DisplayName,
			Description:                p.Status.Description,
			ResolvedDigest:             p.Status.ResolvedDigest,
			PluginAPIVersion:           p.Status.PluginAPIVersion,
			BackendEndpoint:            p.Status.BackendEndpoint,
			UIEntry:                    p.Status.UIEntry,
			ComponentTypes:             compTypes,
			Panels:                     panels,
			Actions:                    actions,
			DeclaredCapabilities:       declared,
			DeclaredRuntimePermissions: cloneStringSliceMap(p.Status.DeclaredRuntimePermissions),
			Conditions:                 ConditionsToCRD(p.Status.Conditions),
			ObservedGeneration:         p.Status.ObservedGeneration,
		},
	}
}

func cloneStringSliceMap(in map[string][]string) map[string][]string {
	if len(in) == 0 {
		return nil
	}
	out := make(map[string][]string, len(in))
	for k, v := range in {
		out[k] = slices.Clone(v)
	}
	return out
}

// TaskFromCRD converts a v1alpha1.Task to a spec.Task.
// If project or env are empty, they are read from Moonrake labels on the object.
func TaskFromCRD(t *v1alpha1.Task, project, env string) spec.Task {
	if project == "" {
		project = t.Labels[v1alpha1.LabelProject]
	}
	if env == "" {
		env = t.Labels[v1alpha1.LabelEnvironment]
	}
	return spec.Task{
		Name:            t.Name,
		Project:         project,
		Environment:     env,
		Labels:          maps.Clone(t.Labels),
		Annotations:     maps.Clone(t.Annotations),
		Generation:      t.Generation,
		ResourceVersion: t.ResourceVersion,
		CreatedAt:       t.CreationTimestamp.Time,
		Spec: spec.TaskSpec{
			Component:               t.Spec.Component,
			Plugin:                  t.Spec.Plugin,
			Image:                   t.Spec.Image,
			Command:                 slices.Clone(t.Spec.Command),
			Args:                    slices.Clone(t.Spec.Args),
			Env:                     maps.Clone(t.Spec.Env),
			SecretEnv:               maps.Clone(t.Spec.SecretEnv),
			Labels:                  maps.Clone(t.Spec.Labels),
			TTLSecondsAfterFinished: cloneInt32Ptr(t.Spec.TTLSecondsAfterFinished),
		},
		Status: spec.TaskStatus{
			Phase:              spec.TaskPhase(t.Status.Phase),
			JobName:            t.Status.JobName,
			StartedAt:          timePtrFromMeta(t.Status.StartedAt),
			CompletedAt:        timePtrFromMeta(t.Status.CompletedAt),
			Active:             t.Status.Active,
			Succeeded:          t.Status.Succeeded,
			Failed:             t.Status.Failed,
			Message:            t.Status.Message,
			ObservedGeneration: t.Status.ObservedGeneration,
		},
	}
}

// TaskToCRD converts a spec.Task to a v1alpha1.Task.
func TaskToCRD(t spec.Task) *v1alpha1.Task {
	labels := maps.Clone(t.Labels)
	if t.Project != "" || t.Environment != "" || t.Spec.Component != "" || t.Spec.Plugin != "" {
		if labels == nil {
			labels = map[string]string{}
		}
		if t.Project != "" {
			labels[v1alpha1.LabelProject] = t.Project
		}
		if t.Environment != "" {
			labels[v1alpha1.LabelEnvironment] = t.Environment
		}
		if t.Spec.Component != "" {
			labels[v1alpha1.LabelComponent] = t.Spec.Component
		}
		if t.Spec.Plugin != "" {
			labels[v1alpha1.LabelPlugin] = t.Spec.Plugin
		}
	}
	ns := ""
	if t.Project != "" && t.Environment != "" {
		ns = v1alpha1.EnvironmentNamespace(t.Project, t.Environment)
	}
	return &v1alpha1.Task{
		ObjectMeta: metav1.ObjectMeta{
			Name:              t.Name,
			Namespace:         ns,
			Labels:            labels,
			Annotations:       maps.Clone(t.Annotations),
			Generation:        t.Generation,
			ResourceVersion:   t.ResourceVersion,
			CreationTimestamp: metav1.NewTime(t.CreatedAt),
		},
		Spec: v1alpha1.TaskSpec{
			Component:               t.Spec.Component,
			Plugin:                  t.Spec.Plugin,
			Image:                   t.Spec.Image,
			Command:                 slices.Clone(t.Spec.Command),
			Args:                    slices.Clone(t.Spec.Args),
			Env:                     maps.Clone(t.Spec.Env),
			SecretEnv:               maps.Clone(t.Spec.SecretEnv),
			Labels:                  maps.Clone(t.Spec.Labels),
			TTLSecondsAfterFinished: cloneInt32Ptr(t.Spec.TTLSecondsAfterFinished),
		},
		Status: v1alpha1.TaskStatus{
			Phase:              v1alpha1.TaskPhase(t.Status.Phase),
			JobName:            t.Status.JobName,
			StartedAt:          metaTimePtr(t.Status.StartedAt),
			CompletedAt:        metaTimePtr(t.Status.CompletedAt),
			Active:             t.Status.Active,
			Succeeded:          t.Status.Succeeded,
			Failed:             t.Status.Failed,
			Message:            t.Status.Message,
			ObservedGeneration: t.Status.ObservedGeneration,
		},
	}
}

// ChangesetFromCRD converts a v1alpha1.Changeset to a spec.Changeset.
// If project or env are empty, they are read from Moonrake labels on the object.
func ChangesetFromCRD(obj *v1alpha1.Changeset, project, env string) spec.Changeset {
	if project == "" {
		project = obj.Labels[v1alpha1.LabelProject]
	}
	if env == "" {
		env = obj.Labels[v1alpha1.LabelEnvironment]
	}

	var changes []spec.StagedChange
	updatedAt := obj.CreationTimestamp.Time
	if len(obj.Spec.Changes) > 0 {
		changes = make([]spec.StagedChange, len(obj.Spec.Changes))
		for i, ch := range obj.Spec.Changes {
			t := ch.UpdatedAt.Time
			if t.After(updatedAt) {
				updatedAt = t
			}
			changes[i] = spec.StagedChange{
				Kind:      string(ch.Kind),
				Name:      ch.Name,
				Operation: spec.StagedChangeOp(ch.Operation),
				Patch:     rawJSONFromCRD(ch.Patch),
				SecretRef: ch.SecretRef,
				Actor:     ch.Actor,
				UpdatedAt: t,
			}
		}
	}

	return spec.Changeset{
		Name:            obj.Name,
		Project:         project,
		Environment:     env,
		ResourceVersion: obj.ResourceVersion,
		Changes:         changes,
		CreatedAt:       obj.CreationTimestamp.Time,
		UpdatedAt:       updatedAt,
	}
}

// ChangesetToCRD converts a spec.Changeset to a v1alpha1.Changeset.
func ChangesetToCRD(cs spec.Changeset) *v1alpha1.Changeset {
	name := cs.Name
	if name == "" {
		name = v1alpha1.ChangesetPendingName
	}
	var labels map[string]string
	if cs.Project != "" || cs.Environment != "" {
		labels = map[string]string{}
		if cs.Project != "" {
			labels[v1alpha1.LabelProject] = cs.Project
		}
		if cs.Environment != "" {
			labels[v1alpha1.LabelEnvironment] = cs.Environment
		}
	}
	ns := ""
	if cs.Project != "" && cs.Environment != "" {
		ns = v1alpha1.EnvironmentNamespace(cs.Project, cs.Environment)
	}

	var changes []v1alpha1.StagedChange
	if len(cs.Changes) > 0 {
		changes = make([]v1alpha1.StagedChange, len(cs.Changes))
		for i, ch := range cs.Changes {
			sc := v1alpha1.StagedChange{
				Kind:      v1alpha1.StagedChangeKind(ch.Kind),
				Name:      ch.Name,
				Operation: v1alpha1.StagedChangeOp(ch.Operation),
				Patch:     rawJSONToCRD(ch.Patch),
				SecretRef: ch.SecretRef,
				Actor:     ch.Actor,
			}
			if !ch.UpdatedAt.IsZero() {
				sc.UpdatedAt = metav1.NewTime(ch.UpdatedAt)
			}
			changes[i] = sc
		}
	}

	return &v1alpha1.Changeset{
		ObjectMeta: metav1.ObjectMeta{
			Name:              name,
			Namespace:         ns,
			Labels:            labels,
			ResourceVersion:   cs.ResourceVersion,
			CreationTimestamp: metav1.NewTime(cs.CreatedAt),
		},
		Spec: v1alpha1.ChangesetSpec{
			Changes: changes,
		},
	}
}

// SecretStoreFromCRD converts a v1alpha1.SecretStore to a spec.SecretStore.
func SecretStoreFromCRD(s *v1alpha1.SecretStore) spec.SecretStore {
	var keys []spec.SecretKeyMeta
	if len(s.Status.Keys) > 0 {
		keys = make([]spec.SecretKeyMeta, len(s.Status.Keys))
		for i, k := range s.Status.Keys {
			keys[i] = spec.SecretKeyMeta{
				Key:       k.Key,
				UpdatedAt: k.UpdatedAt.Time,
			}
		}
	}
	return spec.SecretStore{
		Name:            s.Name,
		Labels:          maps.Clone(s.Labels),
		Annotations:     maps.Clone(s.Annotations),
		Generation:      s.Generation,
		ResourceVersion: s.ResourceVersion,
		CreatedAt:       s.CreationTimestamp.Time,
		Spec: spec.SecretStoreSpec{
			DisplayName: s.Spec.DisplayName,
			Provider:    s.Spec.Provider,
			Delivery:    s.Spec.Delivery,
			Writable:    cloneBoolPtr(s.Spec.Writable),
			Access: spec.SecretStoreAccess{
				AllProjects:         s.Spec.Access.AllProjects,
				Projects:            slices.Clone(s.Spec.Access.Projects),
				ProjectSelector:     maps.Clone(s.Spec.Access.ProjectSelector),
				EnvironmentSelector: maps.Clone(s.Spec.Access.EnvironmentSelector),
			},
			Config: rawJSONFromCRD(s.Spec.Config),
		},
		Status: spec.SecretStoreStatus{
			Phase:              spec.SecretStorePhase(s.Status.Phase),
			MatchedProjects:    slices.Clone(s.Status.MatchedProjects),
			KeyCount:           s.Status.KeyCount,
			Keys:               keys,
			Conditions:         ConditionsFromCRD(s.Status.Conditions),
			ObservedGeneration: s.Status.ObservedGeneration,
		},
	}
}

// SecretStoreToCRD converts a spec.SecretStore to a v1alpha1.SecretStore.
func SecretStoreToCRD(s spec.SecretStore) *v1alpha1.SecretStore {
	var keys []v1alpha1.SecretKeyMeta
	if len(s.Status.Keys) > 0 {
		keys = make([]v1alpha1.SecretKeyMeta, len(s.Status.Keys))
		for i, k := range s.Status.Keys {
			keys[i] = v1alpha1.SecretKeyMeta{
				Key:       k.Key,
				UpdatedAt: metav1.NewTime(k.UpdatedAt),
			}
		}
	}
	return &v1alpha1.SecretStore{
		ObjectMeta: metav1.ObjectMeta{
			Name:              s.Name,
			Labels:            maps.Clone(s.Labels),
			Annotations:       maps.Clone(s.Annotations),
			Generation:        s.Generation,
			ResourceVersion:   s.ResourceVersion,
			CreationTimestamp: metav1.NewTime(s.CreatedAt),
		},
		Spec: v1alpha1.SecretStoreSpec{
			DisplayName: s.Spec.DisplayName,
			Provider:    s.Spec.Provider,
			Delivery:    s.Spec.Delivery,
			Writable:    cloneBoolPtr(s.Spec.Writable),
			Access: v1alpha1.SecretStoreAccess{
				AllProjects:         s.Spec.Access.AllProjects,
				Projects:            slices.Clone(s.Spec.Access.Projects),
				ProjectSelector:     maps.Clone(s.Spec.Access.ProjectSelector),
				EnvironmentSelector: maps.Clone(s.Spec.Access.EnvironmentSelector),
			},
			Config: rawJSONToCRD(s.Spec.Config),
		},
		Status: v1alpha1.SecretStoreStatus{
			Phase:              v1alpha1.SecretStorePhase(s.Status.Phase),
			MatchedProjects:    slices.Clone(s.Status.MatchedProjects),
			KeyCount:           s.Status.KeyCount,
			Keys:               keys,
			Conditions:         ConditionsToCRD(s.Status.Conditions),
			ObservedGeneration: s.Status.ObservedGeneration,
		},
	}
}
