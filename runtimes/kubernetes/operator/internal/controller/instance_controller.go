package controller

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	rbacv1 "k8s.io/api/rbac/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	corev1ac "k8s.io/client-go/applyconfigurations/core/v1"
	ctrl "sigs.k8s.io/controller-runtime"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/handler"
	"sigs.k8s.io/controller-runtime/pkg/reconcile"
	gatewayv1 "sigs.k8s.io/gateway-api/apis/v1"

	"github.com/moonrakeproject/moonrake/packages/core/schema"
	"github.com/moonrakeproject/moonrake/runtimes/kubernetes/operator/internal/secrets"
	"github.com/moonrakeproject/moonrake/runtimes/kubernetes/operator/internal/workload"
	v1alpha1 "github.com/moonrakeproject/moonrake/state/crd/api/v1alpha1"
)

// retryAfter is how long to wait before retrying a registry or pull secret
// problem the operator cannot watch for.
const retryAfter = 30 * time.Second

// DigestResolver resolves image:tag to a digest.
type DigestResolver interface {
	Digest(ctx context.Context, image, tag string, pullSecret *corev1.Secret) (string, error)
}

// InstanceReconciler resolves an instance's image and runs it as a
// Deployment, an internal Service and, with domains, an HTTPRoute â€” or renders
// and reconciles native Kubernetes workloads for plugin-backed Components.
type InstanceReconciler struct {
	client.Client
	// APIReader reads user Secrets, which are not cached.
	APIReader     client.Reader
	Resolver      DigestResolver
	Puller        PluginPuller
	Validator     *schema.Validator
	SecretsBinder secrets.Binder
	Options
	// gatewayAPI is true when the cluster has the Gateway API CRDs.
	gatewayAPI bool
}

// +kubebuilder:rbac:groups=moonrake.io,resources=instances,verbs=get;list;watch;update;patch
// +kubebuilder:rbac:groups=moonrake.io,resources=instances/status,verbs=get;update;patch
// +kubebuilder:rbac:groups=moonrake.io,resources=instances/finalizers,verbs=update
// +kubebuilder:rbac:groups=moonrake.io,resources=plugins,verbs=get;list;watch
// +kubebuilder:rbac:groups=apps,resources=deployments;statefulsets,verbs=get;list;watch;create;update;patch;delete
// +kubebuilder:rbac:groups="",resources=services;configmaps;persistentvolumeclaims,verbs=get;list;watch;create;update;patch;delete
// +kubebuilder:rbac:groups="",resources=pods,verbs=get;list;watch
// +kubebuilder:rbac:groups=gateway.networking.k8s.io,resources=httproutes,verbs=get;list;watch;create;update;patch;delete
// +kubebuilder:rbac:groups=gateway.networking.k8s.io,resources=gateways,verbs=get;list;watch

// Reconcile resolves the release, deploys it and reports status.
func (r *InstanceReconciler) Reconcile(ctx context.Context, req ctrl.Request) (ctrl.Result, error) {
	var inst v1alpha1.Instance
	if err := r.Get(ctx, req.NamespacedName, &inst); err != nil {
		return ctrl.Result{}, client.IgnoreNotFound(err)
	}
	if !inst.DeletionTimestamp.IsZero() {
		return ctrl.Result{}, r.finalize(ctx, &inst)
	}

	st := &instanceStatus{InstanceStatus: inst.Status.DeepCopy(), generation: inst.Generation}
	st.ObservedGeneration = inst.Generation
	result, err := r.reconcile(ctx, &inst, st)
	return result, errors.Join(err, applyStatus(ctx, r, &inst, st.InstanceStatus))
}

