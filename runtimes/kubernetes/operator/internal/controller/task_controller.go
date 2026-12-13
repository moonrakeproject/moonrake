package controller

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"slices"
	"strings"

	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/utils/ptr"
	ctrl "sigs.k8s.io/controller-runtime"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/controller/controllerutil"

	"github.com/moonrakeproject/moonrake/runtimes/kubernetes/operator/internal/workload"
	v1alpha1 "github.com/moonrakeproject/moonrake/state/crd/api/v1alpha1"
)

const (
	defaultTaskTTLSeconds int32 = 86400
	defaultTaskBackoff    int32 = 1
)

// TaskReconciler reconciles Task resources into hardened one-shot batch/v1 Jobs
// in the Task's Environment namespace.
type TaskReconciler struct {
	client.Client
}

// +kubebuilder:rbac:groups=moonrake.io,resources=tasks,verbs=get;list;watch;update;patch
// +kubebuilder:rbac:groups=moonrake.io,resources=tasks/status,verbs=get;update;patch
// +kubebuilder:rbac:groups=batch,resources=jobs,verbs=get;list;watch;create;update;patch;delete

// Reconcile creates the Task's hardened Job if needed and mirrors Job progress
// onto Task.status.
func (r *TaskReconciler) Reconcile(ctx context.Context, req ctrl.Request) (ctrl.Result, error) {
	var task v1alpha1.Task
	if err := r.Get(ctx, req.NamespacedName, &task); err != nil {
		return ctrl.Result{}, client.IgnoreNotFound(err)
	}
	if !task.DeletionTimestamp.IsZero() {
		return ctrl.Result{}, nil
	}

	status := task.Status.DeepCopy()
	status.ObservedGeneration = task.Generation
	err := r.reconcile(ctx, &task, status)
	return ctrl.Result{}, errors.Join(err, applyStatus(ctx, r, &task, status))
}

func (r *TaskReconciler) reconcile(ctx context.Context, task *v1alpha1.Task, status *v1alpha1.TaskStatus) error {
	jobKey := client.ObjectKey{Namespace: task.Namespace, Name: task.Name}
	var job batchv1.Job
	err := r.Get(ctx, jobKey, &job)
	switch {
	case apierrors.IsNotFound(err):
		desired, buildErr := r.buildJob(task)
		if buildErr != nil {
			return buildErr
		}
		if createErr := r.Create(ctx, desired); createErr != nil {
			if apierrors.IsAlreadyExists(createErr) {
				if getErr := r.Get(ctx, jobKey, &job); getErr != nil {
					return getErr
				}
			} else {
				return fmt.Errorf("create task job %s: %w", jobKey, createErr)
			}
		} else {
			job = *desired
		}
	case err != nil:
		return fmt.Errorf("get task job %s: %w", jobKey, err)
	case !metav1.IsControlledBy(&job, task):
		status.Phase = v1alpha1.TaskPhaseFailed
		status.Message = fmt.Sprintf("job %s/%s exists and is not owned by task %q", task.Namespace, task.Name, task.Name)
		return nil
	}

	status.JobName = job.Name
	status.StartedAt = job.Status.StartTime
	status.CompletedAt = job.Status.CompletionTime
	status.Active = job.Status.Active
	status.Succeeded = job.Status.Succeeded
	status.Failed = job.Status.Failed
	status.Phase, status.Message = taskPhaseFromJob(&job)
	return nil
}

