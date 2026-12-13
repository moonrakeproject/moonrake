package controller_test

import (
	"fmt"
	"slices"
	"testing"

	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/utils/ptr"
	"sigs.k8s.io/controller-runtime/pkg/client"

	v1alpha1 "github.com/moonrakeproject/moonrake/state/crd/api/v1alpha1"
)

func TestTaskReconcilerCreatesHardenedJobAndMirrorsStatus(t *testing.T) {
	ctx := t.Context()
	newProject(t, "tskproj", "staging")

	task := &v1alpha1.Task{
		ObjectMeta: metav1.ObjectMeta{
			Namespace: "tskproj-staging",
			Name:      "pg-backup-1",
		},
		Spec: v1alpha1.TaskSpec{
			Component: "postgres",
			Plugin:    "postgres",
			Image:     "postgres:16-alpine",
			Command:   []string{"pg_dump"},
			Args:      []string{"-Fc", "-h", "postgres.tskproj-staging.svc"},
			Env: map[string]string{
				"PGUSER":     "postgres",
				"PGPASSWORD": "should-be-overridden-by-secret-env",
			},
			SecretEnv: map[string]string{
				"PGPASSWORD": "password",
			},
			Labels: map[string]string{
				"format":                "custom",
				v1alpha1.LabelPlugin:    "spoofed-plugin",
				v1alpha1.LabelManagedBy: "spoofed-manager",
			},
		},
	}
	create(t, task)

	// Verify hardened batch/v1 Job is created and Task status starts Pending.
	var job batchv1.Job
	eventually(t, func() error {
		if err := k8s.Get(ctx, client.ObjectKey{Namespace: "tskproj-staging", Name: "pg-backup-1"}, &job); err != nil {
			return err
		}
		var cur v1alpha1.Task
		if err := k8s.Get(ctx, client.ObjectKeyFromObject(task), &cur); err != nil {
			return err
		}
		if cur.Status.JobName != "pg-backup-1" || cur.Status.Phase != v1alpha1.TaskPhasePending {
			return fmt.Errorf("task status = %+v", cur.Status)
		}
		return nil
	})

	if !metav1.IsControlledBy(&job, task) {
		t.Fatalf("job not owned by task: %+v", job.OwnerReferences)
	}
	if ptr.Deref(job.Spec.BackoffLimit, -1) != 1 {
		t.Fatalf("backoffLimit = %v, want 1", job.Spec.BackoffLimit)
	}
	if ptr.Deref(job.Spec.TTLSecondsAfterFinished, -1) != 86400 {
		t.Fatalf("ttlSecondsAfterFinished = %v, want 86400", job.Spec.TTLSecondsAfterFinished)
	}
	podSpec := job.Spec.Template.Spec
	if podSpec.RestartPolicy != corev1.RestartPolicyNever {
		t.Fatalf("restartPolicy = %q, want Never", podSpec.RestartPolicy)
	}
	if ptr.Deref(podSpec.AutomountServiceAccountToken, true) {
		t.Fatalf("expected AutomountServiceAccountToken=false, got %v", podSpec.AutomountServiceAccountToken)
	}

	// Verify moonrake.io/* labels cannot be spoofed by task.Spec.Labels while custom labels pass through.
	if job.Labels[v1alpha1.LabelPlugin] != "postgres" ||
		job.Labels[v1alpha1.LabelComponent] != "postgres" ||
		job.Labels[v1alpha1.LabelManagedBy] != v1alpha1.ManagedByValue ||
		job.Labels["format"] != "custom" {
		t.Fatalf("unexpected job labels: %v", job.Labels)
	}

	if len(podSpec.Containers) != 1 {
		t.Fatalf("expected 1 container, got %d", len(podSpec.Containers))
	}
	c := podSpec.Containers[0]
	if c.Image != "postgres:16-alpine" ||
		!slices.Equal(c.Command, []string{"pg_dump"}) ||
		!slices.Equal(c.Args, []string{"-Fc", "-h", "postgres.tskproj-staging.svc"}) {
		t.Fatalf("unexpected container spec: image=%q cmd=%v args=%v", c.Image, c.Command, c.Args)
	}

	envByName := map[string]corev1.EnvVar{}
	for _, ev := range c.Env {
		envByName[ev.Name] = ev
	}
	if envByName["PGUSER"].Value != "postgres" {
		t.Fatalf("PGUSER = %+v", envByName["PGUSER"])
	}
	pwEnv := envByName["PGPASSWORD"]
	if pwEnv.Value != "" || pwEnv.ValueFrom == nil || pwEnv.ValueFrom.SecretKeyRef == nil ||
		pwEnv.ValueFrom.SecretKeyRef.Name != "postgres-secrets" ||
		pwEnv.ValueFrom.SecretKeyRef.Key != "password" {
		t.Fatalf("PGPASSWORD must mount strictly from postgres-secrets/password, got %+v", pwEnv)
	}

	// Transition Job status -> Running -> Succeeded and verify Task.status mirrors it.
	now := metav1.Now()
	job.Status.StartTime = &now
	job.Status.Active = 1
	if err := k8s.Status().Update(ctx, &job); err != nil {
		t.Fatalf("update job running status: %v", err)
	}
	eventually(t, func() error {
		var cur v1alpha1.Task
		if err := k8s.Get(ctx, client.ObjectKeyFromObject(task), &cur); err != nil {
			return err
		}
		if cur.Status.Phase != v1alpha1.TaskPhaseRunning || cur.Status.Active != 1 || cur.Status.StartedAt == nil {
			return fmt.Errorf("want Running active=1, got %+v", cur.Status)
		}
		return nil
	})

	if err := k8s.Get(ctx, client.ObjectKeyFromObject(&job), &job); err != nil {
		t.Fatal(err)
	}
	done := metav1.Now()
	job.Status.Active = 0
	job.Status.Succeeded = 1
	job.Status.CompletionTime = &done
	job.Status.Conditions = []batchv1.JobCondition{
		{
			Type:   batchv1.JobSuccessCriteriaMet,
			Status: corev1.ConditionTrue,
		},
		{
			Type:    batchv1.JobComplete,
			Status:  corev1.ConditionTrue,
			Message: "backup completed",
		},
	}
	if err := k8s.Status().Update(ctx, &job); err != nil {
		t.Fatalf("update job succeeded status: %v", err)
	}
	eventually(t, func() error {
		var cur v1alpha1.Task
		if err := k8s.Get(ctx, client.ObjectKeyFromObject(task), &cur); err != nil {
			return err
		}
		if cur.Status.Phase != v1alpha1.TaskPhaseSucceeded || cur.Status.Succeeded != 1 ||
			cur.Status.CompletedAt == nil || cur.Status.Message != "backup completed" {
			return fmt.Errorf("want Succeeded, got %+v", cur.Status)
		}
		return nil
	})

	// Also test a failing Task.
	failTask := &v1alpha1.Task{
		ObjectMeta: metav1.ObjectMeta{
			Namespace: "tskproj-staging",
			Name:      "pg-backup-fail",
		},
		Spec: v1alpha1.TaskSpec{
			Component:               "postgres",
			Plugin:                  "postgres",
			Image:                   "postgres:16-alpine",
			TTLSecondsAfterFinished: ptr.To[int32](3600),
		},
	}
	create(t, failTask)

	var failJob batchv1.Job
	eventually(t, func() error {
		return k8s.Get(ctx, client.ObjectKey{Namespace: "tskproj-staging", Name: "pg-backup-fail"}, &failJob)
	})
	if ptr.Deref(failJob.Spec.TTLSecondsAfterFinished, -1) != 3600 {
		t.Fatalf("custom ttl = %v, want 3600", failJob.Spec.TTLSecondsAfterFinished)
	}
	failStart := metav1.Now()
	failJob.Status.StartTime = &failStart
	failJob.Status.Failed = 1
	failJob.Status.Conditions = []batchv1.JobCondition{
		{
			Type:    batchv1.JobFailureTarget,
			Status:  corev1.ConditionTrue,
			Message: "BackoffLimitExceeded",
		},
		{
			Type:    batchv1.JobFailed,
			Status:  corev1.ConditionTrue,
			Message: "BackoffLimitExceeded",
		},
	}
	if err := k8s.Status().Update(ctx, &failJob); err != nil {
		t.Fatalf("update fail job status: %v", err)
	}
	eventually(t, func() error {
		var cur v1alpha1.Task
		if err := k8s.Get(ctx, client.ObjectKeyFromObject(failTask), &cur); err != nil {
			return err
		}
		if cur.Status.Phase != v1alpha1.TaskPhaseFailed || cur.Status.Failed != 1 || cur.Status.Message != "BackoffLimitExceeded" {
			return fmt.Errorf("want Failed, got %+v", cur.Status)
		}
		return nil
	})
}

