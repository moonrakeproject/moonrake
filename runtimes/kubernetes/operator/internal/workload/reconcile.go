// Package workload reconciles rendered Moonrake WorkloadSpecs into Kubernetes
// resources (Deployments, StatefulSets, Services, Secrets, and HTTPRoutes).
package workload

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"maps"
	"slices"
	"strings"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/util/intstr"
	"k8s.io/utils/ptr"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/controller/controllerutil"
	gatewayv1 "sigs.k8s.io/gateway-api/apis/v1"

	"github.com/moonrakeproject/moonrake/packages/core/oci"
	coreworkload "github.com/moonrakeproject/moonrake/packages/core/workload"
	v1alpha1 "github.com/moonrakeproject/moonrake/state/crd/api/v1alpha1"
)

// OutputsSecretName returns the managed Secret name holding sensitive outputs
// for an instance (<instance>-outputs).
func OutputsSecretName(instanceName string) string {
	return coreworkload.OutputsSecretName(instanceName)
}

// SecretsSecretName returns the managed Secret name holding operator-generated
// immutable secrets for an instance (<instance>-secrets).
func SecretsSecretName(instanceName string) string {
	return coreworkload.SecretsSecretName(instanceName)
}

// ConfigMapName returns the managed ConfigMap name holding non-secret files
// for an instance (<instance>-config).
func ConfigMapName(instanceName string) string {
	return coreworkload.ConfigMapName(instanceName)
}

// FilesSecretName returns the managed Secret name holding secret files
// for an instance (<instance>-files).
func FilesSecretName(instanceName string) string {
	return coreworkload.FilesSecretName(instanceName)
}

// OutputsResult splits rendered outputs into non-sensitive CRD status entries
// and sensitive Secret data.
type OutputsResult struct {
	StatusOutputs map[string]v1alpha1.OutputValue
	SecretData    map[string][]byte
}

type k8sVolume struct {
	Name      string
	MountPath string
	Size      resource.Quantity
}

const (
	annotationVariablesHash = "moonrake.io/variables-hash"
	annotationConfigHash    = "moonrake.io/config-hash"
)

// GatewayConfig identifies the Gateway API Gateway used for HTTPRoutes.
type GatewayConfig struct {
	Namespace string
	Name      string
	Listener  string
}

// ReconcileArgs configures a full native workload reconciliation for one Instance.
type ReconcileArgs struct {
	Client         client.Client
	APIReader      client.Reader
	Scheme         *runtime.Scheme
	Instance       *v1alpha1.Instance
	Component      *v1alpha1.Component
	Environment    string
	Project        string
	Plugin         string
	Spec           oci.WorkloadSpec
	Outputs        []oci.OutputManifest
	Settings       map[string]any
	ExtraEnv       []corev1.EnvVar
	VariablesHash  string
	PodAnnotations map[string]string
	GatewayAPI     bool
	Gateway        GatewayConfig
	ImageChanged   bool
}

// ReconcileSecretsArgs configures reconciliation of an Instance's immutable
// generated secrets Secret (<instance>-secrets).
type ReconcileSecretsArgs struct {
	Client    client.Client
	APIReader client.Reader
	Scheme    *runtime.Scheme
	Instance  *v1alpha1.Instance
	Labels    map[string]string
	Specs     map[string]oci.WorkloadSecretSpec
}

// ReconcileResult reports the reconciled workload state, outputs, and runtime summary.
type ReconcileResult struct {
	Rendered     *coreworkload.RenderedWorkload
	Runtime      *v1alpha1.InstanceRuntimeStatus
	Outputs      *OutputsResult
	Secrets      map[string]string
	URL          string
	Available    bool
	AvailReason  string
	AvailMessage string
	RouteReason  string
	RouteMessage string
}