func (r *TaskReconciler) buildJob(task *v1alpha1.Task) (*batchv1.Job, error) {
	labels := map[string]string{}
	for k, v := range task.Spec.Labels {
		if strings.HasPrefix(k, "moonrake.io/") || k == v1alpha1.LabelManagedBy {
			continue
		}
		labels[k] = v
	}
	labels[v1alpha1.LabelManagedBy] = v1alpha1.ManagedByValue
	labels[v1alpha1.LabelComponent] = task.Spec.Component
	labels[v1alpha1.LabelPlugin] = task.Spec.Plugin

	ttl := defaultTaskTTLSeconds
	if task.Spec.TTLSecondsAfterFinished != nil {
		ttl = *task.Spec.TTLSecondsAfterFinished
	}

	env := buildTaskEnv(task.Spec.Component, task.Spec.Env, task.Spec.SecretEnv)

	job := &batchv1.Job{
		ObjectMeta: metav1.ObjectMeta{
			Name:      task.Name,
			Namespace: task.Namespace,
			Labels:    maps.Clone(labels),
		},
		Spec: batchv1.JobSpec{
			BackoffLimit:            ptr.To(defaultTaskBackoff),
			TTLSecondsAfterFinished: ptr.To(ttl),
			Template: corev1.PodTemplateSpec{
				ObjectMeta: metav1.ObjectMeta{
					Labels: maps.Clone(labels),
				},
				Spec: corev1.PodSpec{
					RestartPolicy:                corev1.RestartPolicyNever,
					AutomountServiceAccountToken: ptr.To(false),
					SecurityContext: &corev1.PodSecurityContext{
						SeccompProfile: &corev1.SeccompProfile{
							Type: corev1.SeccompProfileTypeRuntimeDefault,
						},
					},
					Containers: []corev1.Container{
						{
							Name:    "task",
							Image:   task.Spec.Image,
							Command: slices.Clone(task.Spec.Command),
							Args:    slices.Clone(task.Spec.Args),
							Env:     env,
							SecurityContext: &corev1.SecurityContext{
								AllowPrivilegeEscalation: ptr.To(false),
							},
						},
					},
				},
			},
		},
	}

	if err := controllerutil.SetControllerReference(task, job, r.Scheme()); err != nil {
		return nil, fmt.Errorf("set owner reference on task job %s/%s: %w", task.Namespace, task.Name, err)
	}
	return job, nil
}

// buildTaskEnv builds deterministic container env vars where SecretEnv entries
// resolve strictly from <component>-secrets (default) or <component>-outputs
// (when prefixed with "outputs:") — never arbitrary Secrets.
func buildTaskEnv(component string, plainEnv, secretEnv map[string]string) []corev1.EnvVar {
	secretsSecretName := workload.SecretsSecretName(component)
	outputsSecretName := workload.OutputsSecretName(component)
	var out []corev1.EnvVar

	plainKeys := make([]string, 0, len(plainEnv))
	for k := range plainEnv {
		if _, overridden := secretEnv[k]; overridden {
			continue
		}
		plainKeys = append(plainKeys, k)
	}
	slices.Sort(plainKeys)
	for _, k := range plainKeys {
		out = append(out, corev1.EnvVar{
			Name:  k,
			Value: plainEnv[k],
		})
	}

	secretKeys := make([]string, 0, len(secretEnv))
	for k := range secretEnv {
		secretKeys = append(secretKeys, k)
	}
	slices.Sort(secretKeys)
	for _, k := range secretKeys {
		targetSecret := secretsSecretName
		key := secretEnv[k]
		if outKey, ok := strings.CutPrefix(key, "outputs:"); ok && outKey != "" {
			targetSecret = outputsSecretName
			key = outKey
		}
		out = append(out, corev1.EnvVar{
			Name: k,
			ValueFrom: &corev1.EnvVarSource{
				SecretKeyRef: &corev1.SecretKeySelector{
					LocalObjectReference: corev1.LocalObjectReference{
						Name: targetSecret,
					},
					Key: key,
				},
			},
		})
	}
	return out
}

func taskPhaseFromJob(job *batchv1.Job) (v1alpha1.TaskPhase, string) {
	for _, cond := range job.Status.Conditions {
		if cond.Status != corev1.ConditionTrue {
			continue
		}
		switch cond.Type {
		case batchv1.JobComplete:
			return v1alpha1.TaskPhaseSucceeded, cond.Message
		case batchv1.JobFailed:
			return v1alpha1.TaskPhaseFailed, cond.Message
		}
	}
	if job.Status.Succeeded > 0 {
		return v1alpha1.TaskPhaseSucceeded, ""
	}
	if job.Status.Active > 0 || job.Status.StartTime != nil {
		return v1alpha1.TaskPhaseRunning, ""
	}
	return v1alpha1.TaskPhasePending, ""
}

// SetupWithManager registers the TaskReconciler and watches owned Jobs.
func (r *TaskReconciler) SetupWithManager(mgr ctrl.Manager) error {
	return ctrl.NewControllerManagedBy(mgr).
		For(&v1alpha1.Task{}).
		Owns(&batchv1.Job{}).
		Complete(r)
}