func (r *InstanceReconciler) reconcile(ctx context.Context, inst *v1alpha1.Instance, st *instanceStatus) (ctrl.Result, error) {
	// The namespace's labels say which Project and Environment it belongs to.
	var ns corev1.Namespace
	if err := r.Get(ctx, client.ObjectKey{Name: inst.Namespace}, &ns); err != nil {
		return ctrl.Result{}, err
	}
	key, ok := environmentForNamespace(&ns)
	if !ok {
		st.wait(v1alpha1.ReasonEnvironmentNotFound, fmt.Sprintf("namespace %q is not a Moonrake environment namespace", inst.Namespace))
		return ctrl.Result{}, nil
	}
	project := key.Namespace
	if err := r.ensureLabels(ctx, inst, instanceLabels(project, key.Name, inst.Spec.Component)); err != nil {
		return ctrl.Result{}, err
	}

	var env v1alpha1.Environment
	if err := r.Get(ctx, key, &env); err != nil {
		if apierrors.IsNotFound(err) {
			st.wait(v1alpha1.ReasonEnvironmentNotFound, fmt.Sprintf("environment %q does not exist in project %q", key.Name, project))
			return ctrl.Result{}, nil
		}
		return ctrl.Result{}, err
	}
	var comp v1alpha1.Component
	if err := r.Get(ctx, client.ObjectKey{Namespace: project, Name: inst.Spec.Component}, &comp); err != nil {
		if apierrors.IsNotFound(err) {
			st.wait(v1alpha1.ReasonComponentNotFound, fmt.Sprintf("component %q does not exist in project %q", inst.Spec.Component, project))
			return ctrl.Result{}, nil
		}
		return ctrl.Result{}, err
	}

	if comp.Spec.Plugin != "" {
		wantLabels := instanceLabels(project, key.Name, inst.Spec.Component)
		wantLabels[v1alpha1.LabelPlugin] = comp.Spec.Plugin
		if err := r.ensureLabels(ctx, inst, wantLabels); err != nil {
			return ctrl.Result{}, err
		}
		return r.reconcilePlugin(ctx, inst, &comp, &env, st)
	}

	// 1. Resolve the release.
	pullSecret, reason, message, err := r.pullSecret(ctx, &comp)
	if err != nil {
		return ctrl.Result{}, err
	}
	if reason != "" {
		st.source(false, reason, message)
		st.wait(reason, "waiting for a usable pull secret")
		return ctrl.Result{RequeueAfter: retryAfter}, nil
	}
	r.resolve(ctx, inst, &comp, pullSecret, st)
	if st.Image == "" {
		// Nothing has ever resolved, so there is nothing to deploy.
		msg := "no image has been resolved yet"
		if c := meta.FindStatusCondition(st.Conditions, v1alpha1.ConditionSourceReady); c != nil {
			msg = c.Message
		}
		st.fail(v1alpha1.ReasonResolveFailed, msg)
		return ctrl.Result{RequeueAfter: retryAfter}, nil
	}

	// 2. Resolve env and scoped secrets.
	envVars, secretAtt, waitReason, waiting, err := r.containerEnv(ctx, inst, &comp, project, env.Name)
	if err != nil {
		return ctrl.Result{}, err
	}
	if waiting != "" {
		if waitReason == "" {
			waitReason = v1alpha1.ReasonDependencyNotReady
		} else {
			st.secretsReady(false, waitReason, waiting)
		}
		st.wait(waitReason, waiting)
		return ctrl.Result{}, nil
	}
	st.secretsReady(true, v1alpha1.ReasonReconciled, "")

	// 3. Deploy.
	w := appWorkload{
		instance:         inst,
		component:        &comp,
		environment:      env.Name,
		image:            st.Image,
		env:              envVars,
		secretAttachment: secretAtt,
	}
	if w.variablesHash, err = r.variablesHash(ctx, inst.Namespace); err != nil {
		return ctrl.Result{}, err
	}
	if pullSecret != nil {
		w.pullSecret = inst.Name + "-pull"
		copied := corev1ac.Secret(w.pullSecret, inst.Namespace).
			WithLabels(w.labels()).
			WithOwnerReferences(w.owner()).
			WithType(corev1.SecretTypeDockerConfigJson).
			WithData(pullSecret.Data)
		if err := r.apply(ctx, copied); err != nil {
			return ctrl.Result{}, fmt.Errorf("apply pull secret: %w", err)
		}
	}
	if err := r.apply(ctx, w.deployment()); err != nil {
		return ctrl.Result{}, fmt.Errorf("apply deployment: %w", err)
	}
	if err := r.apply(ctx, w.internalService()); err != nil {
		return ctrl.Result{}, fmt.Errorf("apply service: %w", err)
	}
	routeReason, routeMessage, err := r.route(ctx, &w)
	if err != nil {
		return ctrl.Result{}, err
	}
	if st.Image != inst.Status.Image || st.LastDeployedAt == nil {
		now := metav1.Now()
		st.LastDeployedAt = &now
	}

	// 4. Report.
	st.Outputs = w.outputs()
	st.URL = w.url()
	var deploy appsv1.Deployment
	if err := r.Get(ctx, client.ObjectKey{Namespace: inst.Namespace, Name: inst.Name}, &deploy); client.IgnoreNotFound(err) != nil {
		return ctrl.Result{}, err
	}
	st.ReadyReplicas = deploy.Status.ReadyReplicas
	pods, err := workload.ListPodSummaries(ctx, r.Client, inst.Namespace, w.selector())
	if err != nil {
		return ctrl.Result{}, err
	}
	st.Runtime = &v1alpha1.InstanceRuntimeStatus{
		Image:             st.Image,
		DesiredReplicas:   w.replicas(),
		ReadyReplicas:     deploy.Status.ReadyReplicas,
		AvailableReplicas: deploy.Status.AvailableReplicas,
		UpdatedReplicas:   deploy.Status.UpdatedReplicas,
		Pods:              pods,
	}
	available, reason, message := availability(&deploy, w.replicas(), st.Image != inst.Status.Image)
	st.available(available, reason, message)
	if routeReason != "" {
		st.unrouted(routeReason, routeMessage)
	}

	if !st.sourceReady() {
		// Keep running the last good image and retry the registry.
		return ctrl.Result{RequeueAfter: retryAfter}, nil
	}
	if secretAtt.RequeueAfter > 0 {
		return ctrl.Result{RequeueAfter: secretAtt.RequeueAfter}, nil
	}
	return ctrl.Result{}, nil
}