func TestTaskReconcilerOutputsSecretEnv(t *testing.T) {
	ctx := t.Context()
	newProject(t, "tskout", "prod")

	task := &v1alpha1.Task{
		ObjectMeta: metav1.ObjectMeta{
			Namespace: "tskout-prod",
			Name:      "db-backup-outputs",
		},
		Spec: v1alpha1.TaskSpec{
			Component: "primary-db",
			Plugin:    "moonrake",
			Image:     "postgres:16-alpine",
			Command:   []string{"pg_dump"},
			SecretEnv: map[string]string{
				"PGPASSWORD":   "outputs:PGPASSWORD",
				"LEGACY_TOKEN": "token",
			},
		},
	}
	create(t, task)

	var job batchv1.Job
	eventually(t, func() error {
		return k8s.Get(ctx, client.ObjectKey{Namespace: "tskout-prod", Name: "db-backup-outputs"}, &job)
	})

	if len(job.Spec.Template.Spec.Containers) != 1 {
		t.Fatalf("expected 1 container, got %d", len(job.Spec.Template.Spec.Containers))
	}
	envByName := map[string]corev1.EnvVar{}
	for _, ev := range job.Spec.Template.Spec.Containers[0].Env {
		envByName[ev.Name] = ev
	}

	pgPw := envByName["PGPASSWORD"]
	if pgPw.ValueFrom == nil || pgPw.ValueFrom.SecretKeyRef == nil ||
		pgPw.ValueFrom.SecretKeyRef.Name != "primary-db-outputs" ||
		pgPw.ValueFrom.SecretKeyRef.Key != "PGPASSWORD" {
		t.Fatalf("PGPASSWORD must mount from primary-db-outputs/PGPASSWORD, got %+v", pgPw)
	}

	legacy := envByName["LEGACY_TOKEN"]
	if legacy.ValueFrom == nil || legacy.ValueFrom.SecretKeyRef == nil ||
		legacy.ValueFrom.SecretKeyRef.Name != "primary-db-secrets" ||
		legacy.ValueFrom.SecretKeyRef.Key != "token" {
		t.Fatalf("LEGACY_TOKEN must mount from primary-db-secrets/token, got %+v", legacy)
	}
}
