package controller

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"slices"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/util/intstr"
	appsv1ac "k8s.io/client-go/applyconfigurations/apps/v1"
	corev1ac "k8s.io/client-go/applyconfigurations/core/v1"
	metav1ac "k8s.io/client-go/applyconfigurations/meta/v1"

	"github.com/moonrakeproject/moonrake/runtimes/kubernetes/operator/internal/secrets"
	v1alpha1 "github.com/moonrakeproject/moonrake/state/crd/api/v1alpha1"
)

// annotationVariablesHash on the pod template rolls pods when the
// Environment's variables Secret changes.
const annotationVariablesHash = "moonrake.io/variables-hash"

// appWorkload is everything needed to build the objects a legacy app Instance runs.
type appWorkload struct {
	instance         *v1alpha1.Instance
	component        *v1alpha1.Component
	environment      string
	image            string
	env              []*corev1ac.EnvVarApplyConfiguration
	secretAttachment secrets.PodAttachment
	pullSecret       string
	variablesHash    string
	// scheme of the public URL, from the Gateway listener serving the first
	// domain.
	scheme string
}

func (w appWorkload) labels() map[string]string {
	return map[string]string{
		v1alpha1.LabelManagedBy:      v1alpha1.ManagedByValue,
		v1alpha1.LabelProject:        w.component.Namespace,
		v1alpha1.LabelEnvironment:    w.environment,
		v1alpha1.LabelComponent:      w.instance.Name,
		"app.kubernetes.io/name":     w.instance.Name,
		"app.kubernetes.io/instance": w.instance.Namespace,
	}
}

func (w appWorkload) selector() map[string]string {
	return map[string]string{v1alpha1.LabelComponent: w.instance.Name}
}

func (w appWorkload) owner() *metav1ac.OwnerReferenceApplyConfiguration {
	return metav1ac.OwnerReference().
		WithAPIVersion(v1alpha1.GroupVersion.String()).
		WithKind("Instance").
		WithName(w.instance.Name).
		WithUID(w.instance.UID).
		WithController(true).
		WithBlockOwnerDeletion(true)
}

// replicas is the instance override, else the Component default.
func (w appWorkload) replicas() int32 {
	if w.instance.Spec.Replicas != nil {
		return *w.instance.Spec.Replicas
	}
	if w.component.Spec.Replicas != nil {
		return *w.component.Spec.Replicas
	}
	return 1
}

// resources merges instance overrides over Component defaults field by field,
// applied as both requests and limits.
func (w appWorkload) resources() *corev1ac.ResourceRequirementsApplyConfiguration {
	list := corev1.ResourceList{}
	for _, r := range []*v1alpha1.Resources{w.component.Spec.Resources, w.instance.Spec.Resources} {
		if r == nil {
			continue
		}
		if r.CPU != nil {
			list[corev1.ResourceCPU] = *r.CPU
		}
		if r.Memory != nil {
			list[corev1.ResourceMemory] = *r.Memory
		}
	}
	if len(list) == 0 {
		return nil
	}
	return corev1ac.ResourceRequirements().WithRequests(list).WithLimits(list)
}