// ensureLabels keeps the labels that link an instance to its Project,
// Environment and Component, including on instances created by hand.
func (r *InstanceReconciler) ensureLabels(ctx context.Context, inst *v1alpha1.Instance, want map[string]string) error {
	base := inst.DeepCopy()
	changed := false
	for k, v := range want {
		if inst.Labels[k] != v {
			if inst.Labels == nil {
				inst.Labels = map[string]string{}
			}
			inst.Labels[k] = v
			changed = true
		}
	}
	if !changed {
		return nil
	}
	return r.Patch(ctx, inst, client.MergeFrom(base))
}

// pullSecret reads the Component's pull secret: from the Project's namespace,
// or for scope Cluster from the operator's namespace if the Secret allows the
// Project. It returns a reason and message when the Secret cannot be used.
func (r *InstanceReconciler) pullSecret(ctx context.Context, comp *v1alpha1.Component) (
	secret *corev1.Secret, reason, message string, err error,
) {
	ref := comp.Spec.Source.Config.PullSecret
	if ref == nil {
		return nil, "", "", nil
	}
	namespace := comp.Namespace
	if ref.Scope == v1alpha1.RegistryCluster {
		namespace = r.OperatorNamespace
	}
	var s corev1.Secret
	if err := r.APIReader.Get(ctx, client.ObjectKey{Namespace: namespace, Name: ref.Name}, &s); err != nil {
		if apierrors.IsNotFound(err) {
			return nil, v1alpha1.ReasonPullSecretNotFound,
				fmt.Sprintf("secret %q not found in namespace %q", ref.Name, namespace), nil
		}
		return nil, "", "", err
	}
	if s.Type != corev1.SecretTypeDockerConfigJson {
		return nil, v1alpha1.ReasonPullSecretInvalid,
			fmt.Sprintf("secret %s/%s has type %q, want %q", namespace, ref.Name, s.Type, corev1.SecretTypeDockerConfigJson), nil
	}
	if ref.Scope == v1alpha1.RegistryCluster && !allowsProject(&s, comp.Namespace) {
		return nil, v1alpha1.ReasonPullSecretNotAllowed,
			fmt.Sprintf("shared secret %s/%s does not allow project %q (annotation %s)",
				namespace, ref.Name, comp.Namespace, v1alpha1.AnnotationAllowedProjects), nil
	}
	return &s, "", "", nil
}