// Reconcile renders and applies all native Kubernetes resources for a
// plugin-backed Instance and returns its outputs and live runtime status.
func Reconcile(ctx context.Context, args ReconcileArgs) (*ReconcileResult, error) {
	inst := args.Instance
	labels := Labels(args.Project, args.Environment, args.Component.Name, inst.Name, args.Plugin)
	selector := SelectorLabels(args.Component.Name, inst.Name)

	// 1. Reconcile immutable generated secrets (<instance>-secrets).
	secretsMap, err := ReconcileSecrets(ctx, ReconcileSecretsArgs{
		Client:    args.Client,
		APIReader: args.APIReader,
		Scheme:    args.Scheme,
		Instance:  inst,
		Labels:    labels,
		Specs:     args.Spec.Secrets,
	})
	if err != nil {
		return nil, err
	}

	// Look up Gateway up front if configured so .route.url gets https vs http.
	var gw *gatewayv1.Gateway
	if args.GatewayAPI && args.Gateway.Name != "" {
		var foundGW gatewayv1.Gateway
		err := args.Client.Get(ctx, client.ObjectKey{Namespace: args.Gateway.Namespace, Name: args.Gateway.Name}, &foundGW)
		if err == nil {
			gw = &foundGW
		} else if !apierrors.IsNotFound(err) {
			return nil, fmt.Errorf("get gateway %s/%s: %w", args.Gateway.Namespace, args.Gateway.Name, err)
		}
	}

	renderArgs := coreworkload.RenderArgs{
		Spec:            args.Spec,
		Outputs:         args.Outputs,
		Settings:        args.Settings,
		Secrets:         secretsMap,
		Instance:        inst.Name,
		Component:       args.Component.Name,
		Environment:     args.Environment,
		Project:         args.Project,
		Namespace:       inst.Namespace,
		Domains:         inst.Spec.Domains,
		DefaultReplicas: inst.Spec.Replicas,
		RouteScheme:     "http",
	}
	rendered, err := coreworkload.Render(ctx, renderArgs)
	if err != nil {
		return nil, err
	}
	if rendered.Route != nil && gw != nil && SchemeFor(gw, args.Gateway.Listener, rendered.Route.Host) == "https" {
		renderArgs.RouteScheme = "https"
		rendered, err = coreworkload.Render(ctx, renderArgs)
		if err != nil {
			return nil, err
		}
	}

	volumes, err := parseK8sVolumes(rendered.Volumes)
	if err != nil {
		return nil, err
	}
	resources, err := parseK8sResources(rendered.Resources)
	if err != nil {
		return nil, err
	}

	// 2. Reconcile ConfigMap (<instance>-config) & Secret files (<instance>-files).
	if err := reconcileConfigMap(ctx, args, labels, rendered.ConfigFiles); err != nil {
		return nil, err
	}
	if err := reconcileFilesSecret(ctx, args, labels, rendered.SecretFiles); err != nil {
		return nil, err
	}

	// 3. Reconcile ClusterIP Service (<instance>).
	if err := reconcileService(ctx, args, labels, selector, rendered.Ports); err != nil {
		return nil, err
	}

	// 4. Reconcile Deployment (stateless) or StatefulSet (stateful) + PVCs.
	configHash := hashFiles(rendered.ConfigFiles, rendered.SecretFiles)
	podTemplate := buildPodTemplateSpec(args, rendered, resources, labels, configHash)

	var (
		available bool
		availRsn  string
		availMsg  string
		rt        *v1alpha1.InstanceRuntimeStatus
	)

	switch rendered.Kind {
	case oci.WorkloadKindStateless:
		if err := reconcileStatelessPVCs(ctx, args, labels, volumes); err != nil {
			return nil, err
		}
		deploy, err := reconcileDeployment(ctx, args, labels, selector, rendered.Replicas, podTemplate)
		if err != nil {
			return nil, err
		}
		if err := deleteOwnedStatefulSet(ctx, args.Client, inst); err != nil {
			return nil, err
		}
		available, availRsn, availMsg = deploymentAvailability(deploy, rendered.Replicas, args.ImageChanged)
		rt = &v1alpha1.InstanceRuntimeStatus{
			Image:             rendered.Image,
			DesiredReplicas:   rendered.Replicas,
			ReadyReplicas:     deploy.Status.ReadyReplicas,
			AvailableReplicas: deploy.Status.AvailableReplicas,
			UpdatedReplicas:   deploy.Status.UpdatedReplicas,
		}

	case oci.WorkloadKindStateful:
		sts, err := reconcileStatefulSet(ctx, args, labels, selector, rendered.Replicas, podTemplate, volumes)
		if err != nil {
			return nil, err
		}
		if err := deleteOwnedDeployment(ctx, args.Client, inst); err != nil {
			return nil, err
		}
		available, availRsn, availMsg = statefulSetAvailability(sts, rendered.Replicas, args.ImageChanged)
		rt = &v1alpha1.InstanceRuntimeStatus{
			Image:             rendered.Image,
			DesiredReplicas:   rendered.Replicas,
			ReadyReplicas:     sts.Status.ReadyReplicas,
			AvailableReplicas: sts.Status.AvailableReplicas,
			UpdatedReplicas:   sts.Status.UpdatedReplicas,
		}

	default:
		return nil, fmt.Errorf("unsupported workload kind %q", rendered.Kind)
	}

	// 5. Reconcile HTTPRoute when route is active.
	routeReason, routeMessage, err := reconcileHTTPRoute(ctx, args, labels, rendered.Route, gw != nil)
	if err != nil {
		return nil, err
	}

	// 6. Populate live Pod summaries on Runtime status.
	pods, err := ListPodSummaries(ctx, args.Client, inst.Namespace, selector)
	if err != nil {
		return nil, err
	}
	rt.Pods = pods

	url := ""
	if rendered.Route != nil {
		url = rendered.Route.URL
	}

	return &ReconcileResult{
		Rendered:     rendered,
		Runtime:      rt,
		Outputs:      toV1Alpha1Outputs(rendered.Outputs),
		Secrets:      secretsMap,
		URL:          url,
		Available:    available,
		AvailReason:  availRsn,
		AvailMessage: availMsg,
		RouteReason:  routeReason,
		RouteMessage: routeMessage,
	}, nil
}

// Labels returns the standard Moonrake labels applied to every object
// created for a plugin-backed Instance.
func Labels(project, environment, component, instance, plugin string) map[string]string {
	l := map[string]string{
		v1alpha1.LabelManagedBy:   v1alpha1.ManagedByValue,
		v1alpha1.LabelProject:     project,
		v1alpha1.LabelEnvironment: environment,
		v1alpha1.LabelComponent:   component,
		v1alpha1.LabelInstance:    instance,
	}
	if plugin != "" {
		l[v1alpha1.LabelPlugin] = plugin
	}
	return l
}

// SelectorLabels returns the stable selector labels for an Instance's Pods and Service.
func SelectorLabels(component, instance string) map[string]string {
	return map[string]string{
		v1alpha1.LabelComponent: component,
		v1alpha1.LabelInstance:  instance,
	}
}