func (w appWorkload) deployment() *appsv1ac.DeploymentApplyConfiguration {
	port := w.component.Spec.Port
	container := corev1ac.Container().
		WithName("app").
		WithImage(w.image).
		WithPorts(corev1ac.ContainerPort().WithName("http").WithContainerPort(port).WithProtocol(corev1.ProtocolTCP)).
		WithEnvFrom(corev1ac.EnvFromSource().WithSecretRef(
			corev1ac.SecretEnvSource().WithName(v1alpha1.EnvironmentVariablesSecret).WithOptional(true))).
		WithEnv(w.env...)
	if len(w.secretAttachment.VolumeMounts) > 0 {
		container.WithVolumeMounts(w.secretAttachment.VolumeMounts...)
	}
	if res := w.resources(); res != nil {
		container.WithResources(res)
	}
	if hc := w.component.Spec.HealthCheck; hc != nil {
		probePort := port
		if hc.Port != nil {
			probePort = *hc.Port
		}
		probe := func() *corev1ac.ProbeApplyConfiguration {
			return corev1ac.Probe().WithHTTPGet(corev1ac.HTTPGetAction().
				WithPath(hc.Path).
				WithPort(intstr.FromInt32(probePort)))
		}
		container.
			WithReadinessProbe(probe().WithPeriodSeconds(5)).
			WithLivenessProbe(probe().WithPeriodSeconds(10).WithFailureThreshold(6))
	}

	pod := corev1ac.PodSpec().
		WithAutomountServiceAccountToken(false).
		WithContainers(container)
	if len(w.secretAttachment.InitContainers) > 0 {
		pod.WithInitContainers(w.secretAttachment.InitContainers...)
	}
	if len(w.secretAttachment.Volumes) > 0 {
		pod.WithVolumes(w.secretAttachment.Volumes...)
	}
	if w.pullSecret != "" {
		pod.WithImagePullSecrets(corev1ac.LocalObjectReference().WithName(w.pullSecret))
	}

	podAnnotations := map[string]string{annotationVariablesHash: w.variablesHash}
	for k, v := range w.secretAttachment.PodAnnotations {
		podAnnotations[k] = v
	}

	return appsv1ac.Deployment(w.instance.Name, w.instance.Namespace).
		WithLabels(w.labels()).
		WithOwnerReferences(w.owner()).
		WithSpec(appsv1ac.DeploymentSpec().
			WithReplicas(w.replicas()).
			WithSelector(metav1ac.LabelSelector().WithMatchLabels(w.selector())).
			WithTemplate(corev1ac.PodTemplateSpec().
				WithLabels(w.labels()).
				WithAnnotations(podAnnotations).
				WithSpec(pod)))
}

func (w appWorkload) internalService() *corev1ac.ServiceApplyConfiguration {
	port := w.component.Spec.Port
	return corev1ac.Service(w.instance.Name, w.instance.Namespace).
		WithLabels(w.labels()).
		WithOwnerReferences(w.owner()).
		WithSpec(corev1ac.ServiceSpec().
			WithType(corev1.ServiceTypeClusterIP).
			WithSelector(w.selector()).
			WithPorts(corev1ac.ServicePort().
				WithName("http").
				WithProtocol(corev1.ProtocolTCP).
				WithPort(port).
				WithTargetPort(intstr.FromInt32(port))))
}

// outputs are the values other Components read through componentRef.
func (w appWorkload) outputs() *v1alpha1.Outputs {
	host := fmt.Sprintf("%s.%s.svc", w.instance.Name, w.instance.Namespace)
	port := w.component.Spec.Port
	return &v1alpha1.Outputs{
		Host:        host,
		Port:        port,
		InternalURL: fmt.Sprintf("http://%s:%d", host, port),
		URL:         w.url(),
	}
}

// url is the public URL of the first domain, or empty.
func (w appWorkload) url() string {
	if len(w.instance.Spec.Domains) == 0 {
		return ""
	}
	scheme := w.scheme
	if scheme == "" {
		scheme = "http"
	}
	return scheme + "://" + w.instance.Spec.Domains[0]
}

// mergeEnv returns Component env with instance env overriding by name. Component
// order is kept; new instance variables are appended.
func mergeEnv(component, instance []v1alpha1.EnvVar) []v1alpha1.EnvVar {
	merged := slices.Clone(component)
	for _, v := range instance {
		i := slices.IndexFunc(merged, func(m v1alpha1.EnvVar) bool { return m.Name == v.Name })
		if i >= 0 {
			merged[i] = v
		} else {
			merged = append(merged, v)
		}
	}
	return merged
}

// hashData is a short, stable hash of a Secret's data.
func hashData(data map[string][]byte) string {
	keys := make([]string, 0, len(data))
	for k := range data {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	h := sha256.New()
	for _, k := range keys {
		h.Write([]byte(k))
		h.Write([]byte{0})
		h.Write(data[k])
		h.Write([]byte{0})
	}
	return hex.EncodeToString(h.Sum(nil))[:16]
}