// allowsProject reports whether a shared registry Secret may be used by the
// project, per its moonrake.io/projects annotation.
func allowsProject(s *corev1.Secret, project string) bool {
	allowed, ok := s.Annotations[v1alpha1.AnnotationAllowedProjects]
	if !ok || strings.TrimSpace(allowed) == "*" {
		return true
	}
	for p := range strings.SplitSeq(allowed, ",") {
		if strings.TrimSpace(p) == project {
			return true
		}
	}
	return false
}

// resolve sets st.Digest and st.Image. Pinned instances use their digest.
// Tracking instances resolve their tag when the image or tag changed, the
// instance changed, a webhook asked for it, or the last attempt failed.
func (r *InstanceReconciler) resolve(ctx context.Context, inst *v1alpha1.Instance, comp *v1alpha1.Component,
	pullSecret *corev1.Secret, st *instanceStatus,
) {
	image := comp.Spec.Source.Config.Image
	release := inst.Spec.Release
	if release.Type == v1alpha1.ReleasePin && release.Config != nil {
		st.Digest = release.Config.Digest
		st.Image = image + "@" + release.Config.Digest
		st.source(true, v1alpha1.ReasonResolved, "pinned")
		return
	}

	tag := comp.Spec.Source.Config.Tag
	if release.Config != nil && release.Config.Tag != "" {
		tag = release.Config.Tag
	}
	requested := inst.Annotations[v1alpha1.AnnotationResolveRequested]
	upToDate := strings.HasPrefix(inst.Status.Image, image+":"+tag+"@") &&
		inst.Status.ObservedGeneration == inst.Generation &&
		inst.Status.LastResolvedRequest == requested &&
		meta.IsStatusConditionTrue(inst.Status.Conditions, v1alpha1.ConditionSourceReady)
	if upToDate {
		return
	}

	digest, err := r.Resolver.Digest(ctx, image, tag, pullSecret)
	if err != nil {
		st.source(false, v1alpha1.ReasonResolveFailed, err.Error())
		return
	}
	st.Digest = digest
	st.Image = image + ":" + tag + "@" + digest
	st.LastResolvedRequest = requested
	st.source(true, v1alpha1.ReasonResolved, fmt.Sprintf("%s:%s resolved to %s", image, tag, digest))
}

func (r *InstanceReconciler) secretsBinder() secrets.Binder {
	if r.SecretsBinder != nil {
		return r.SecretsBinder
	}
	return &secrets.KubernetesBinder{Client: r.Client}
}

func secretErrorReason(err error) string {
	switch {
	case errors.Is(err, secrets.ErrKeyNotFound):
		return v1alpha1.ReasonSecretKeyNotFound
	case errors.Is(err, secrets.ErrAccessDenied):
		return v1alpha1.ReasonSecretAccessDenied
	case errors.Is(err, secrets.ErrAmbiguousKey):
		return v1alpha1.ReasonAmbiguousSecretKey
	default:
		return ""
	}
}