// ListPodSummaries lists Pods in namespace matching selector and returns them
// sorted by name as InstancePodSummary entries.
func ListPodSummaries(ctx context.Context, c client.Reader, namespace string, selector map[string]string) ([]v1alpha1.InstancePodSummary, error) {
	var podList corev1.PodList
	if err := c.List(ctx, &podList, client.InNamespace(namespace), client.MatchingLabels(selector)); err != nil {
		return nil, fmt.Errorf("list pods in %s: %w", namespace, err)
	}
	if len(podList.Items) == 0 {
		return nil, nil
	}
	summaries := make([]v1alpha1.InstancePodSummary, 0, len(podList.Items))
	for i := range podList.Items {
		p := &podList.Items[i]
		var restarts int32
		ready := false
		for _, cond := range p.Status.Conditions {
			if cond.Type == corev1.PodReady && cond.Status == corev1.ConditionTrue {
				ready = true
				break
			}
		}
		for _, cs := range p.Status.ContainerStatuses {
			restarts += cs.RestartCount
		}
		image := ""
		if len(p.Spec.Containers) > 0 {
			image = p.Spec.Containers[0].Image
		}
		var startedAt *metav1.Time
		if p.Status.StartTime != nil {
			t := *p.Status.StartTime
			startedAt = &t
		}
		summaries = append(summaries, v1alpha1.InstancePodSummary{
			Name:      p.Name,
			Phase:     string(p.Status.Phase),
			Ready:     ready,
			Restarts:  restarts,
			Image:     image,
			StartedAt: startedAt,
		})
	}
	slices.SortFunc(summaries, func(a, b v1alpha1.InstancePodSummary) int {
		return strings.Compare(a.Name, b.Name)
	})
	return summaries, nil
}

// ReconcileSecrets ensures the <instance>-secrets Secret contains immutable
// generated values for every key in args.Specs while preserving any existing
// keys, returning the resolved secret values.
func ReconcileSecrets(ctx context.Context, args ReconcileSecretsArgs) (map[string]string, error) {
	secretName := SecretsSecretName(args.Instance.Name)
	reader := args.APIReader
	if reader == nil {
		reader = args.Client
	}

	var existing corev1.Secret
	err := reader.Get(ctx, client.ObjectKey{Namespace: args.Instance.Namespace, Name: secretName}, &existing)
	exists := err == nil
	if err != nil && !apierrors.IsNotFound(err) {
		return nil, fmt.Errorf("get secrets %s/%s: %w", args.Instance.Namespace, secretName, err)
	}

	if len(args.Specs) == 0 && !exists {
		return map[string]string{}, nil
	}

	resolved := make(map[string]string, len(args.Specs)+len(existing.Data))
	data := make(map[string][]byte, len(args.Specs)+len(existing.Data))
	if exists {
		for k, v := range existing.Data {
			resolved[k] = string(v)
			data[k] = slices.Clone(v)
		}
	}

	changed := !exists
	specKeys := make([]string, 0, len(args.Specs))
	for k := range args.Specs {
		specKeys = append(specKeys, k)
	}
	slices.Sort(specKeys)

	for _, k := range specKeys {
		if existingVal, ok := resolved[k]; ok && existingVal != "" {
			continue
		}
		val, genErr := coreworkload.GenerateSecretValue(args.Specs[k])
		if genErr != nil {
			return nil, fmt.Errorf("generate secret %q: %w", k, genErr)
		}
		resolved[k] = val
		data[k] = []byte(val)
		changed = true
	}

	if !exists {
		sec := &corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{
				Name:      secretName,
				Namespace: args.Instance.Namespace,
				Labels:    maps.Clone(args.Labels),
			},
			Type: corev1.SecretTypeOpaque,
			Data: data,
		}
		if err := controllerutil.SetControllerReference(args.Instance, sec, args.Scheme); err != nil {
			return nil, fmt.Errorf("set owner reference on secret %s: %w", secretName, err)
		}
		if err := args.Client.Create(ctx, sec); err != nil {
			if apierrors.IsAlreadyExists(err) {
				// Concurrent creation: re-read to keep the winner's immutable values.
				if getErr := reader.Get(ctx, client.ObjectKey{Namespace: args.Instance.Namespace, Name: secretName}, &existing); getErr != nil {
					return nil, getErr
				}
				out := make(map[string]string, len(existing.Data))
				for k, v := range existing.Data {
					out[k] = string(v)
				}
				return out, nil
			}
			return nil, fmt.Errorf("create secret %s/%s: %w", args.Instance.Namespace, secretName, err)
		}
		return resolved, nil
	}

	if changed || !maps.Equal(existing.Labels, args.Labels) {
		if !metav1.IsControlledBy(&existing, args.Instance) {
			return nil, fmt.Errorf("secret %s/%s exists and is not owned by instance %q", args.Instance.Namespace, secretName, args.Instance.Name)
		}
		existing.Labels = maps.Clone(args.Labels)
		existing.Data = data
		if err := args.Client.Update(ctx, &existing); err != nil {
			return nil, fmt.Errorf("update secret %s/%s: %w", args.Instance.Namespace, secretName, err)
		}
	}
	return resolved, nil
}