func instanceSecretTarget(inst *v1alpha1.Instance, project, envName string) secrets.Target {
	controller := true
	blockOwnerDeletion := true
	return secrets.Target{
		Namespace:   inst.Namespace,
		Project:     project,
		Environment: envName,
		Instance:    inst.Name,
		OwnerRef: metav1.OwnerReference{
			APIVersion:         v1alpha1.GroupVersion.String(),
			Kind:               "Instance",
			Name:               inst.Name,
			UID:                inst.UID,
			Controller:         &controller,
			BlockOwnerDeletion: &blockOwnerDeletion,
		},
	}
}

func (r *InstanceReconciler) matchingSharedStores(ctx context.Context, projectName, envName string) ([]string, error) {
	var project v1alpha1.Project
	if err := r.Get(ctx, client.ObjectKey{Name: projectName}, &project); err != nil {
		if apierrors.IsNotFound(err) {
			return nil, nil
		}
		return nil, err
	}
	var env v1alpha1.Environment
	if err := r.Get(ctx, client.ObjectKey{Namespace: projectName, Name: envName}, &env); err != nil {
		if apierrors.IsNotFound(err) {
			return nil, nil
		}
		return nil, err
	}
	var stores v1alpha1.SecretStoreList
	if err := r.List(ctx, &stores); err != nil {
		return nil, err
	}
	matched := make([]string, 0)
	for i := range stores.Items {
		st := &stores.Items[i]
		if !st.DeletionTimestamp.IsZero() || st.Spec.Provider != secrets.ProviderKubernetes {
			continue
		}
		if toSpecSecretStoreAccess(st.Spec.Access).MatchesEnvironment(project.Name, project.Labels, env.Labels) {
			matched = append(matched, st.Name)
		}
	}
	slices.Sort(matched)
	return matched, nil
}

// containerEnv resolves the merged env and binds scoped secrets via SecretsBinder.
// waiting is set when a componentRef, ${{ <component>.<OUTPUT> }}, or secretRef
// cannot be resolved yet.
func (r *InstanceReconciler) containerEnv(ctx context.Context, inst *v1alpha1.Instance, comp *v1alpha1.Component, project, envName string) (
	vars []*corev1ac.EnvVarApplyConfiguration, att secrets.PodAttachment, waitReason string, waiting string, err error,
) {
	merged := mergeEnv(comp.Spec.Env, inst.Spec.Env)
	target := instanceSecretTarget(inst, project, envName)
	sharedStores, err := r.matchingSharedStores(ctx, project, envName)
	if err != nil {
		return nil, secrets.PodAttachment{}, "", "", err
	}
	bindings, err := secrets.ResolveBindings(ctx, r.Client, target, merged, sharedStores...)
	if err != nil {
		if reason := secretErrorReason(err); reason != "" {
			return nil, secrets.PodAttachment{}, reason, err.Error(), nil
		}
		return nil, secrets.PodAttachment{}, "", "", err
	}
	att, err = r.secretsBinder().Bind(ctx, secrets.DefaultStoreConfig(), target, bindings)
	if err != nil {
		return nil, secrets.PodAttachment{}, "", "", err
	}
	secretEnvByName := make(map[string]*corev1ac.EnvVarApplyConfiguration, len(att.Env))
	for _, ev := range att.Env {
		if ev.Name != nil {
			secretEnvByName[*ev.Name] = ev
		}
	}
	emitted := make(map[string]struct{}, len(merged))

	for _, v := range merged {
		ev := corev1ac.EnvVar().WithName(v.Name)
		switch {
		case v.Value != nil:
			if m := exactVarRefPattern.FindStringSubmatch(*v.Value); m != nil {
				out, err := r.lookupComponentOutput(ctx, inst.Namespace, m[1], m[2])
				if err != nil {
					return nil, secrets.PodAttachment{}, "", "", err
				}
				if !out.found {
					return nil, secrets.PodAttachment{}, "", fmt.Sprintf("waiting for output %s of component %q for %s", m[2], m[1], v.Name), nil
				}
				if out.sensitive {
					ev.WithValueFrom(corev1ac.EnvVarSource().WithSecretKeyRef(
						corev1ac.SecretKeySelector().WithName(out.secretName).WithKey(out.secretKey)))
				} else {
					ev.WithValue(out.value)
				}
			} else {
				resolved, waitMsg, err := r.resolveStringRefs(ctx, inst.Namespace, *v.Value)
				if err != nil {
					return nil, secrets.PodAttachment{}, "", "", err
				}
				if waitMsg != "" {
					return nil, secrets.PodAttachment{}, "", fmt.Sprintf("%s for %s", waitMsg, v.Name), nil
				}
				ev.WithValue(resolved)
			}
		case v.ValueFrom != nil && v.ValueFrom.SecretRef != nil:
			if bound, ok := secretEnvByName[v.Name]; ok {
				ev = bound
			} else {
				continue
			}
		case v.ValueFrom != nil && v.ValueFrom.ComponentRef != nil:
			ref := v.ValueFrom.ComponentRef
			out, err := r.lookupComponentOutput(ctx, inst.Namespace, ref.Name, string(ref.Output))
			if err != nil {
				return nil, secrets.PodAttachment{}, "", "", err
			}
			if !out.found {
				return nil, secrets.PodAttachment{}, "", fmt.Sprintf("waiting for output %s of component %q for %s", ref.Output, ref.Name, v.Name), nil
			}
			if out.sensitive {
				ev.WithValueFrom(corev1ac.EnvVarSource().WithSecretKeyRef(
					corev1ac.SecretKeySelector().WithName(out.secretName).WithKey(out.secretKey)))
			} else {
				ev.WithValue(out.value)
			}
		default:
			continue
		}
		vars = append(vars, ev)
		emitted[v.Name] = struct{}{}
	}
	// Append auto-injected Instance-scoped secret bindings that were not explicitly declared.
	for _, ev := range att.Env {
		if ev.Name == nil {
			continue
		}
		if _, already := emitted[*ev.Name]; already {
			continue
		}
		vars = append(vars, ev)
	}
	return vars, att, "", "", nil
}

// variablesHash hashes the Environment's variables Secret, so pods roll
// when variables change.
func (r *InstanceReconciler) variablesHash(ctx context.Context, namespace string) (string, error) {
	var s corev1.Secret
	err := r.Get(ctx, client.ObjectKey{Namespace: namespace, Name: v1alpha1.EnvironmentVariablesSecret}, &s)
	if apierrors.IsNotFound(err) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	return hashData(s.Data), nil
}

func (r *InstanceReconciler) apply(ctx context.Context, obj runtime.ApplyConfiguration) error {
	return r.Apply(ctx, obj, client.FieldOwner(v1alpha1.FieldManager), client.ForceOwnership)
}

// route serves the instance's domains through an HTTPRoute on the operator's
// Gateway, or removes the route when there are no domains. It sets w.scheme
// and returns a reason and message when the domains cannot be served.
func (r *InstanceReconciler) route(ctx context.Context, w *appWorkload) (reason, message string, err error) {
	inst := w.instance
	if len(inst.Spec.Domains) == 0 {
		if !r.gatewayAPI {
			return "", "", nil
		}
		var route gatewayv1.HTTPRoute
		if err := r.Get(ctx, client.ObjectKeyFromObject(inst), &route); err != nil {
			return "", "", client.IgnoreNotFound(err)
		}
		if !metav1.IsControlledBy(&route, inst) {
			return "", "", nil
		}
		return "", "", client.IgnoreNotFound(r.Delete(ctx, &route))
	}

	if !r.gatewayAPI {
		return v1alpha1.ReasonGatewayNotConfigured, "domains need the Gateway API CRDs installed in the cluster", nil
	}
	if r.Gateway.Name == "" {
		return v1alpha1.ReasonGatewayNotConfigured, "domains need the operator's --gateway flag", nil
	}

	var gw gatewayv1.Gateway
	err = r.Get(ctx, client.ObjectKey{Namespace: r.Gateway.Namespace, Name: r.Gateway.Name}, &gw)
	if client.IgnoreNotFound(err) != nil {
		return "", "", err
	}
	gatewayFound := err == nil
	if gatewayFound {
		w.scheme = schemeFor(&gw, r.Gateway.Listener, inst.Spec.Domains[0])
	}
	if err := r.apply(ctx, w.httpRoute(r.Gateway)); err != nil {
		return "", "", fmt.Errorf("apply httproute: %w", err)
	}
	if !gatewayFound {
		return v1alpha1.ReasonGatewayNotFound, fmt.Sprintf("gateway %s does not exist", r.Gateway), nil
	}

	var route gatewayv1.HTTPRoute
	if err := r.Get(ctx, client.ObjectKeyFromObject(inst), &route); client.IgnoreNotFound(err) != nil {
		return "", "", err
	}
	if msg := routeRejection(&route, r.Gateway); msg != "" {
		return v1alpha1.ReasonRouteNotAccepted, fmt.Sprintf("gateway %s rejected the route: %s", r.Gateway, msg), nil
	}
	return "", "", nil
}