func reconcileConfigMap(ctx context.Context, args ReconcileArgs, labels map[string]string, files map[string]string) error {
	name := ConfigMapName(args.Instance.Name)
	key := client.ObjectKey{Namespace: args.Instance.Namespace, Name: name}
	if len(files) == 0 {
		var existing corev1.ConfigMap
		if err := args.Client.Get(ctx, key, &existing); err != nil {
			return client.IgnoreNotFound(err)
		}
		if metav1.IsControlledBy(&existing, args.Instance) {
			return client.IgnoreNotFound(args.Client.Delete(ctx, &existing))
		}
		return nil
	}

	cm := &corev1.ConfigMap{ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: args.Instance.Namespace}}
	_, err := controllerutil.CreateOrUpdate(ctx, args.Client, cm, func() error {
		if !cm.CreationTimestamp.IsZero() && !metav1.IsControlledBy(cm, args.Instance) {
			return fmt.Errorf("configmap %s exists and is not owned by instance %q", key, args.Instance.Name)
		}
		cm.Labels = maps.Clone(labels)
		cm.Data = maps.Clone(files)
		return controllerutil.SetControllerReference(args.Instance, cm, args.Scheme)
	})
	return err
}

func reconcileFilesSecret(ctx context.Context, args ReconcileArgs, labels map[string]string, files map[string][]byte) error {
	name := FilesSecretName(args.Instance.Name)
	key := client.ObjectKey{Namespace: args.Instance.Namespace, Name: name}
	if len(files) == 0 {
		var existing corev1.Secret
		if err := args.Client.Get(ctx, key, &existing); err != nil {
			return client.IgnoreNotFound(err)
		}
		if metav1.IsControlledBy(&existing, args.Instance) {
			return client.IgnoreNotFound(args.Client.Delete(ctx, &existing))
		}
		return nil
	}

	sec := &corev1.Secret{ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: args.Instance.Namespace}}
	_, err := controllerutil.CreateOrUpdate(ctx, args.Client, sec, func() error {
		if !sec.CreationTimestamp.IsZero() && !metav1.IsControlledBy(sec, args.Instance) {
			return fmt.Errorf("secret %s exists and is not owned by instance %q", key, args.Instance.Name)
		}
		sec.Labels = maps.Clone(labels)
		sec.Type = corev1.SecretTypeOpaque
		sec.Data = make(map[string][]byte, len(files))
		for k, v := range files {
			sec.Data[k] = slices.Clone(v)
		}
		return controllerutil.SetControllerReference(args.Instance, sec, args.Scheme)
	})
	return err
}

func reconcileService(
	ctx context.Context,
	args ReconcileArgs,
	labels, selector map[string]string,
	ports []coreworkload.RenderedPort,
) error {
	key := client.ObjectKey{Namespace: args.Instance.Namespace, Name: args.Instance.Name}
	if len(ports) == 0 {
		var existing corev1.Service
		if err := args.Client.Get(ctx, key, &existing); err != nil {
			return client.IgnoreNotFound(err)
		}
		if metav1.IsControlledBy(&existing, args.Instance) {
			return client.IgnoreNotFound(args.Client.Delete(ctx, &existing))
		}
		return nil
	}

	svcPorts := make([]corev1.ServicePort, 0, len(ports))
	for _, p := range ports {
		svcPorts = append(svcPorts, corev1.ServicePort{
			Name:       p.Name,
			Protocol:   corev1.Protocol(p.Protocol),
			Port:       p.Port,
			TargetPort: intstr.FromInt32(p.Port),
		})
	}

	svc := &corev1.Service{ObjectMeta: metav1.ObjectMeta{Name: args.Instance.Name, Namespace: args.Instance.Namespace}}
	_, err := controllerutil.CreateOrUpdate(ctx, args.Client, svc, func() error {
		if !svc.CreationTimestamp.IsZero() && !metav1.IsControlledBy(svc, args.Instance) {
			return fmt.Errorf("service %s exists and is not owned by instance %q", key, args.Instance.Name)
		}
		svc.Labels = maps.Clone(labels)
		svc.Spec.Type = corev1.ServiceTypeClusterIP
		svc.Spec.Selector = maps.Clone(selector)
		svc.Spec.Ports = svcPorts
		return controllerutil.SetControllerReference(args.Instance, svc, args.Scheme)
	})
	return err
}

func reconcileStatelessPVCs(ctx context.Context, args ReconcileArgs, labels map[string]string, volumes []k8sVolume) error {
	for _, vol := range volumes {
		pvcName := args.Instance.Name + "-" + vol.Name
		key := client.ObjectKey{Namespace: args.Instance.Namespace, Name: pvcName}
		var existing corev1.PersistentVolumeClaim
		err := args.Client.Get(ctx, key, &existing)
		if err == nil {
			continue
		}
		if !apierrors.IsNotFound(err) {
			return fmt.Errorf("get pvc %s: %w", key, err)
		}
		pvc := &corev1.PersistentVolumeClaim{
			ObjectMeta: metav1.ObjectMeta{
				Name:      pvcName,
				Namespace: args.Instance.Namespace,
				Labels:    maps.Clone(labels),
			},
			Spec: corev1.PersistentVolumeClaimSpec{
				AccessModes: []corev1.PersistentVolumeAccessMode{corev1.ReadWriteOnce},
				Resources: corev1.VolumeResourceRequirements{
					Requests: corev1.ResourceList{
						corev1.ResourceStorage: vol.Size,
					},
				},
			},
		}
		if err := controllerutil.SetControllerReference(args.Instance, pvc, args.Scheme); err != nil {
			return fmt.Errorf("set owner reference on pvc %s: %w", key, err)
		}
		if err := client.IgnoreAlreadyExists(args.Client.Create(ctx, pvc)); err != nil {
			return fmt.Errorf("create pvc %s: %w", key, err)
		}
	}
	return nil
}