// availability reports whether the Deployment runs the desired replicas of
// the current template.
func availability(d *appsv1.Deployment, replicas int32, imageChanged bool) (bool, string, string) {
	if d.Name == "" || imageChanged {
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

// SetupWithManager registers the reconciler.
func (r *InstanceReconciler) SetupWithManager(mgr ctrl.Manager) error {
	b := ctrl.NewControllerManagedBy(mgr).
		For(&v1alpha1.Instance{}).
		Owns(&appsv1.Deployment{}).
		Owns(&appsv1.StatefulSet{}).
		Owns(&corev1.Service{}).
		Owns(&corev1.Secret{}).
		Owns(&corev1.ConfigMap{}).
		Owns(&corev1.PersistentVolumeClaim{}).
		Owns(&rbacv1.Role{}).
		Owns(&rbacv1.RoleBinding{})
	if r.gatewayAPI {
		// Gateway changes can change URLs and whether routes are accepted.
		b = b.Owns(&gatewayv1.HTTPRoute{}).
			Watches(&gatewayv1.Gateway{}, handler.EnqueueRequestsFromMapFunc(
				func(ctx context.Context, obj client.Object) []reconcile.Request {
					if obj.GetNamespace() != r.Gateway.Namespace || obj.GetName() != r.Gateway.Name {
						return nil
					}
					var list v1alpha1.InstanceList
					if err := r.List(ctx, &list); err != nil {
						ctrl.LoggerFrom(ctx).Error(err, "list instances")
						return nil
					}
					return requests(slices.DeleteFunc(list.Items, func(inst v1alpha1.Instance) bool {
						return len(inst.Spec.Domains) == 0
					}))
				}))
	}
	return b.
		// Component changes reach all its instances.
		Watches(&v1alpha1.Component{}, handler.EnqueueRequestsFromMapFunc(
			func(ctx context.Context, obj client.Object) []reconcile.Request {
				instances, err := InstancesOf(ctx, r, obj.GetNamespace(), obj.GetName())
				if err != nil {
					ctrl.LoggerFrom(ctx).Error(err, "list instances", "project", obj.GetNamespace(), "component", obj.GetName())
					return nil
				}
				return requests(instances)
			})).
		// A new Environment unblocks instances already in its namespace.
		Watches(&v1alpha1.Environment{}, handler.EnqueueRequestsFromMapFunc(
			func(ctx context.Context, obj client.Object) []reconcile.Request {
				return r.namespaceInstances(ctx, v1alpha1.EnvironmentNamespace(obj.GetNamespace(), obj.GetName()))
			})).
		// Namespace labels tell an instance which Environment it belongs to.
		Watches(&corev1.Namespace{}, handler.EnqueueRequestsFromMapFunc(
			func(ctx context.Context, obj client.Object) []reconcile.Request {
				if _, ok := environmentForNamespace(obj.(*corev1.Namespace)); !ok {
					return nil
				}
				return r.namespaceInstances(ctx, obj.GetName())
			})).
		// Outputs of one instance feed componentRefs of the others in its
		// namespace, and variables changes roll every instance.
		Watches(&v1alpha1.Instance{}, handler.EnqueueRequestsFromMapFunc(
			func(ctx context.Context, obj client.Object) []reconcile.Request {
				return r.namespaceInstances(ctx, obj.GetNamespace())
			})).
		Watches(&corev1.Secret{}, handler.EnqueueRequestsFromMapFunc(
			func(ctx context.Context, obj client.Object) []reconcile.Request {
				name := obj.GetName()
				if strings.HasPrefix(name, v1alpha1.InstanceSecretsPrefix) && strings.HasSuffix(name, v1alpha1.InstanceSecretsSuffix) {
					instName := strings.TrimSuffix(strings.TrimPrefix(name, v1alpha1.InstanceSecretsPrefix), v1alpha1.InstanceSecretsSuffix)
					if instName != "" {
						return []reconcile.Request{{NamespacedName: client.ObjectKey{
							Namespace: obj.GetNamespace(),
							Name:      instName,
						}}}
					}
				}
				isStoreMirror := obj.GetLabels()[v1alpha1.LabelEnvironment] != "" &&
					strings.HasPrefix(name, v1alpha1.StoreSecretsPrefix) &&
					strings.HasSuffix(name, v1alpha1.StoreSecretsSuffix)
				if name != v1alpha1.EnvironmentVariablesSecret &&
					name != v1alpha1.EnvironmentSecretsSecret &&
					name != v1alpha1.ProjectSecretsSecret &&
					!isStoreMirror &&
					!strings.HasSuffix(name, v1alpha1.OutputsSecretSuffix) {
					return nil
				}
				return r.namespaceInstances(ctx, obj.GetNamespace())
			})).
		Watches(&v1alpha1.SecretStore{}, handler.EnqueueRequestsFromMapFunc(
			func(ctx context.Context, _ client.Object) []reconcile.Request {
				var list v1alpha1.InstanceList
				if err := r.List(ctx, &list); err != nil {
					ctrl.LoggerFrom(ctx).Error(err, "list instances for secret store update")
					return nil
				}
				return requests(list.Items)
			})).
		Watches(&corev1.Pod{}, handler.EnqueueRequestsFromMapFunc(
			func(_ context.Context, obj client.Object) []reconcile.Request {
				instName := obj.GetLabels()[v1alpha1.LabelInstance]
				if instName == "" {
					instName = obj.GetLabels()[v1alpha1.LabelComponent]
				}
				if instName == "" {
					return nil
				}
				return []reconcile.Request{{NamespacedName: client.ObjectKey{
					Namespace: obj.GetNamespace(),
					Name:      instName,
				}}}
			})).
		Watches(&v1alpha1.Plugin{}, handler.EnqueueRequestsFromMapFunc(
			func(ctx context.Context, obj client.Object) []reconcile.Request {
				return enqueueInstancesForPlugin(ctx, r, obj.GetName())
			})).
		Complete(r)
}

func (r *InstanceReconciler) namespaceInstances(ctx context.Context, namespace string) []reconcile.Request {
	var list v1alpha1.InstanceList
	if err := r.List(ctx, &list, client.InNamespace(namespace)); err != nil {
		ctrl.LoggerFrom(ctx).Error(err, "list instances", "namespace", namespace)
		return nil
	}
	return requests(list.Items)
}

func requests(instances []v1alpha1.Instance) []reconcile.Request {
	reqs := make([]reconcile.Request, 0, len(instances))
	for _, inst := range instances {
		reqs = append(reqs, reconcile.Request{NamespacedName: client.ObjectKeyFromObject(&inst)})
	}
	return reqs
}