func buildPodTemplateSpec(
	args ReconcileArgs,
	rendered *coreworkload.RenderedWorkload,
	resources corev1.ResourceRequirements,
	labels map[string]string,
	configHash string,
) corev1.PodTemplateSpec {
	containerPorts := make([]corev1.ContainerPort, 0, len(rendered.Ports))
	for _, p := range rendered.Ports {
		containerPorts = append(containerPorts, corev1.ContainerPort{
			Name:          p.Name,
			ContainerPort: p.Port,
			Protocol:      corev1.Protocol(p.Protocol),
		})
	}

	env := toK8sEnvVars(rendered.Env)
	var envFrom []corev1.EnvFromSource
	if rendered.InheritEnvVars {
		envFrom = append(envFrom, corev1.EnvFromSource{
			SecretRef: &corev1.SecretEnvSource{
				LocalObjectReference: corev1.LocalObjectReference{Name: v1alpha1.EnvironmentVariablesSecret},
				Optional:             ptr.To(true),
			},
		})
		// Delete overridden entries before appending so ExtraEnv preserves its
		// relative order (e.g., SecretKeyRef helper env vars stay before any
		// composed env var that references them via $(VAR)).
		for _, extra := range args.ExtraEnv {
			if idx := slices.IndexFunc(env, func(e corev1.EnvVar) bool { return e.Name == extra.Name }); idx >= 0 {
				env = slices.Delete(env, idx, idx+1)
			}
			env = append(env, extra)
		}
	}

	var volumes []corev1.Volume
	var mounts []corev1.VolumeMount

	if len(rendered.ConfigFiles) > 0 {
		volumes = append(volumes, corev1.Volume{
			Name: "config",
			VolumeSource: corev1.VolumeSource{
				ConfigMap: &corev1.ConfigMapVolumeSource{
					LocalObjectReference: corev1.LocalObjectReference{Name: ConfigMapName(args.Instance.Name)},
				},
			},
		})
		mounts = append(mounts, toK8sVolumeMounts(rendered.ConfigMounts)...)
	}
	if len(rendered.SecretFiles) > 0 {
		volumes = append(volumes, corev1.Volume{
			Name: "files",
			VolumeSource: corev1.VolumeSource{
				Secret: &corev1.SecretVolumeSource{
					SecretName: FilesSecretName(args.Instance.Name),
				},
			},
		})
		mounts = append(mounts, toK8sVolumeMounts(rendered.SecretMounts)...)
	}
	for _, v := range rendered.Volumes {
		mounts = append(mounts, corev1.VolumeMount{
			Name:      v.Name,
			MountPath: v.MountPath,
		})
		if rendered.Kind == oci.WorkloadKindStateless {
			volumes = append(volumes, corev1.Volume{
				Name: v.Name,
				VolumeSource: corev1.VolumeSource{
					PersistentVolumeClaim: &corev1.PersistentVolumeClaimVolumeSource{
						ClaimName: args.Instance.Name + "-" + v.Name,
					},
				},
			})
		}
	}

	annotations := map[string]string{}
	if rendered.InheritEnvVars && args.VariablesHash != "" {
		annotations[annotationVariablesHash] = args.VariablesHash
	}
	if configHash != "" {
		annotations[annotationConfigHash] = configHash
	}
	for k, v := range args.PodAnnotations {
		if v != "" {
			annotations[k] = v
		}
	}
	if len(annotations) == 0 {
		annotations = nil
	}

	container := corev1.Container{
		Name:           args.Component.Name,
		Image:          rendered.Image,
		Command:        rendered.Command,
		Args:           rendered.Args,
		Env:            env,
		EnvFrom:        envFrom,
		Ports:          containerPorts,
		Resources:      resources,
		ReadinessProbe: toK8sProbe(rendered.ReadinessProbe),
		LivenessProbe:  toK8sProbe(rendered.LivenessProbe),
		VolumeMounts:   mounts,
	}

	return corev1.PodTemplateSpec{
		ObjectMeta: metav1.ObjectMeta{
			Labels:      maps.Clone(labels),
			Annotations: annotations,
		},
		Spec: corev1.PodSpec{
			AutomountServiceAccountToken: ptr.To(false),
			Containers:                   []corev1.Container{container},
			Volumes:                      volumes,
		},
	}
}

func reconcileDeployment(
	ctx context.Context,
	args ReconcileArgs,
	labels, selector map[string]string,
	replicas int32,
	template corev1.PodTemplateSpec,
) (*appsv1.Deployment, error) {
	deploy := &appsv1.Deployment{
		ObjectMeta: metav1.ObjectMeta{
			Name:      args.Instance.Name,
			Namespace: args.Instance.Namespace,
		},
	}
	_, err := controllerutil.CreateOrUpdate(ctx, args.Client, deploy, func() error {
		if !deploy.CreationTimestamp.IsZero() && !metav1.IsControlledBy(deploy, args.Instance) {
			return fmt.Errorf("deployment %s/%s exists and is not owned by instance %q", args.Instance.Namespace, args.Instance.Name, args.Instance.Name)
		}
		deploy.Labels = maps.Clone(labels)
		deploy.Spec.Replicas = ptr.To(replicas)
		if deploy.Spec.Selector == nil {
			deploy.Spec.Selector = &metav1.LabelSelector{MatchLabels: maps.Clone(selector)}
		}
		deploy.Spec.Template = template
		return controllerutil.SetControllerReference(args.Instance, deploy, args.Scheme)
	})
	if err != nil {
		return nil, fmt.Errorf("reconcile deployment %s/%s: %w", args.Instance.Namespace, args.Instance.Name, err)
	}
	return deploy, nil
}

func reconcileStatefulSet(
	ctx context.Context,
	args ReconcileArgs,
	labels, selector map[string]string,
	replicas int32,
	template corev1.PodTemplateSpec,
	volumes []k8sVolume,
) (*appsv1.StatefulSet, error) {
	sts := &appsv1.StatefulSet{
		ObjectMeta: metav1.ObjectMeta{
			Name:      args.Instance.Name,
			Namespace: args.Instance.Namespace,
		},
	}
	_, err := controllerutil.CreateOrUpdate(ctx, args.Client, sts, func() error {
		if !sts.CreationTimestamp.IsZero() && !metav1.IsControlledBy(sts, args.Instance) {
			return fmt.Errorf("statefulset %s/%s exists and is not owned by instance %q", args.Instance.Namespace, args.Instance.Name, args.Instance.Name)
		}
		sts.Labels = maps.Clone(labels)
		sts.Spec.Replicas = ptr.To(replicas)
		if sts.Spec.ServiceName == "" {
			sts.Spec.ServiceName = args.Instance.Name
		}
		if sts.Spec.Selector == nil {
			sts.Spec.Selector = &metav1.LabelSelector{MatchLabels: maps.Clone(selector)}
		}
		sts.Spec.Template = template
		// StatefulSet VolumeClaimTemplates are immutable after creation.
		if sts.CreationTimestamp.IsZero() && len(volumes) > 0 {
			vcts := make([]corev1.PersistentVolumeClaim, 0, len(volumes))
			for _, v := range volumes {
				vcts = append(vcts, corev1.PersistentVolumeClaim{
					ObjectMeta: metav1.ObjectMeta{
						Name:   v.Name,
						Labels: maps.Clone(labels),
					},
					Spec: corev1.PersistentVolumeClaimSpec{
						AccessModes: []corev1.PersistentVolumeAccessMode{corev1.ReadWriteOnce},
						Resources: corev1.VolumeResourceRequirements{
							Requests: corev1.ResourceList{
								corev1.ResourceStorage: v.Size,
							},
						},
					},
				})
			}
			sts.Spec.VolumeClaimTemplates = vcts
		}
		return controllerutil.SetControllerReference(args.Instance, sts, args.Scheme)
	})
	if err != nil {
		return nil, fmt.Errorf("reconcile statefulset %s/%s: %w", args.Instance.Namespace, args.Instance.Name, err)
	}
	return sts, nil
}

func deleteOwnedDeployment(ctx context.Context, c client.Client, inst *v1alpha1.Instance) error {
	var deploy appsv1.Deployment
	if err := c.Get(ctx, client.ObjectKeyFromObject(inst), &deploy); err != nil {
		return client.IgnoreNotFound(err)
	}
	if !metav1.IsControlledBy(&deploy, inst) {
		return nil
	}
	return client.IgnoreNotFound(c.Delete(ctx, &deploy))
}

func deleteOwnedStatefulSet(ctx context.Context, c client.Client, inst *v1alpha1.Instance) error {
	var sts appsv1.StatefulSet
	if err := c.Get(ctx, client.ObjectKeyFromObject(inst), &sts); err != nil {
		return client.IgnoreNotFound(err)
	}
	if !metav1.IsControlledBy(&sts, inst) {
		return nil
	}
	return client.IgnoreNotFound(c.Delete(ctx, &sts))
}

func reconcileHTTPRoute(
	ctx context.Context,
	args ReconcileArgs,
	labels map[string]string,
	route *coreworkload.RenderedRoute,
	gatewayFound bool,
) (reason, message string, err error) {
	inst := args.Instance
	if route == nil || route.Host == "" {
		if !args.GatewayAPI {
			return "", "", nil
		}
		var existing gatewayv1.HTTPRoute
		if err := args.Client.Get(ctx, client.ObjectKeyFromObject(inst), &existing); err != nil {
			return "", "", client.IgnoreNotFound(err)
		}
		if !metav1.IsControlledBy(&existing, inst) {
			return "", "", nil
		}
		return "", "", client.IgnoreNotFound(args.Client.Delete(ctx, &existing))
	}

	if !args.GatewayAPI {
		return v1alpha1.ReasonGatewayNotConfigured, "routes need the Gateway API CRDs installed in the cluster", nil
	}
	if args.Gateway.Name == "" {
		return v1alpha1.ReasonGatewayNotConfigured, "routes need the operator's --gateway flag", nil
	}

	gwNS := gatewayv1.Namespace(args.Gateway.Namespace)
	parentRef := gatewayv1.ParentReference{
		Namespace: &gwNS,
		Name:      gatewayv1.ObjectName(args.Gateway.Name),
	}
	if args.Gateway.Listener != "" {
		sec := gatewayv1.SectionName(args.Gateway.Listener)
		parentRef.SectionName = &sec
	}

	hostnames := make([]gatewayv1.Hostname, 0, len(route.Hosts))
	for _, h := range route.Hosts {
		hostnames = append(hostnames, gatewayv1.Hostname(h))
	}
	port := route.Port
	rule := gatewayv1.HTTPRouteRule{
		BackendRefs: []gatewayv1.HTTPBackendRef{{
			BackendRef: gatewayv1.BackendRef{
				BackendObjectReference: gatewayv1.BackendObjectReference{
					Name: gatewayv1.ObjectName(inst.Name),
					Port: &port,
				},
			},
		}},
	}
	if route.PathPrefix != "" && route.PathPrefix != "/" {
		pathType := gatewayv1.PathMatchPathPrefix
		pathVal := route.PathPrefix
		rule.Matches = []gatewayv1.HTTPRouteMatch{{
			Path: &gatewayv1.HTTPPathMatch{
				Type:  &pathType,
				Value: &pathVal,
			},
		}}
	}

	httpRoute := &gatewayv1.HTTPRoute{
		ObjectMeta: metav1.ObjectMeta{
			Name:      inst.Name,
			Namespace: inst.Namespace,
		},
	}
	if _, err := controllerutil.CreateOrUpdate(ctx, args.Client, httpRoute, func() error {
		if !httpRoute.CreationTimestamp.IsZero() && !metav1.IsControlledBy(httpRoute, inst) {
			return fmt.Errorf("httproute %s/%s exists and is not owned by instance %q", inst.Namespace, inst.Name, inst.Name)
		}
		httpRoute.Labels = maps.Clone(labels)
		httpRoute.Spec.ParentRefs = []gatewayv1.ParentReference{parentRef}
		httpRoute.Spec.Hostnames = hostnames
		httpRoute.Spec.Rules = []gatewayv1.HTTPRouteRule{rule}
		return controllerutil.SetControllerReference(inst, httpRoute, args.Scheme)
	}); err != nil {
		return "", "", fmt.Errorf("reconcile httproute %s/%s: %w", inst.Namespace, inst.Name, err)
	}

	if !gatewayFound {
		return v1alpha1.ReasonGatewayNotFound, fmt.Sprintf("gateway %s/%s does not exist", args.Gateway.Namespace, args.Gateway.Name), nil
	}
	if msg := RouteRejection(httpRoute, args.Gateway); msg != "" {
		return v1alpha1.ReasonRouteNotAccepted, fmt.Sprintf("gateway %s/%s rejected the route: %s", args.Gateway.Namespace, args.Gateway.Name, msg), nil
	}
	return "", "", nil
}

// SchemeFor returns https when a listener of gw that can serve host uses
// HTTPS, and http otherwise. listener limits the search to one listener.
func SchemeFor(gw *gatewayv1.Gateway, listener, host string) string {
	if gw == nil {
		return "http"
	}
	for _, l := range gw.Spec.Listeners {
		if listener != "" && string(l.Name) != listener {
			continue
		}
		if l.Protocol == gatewayv1.HTTPSProtocolType && hostMatches(l.Hostname, host) {
			return "https"
		}
	}
	return "http"
}

// hostMatches reports whether a listener hostname, which may be empty or a
// "*." wildcard, matches host.
func hostMatches(listener *gatewayv1.Hostname, host string) bool {
	if listener == nil || *listener == "" {
		return true
	}
	pattern := string(*listener)
	if suffix, ok := strings.CutPrefix(pattern, "*"); ok {
		return strings.HasSuffix(host, suffix) && len(host) > len(suffix)
	}
	return pattern == host
}

// RouteRejection returns the message of an Accepted=False condition the
// Gateway's controller set on route, or "" when it was not rejected.
func RouteRejection(route *gatewayv1.HTTPRoute, gw GatewayConfig) string {
	if route == nil {
		return ""
	}
	for _, p := range route.Status.Parents {
		if p.ParentRef.Name != gatewayv1.ObjectName(gw.Name) ||
			p.ParentRef.Namespace == nil || string(*p.ParentRef.Namespace) != gw.Namespace {
			continue
		}
		c := meta.FindStatusCondition(p.Conditions, string(gatewayv1.RouteConditionAccepted))
		if c != nil && c.Status == metav1.ConditionFalse {
			return c.Reason + ": " + c.Message
		}
	}
	return ""
}

func deploymentAvailability(d *appsv1.Deployment, replicas int32, imageChanged bool) (bool, string, string) {
	if d == nil || d.Name == "" || imageChanged {
		return false, v1alpha1.ReasonDeploying, "rolling out"
	}
	for _, c := range d.Status.Conditions {
		if c.Type == appsv1.DeploymentProgressing && c.Status == corev1.ConditionFalse {
			return false, v1alpha1.ReasonRolloutFailed, c.Message
		}
	}
	s := d.Status
	if s.ObservedGeneration < d.Generation || s.UpdatedReplicas < replicas || s.AvailableReplicas < replicas || s.Replicas > s.UpdatedReplicas {
		return false, v1alpha1.ReasonDeploying, fmt.Sprintf("%d of %d replicas updated and available", min(s.UpdatedReplicas, s.AvailableReplicas), replicas)
	}
	return true, v1alpha1.ReasonAvailable, fmt.Sprintf("%d of %d replicas available", s.AvailableReplicas, replicas)
}

func statefulSetAvailability(s *appsv1.StatefulSet, replicas int32, imageChanged bool) (bool, string, string) {
	if s == nil || s.Name == "" || imageChanged {
		return false, v1alpha1.ReasonDeploying, "rolling out"
	}
	st := s.Status
	if st.ObservedGeneration < s.Generation || st.UpdatedReplicas < replicas || st.ReadyReplicas < replicas {
		return false, v1alpha1.ReasonDeploying, fmt.Sprintf("%d of %d replicas ready", min(st.UpdatedReplicas, st.ReadyReplicas), replicas)
	}
	return true, v1alpha1.ReasonAvailable, fmt.Sprintf("%d of %d replicas ready", st.ReadyReplicas, replicas)
}

func hashFiles(configFiles map[string]string, secretFiles map[string][]byte) string {
	if len(configFiles) == 0 && len(secretFiles) == 0 {
		return ""
	}
	h := sha256.New()
	cfgKeys := make([]string, 0, len(configFiles))
	for k := range configFiles {
		cfgKeys = append(cfgKeys, k)
	}
	slices.Sort(cfgKeys)
	for _, k := range cfgKeys {
		h.Write([]byte("c:"))
		h.Write([]byte(k))
		h.Write([]byte{0})
		h.Write([]byte(configFiles[k]))
		h.Write([]byte{0})
	}
	secKeys := make([]string, 0, len(secretFiles))
	for k := range secretFiles {
		secKeys = append(secKeys, k)
	}
	slices.Sort(secKeys)
	for _, k := range secKeys {
		h.Write([]byte("s:"))
		h.Write([]byte(k))
		h.Write([]byte{0})
		h.Write(secretFiles[k])
		h.Write([]byte{0})
	}
	return hex.EncodeToString(h.Sum(nil))[:16]
}

func parseK8sVolumes(volumes []coreworkload.RenderedVolume) ([]k8sVolume, error) {
	if len(volumes) == 0 {
		return nil, nil
	}
	out := make([]k8sVolume, 0, len(volumes))
	for _, v := range volumes {
		qty, err := resource.ParseQuantity(v.Size)
		if err != nil {
			return nil, fmt.Errorf("parse volume %q size %q: %w", v.Name, v.Size, err)
		}
		out = append(out, k8sVolume{
			Name:      v.Name,
			MountPath: v.MountPath,
			Size:      qty,
		})
	}
	return out, nil
}

func parseK8sResources(res coreworkload.RenderedResources) (corev1.ResourceRequirements, error) {
	var out corev1.ResourceRequirements
	addQty := func(dst *corev1.ResourceList, name corev1.ResourceName, raw string) error {
		if raw == "" {
			return nil
		}
		qty, err := resource.ParseQuantity(raw)
		if err != nil {
			return fmt.Errorf("parse resource %s %q: %w", name, raw, err)
		}
		if *dst == nil {
			*dst = corev1.ResourceList{}
		}
		(*dst)[name] = qty
		return nil
	}
	if err := addQty(&out.Requests, corev1.ResourceCPU, res.CPURequest); err != nil {
		return corev1.ResourceRequirements{}, err
	}
	if err := addQty(&out.Requests, corev1.ResourceMemory, res.MemoryRequest); err != nil {
		return corev1.ResourceRequirements{}, err
	}
	if err := addQty(&out.Limits, corev1.ResourceCPU, res.CPULimit); err != nil {
		return corev1.ResourceRequirements{}, err
	}
	if err := addQty(&out.Limits, corev1.ResourceMemory, res.MemoryLimit); err != nil {
		return corev1.ResourceRequirements{}, err
	}
	return out, nil
}

func toK8sEnvVars(in []coreworkload.RenderedEnvVar) []corev1.EnvVar {
	if len(in) == 0 {
		return nil
	}
	out := make([]corev1.EnvVar, 0, len(in))
	for _, ev := range in {
		if ev.SecretKeyRef != nil {
			out = append(out, corev1.EnvVar{
				Name: ev.Name,
				ValueFrom: &corev1.EnvVarSource{
					SecretKeyRef: &corev1.SecretKeySelector{
						LocalObjectReference: corev1.LocalObjectReference{Name: ev.SecretKeyRef.Name},
						Key:                  ev.SecretKeyRef.Key,
					},
				},
			})
			continue
		}
		out = append(out, corev1.EnvVar{
			Name:  ev.Name,
			Value: ev.Value,
		})
	}
	return out
}

func toK8sVolumeMounts(in []coreworkload.RenderedFileMount) []corev1.VolumeMount {
	if len(in) == 0 {
		return nil
	}
	out := make([]corev1.VolumeMount, 0, len(in))
	for _, m := range in {
		out = append(out, corev1.VolumeMount{
			Name:      m.Name,
			MountPath: m.MountPath,
			SubPath:   m.SubPath,
			ReadOnly:  m.ReadOnly,
		})
	}
	return out
}

func toK8sProbe(p *coreworkload.RenderedProbe) *corev1.Probe {
	if p == nil {
		return nil
	}
	out := &corev1.Probe{
		InitialDelaySeconds: p.InitialDelaySeconds,
		PeriodSeconds:       p.PeriodSeconds,
	}
	switch {
	case p.HTTPGet != nil:
		out.HTTPGet = &corev1.HTTPGetAction{
			Path: p.HTTPGet.Path,
			Port: intstr.FromInt32(p.HTTPGet.Port),
		}
	case p.TCPSocket != nil:
		out.TCPSocket = &corev1.TCPSocketAction{
			Port: intstr.FromInt32(p.TCPSocket.Port),
		}
	case len(p.Exec) > 0:
		out.Exec = &corev1.ExecAction{Command: slices.Clone(p.Exec)}
	}
	return out
}

func toV1Alpha1Outputs(in *coreworkload.OutputsResult) *OutputsResult {
	res := &OutputsResult{
		StatusOutputs: map[string]v1alpha1.OutputValue{},
		SecretData:    map[string][]byte{},
	}
	if in == nil {
		return res
	}
	for k, v := range in.StatusOutputs {
		res.StatusOutputs[k] = v1alpha1.OutputValue{
			Value:     v.Value,
			Sensitive: v.Sensitive,
		}
	}
	for k, v := range in.SecretData {
		res.SecretData[k] = slices.Clone(v)
	}
	return res
}
