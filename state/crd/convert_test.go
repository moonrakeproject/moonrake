package crd_test

import (
	"encoding/json"
	"errors"
	"testing"
	"time"

	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
	"github.com/moonrakeproject/moonrake/state/crd"
)

func strPtr(s string) *string { return &s }
func i32Ptr(v int32) *int32   { return &v }
func boolPtr(v bool) *bool    { return &v }

func TestProjectConvertRoundTrip(t *testing.T) {
	t.Parallel()
	now := time.Now().UTC().Truncate(time.Second)
	in := spec.Project{
		Name:            "acme",
		Labels:          map[string]string{"team": "core"},
		Annotations:     map[string]string{"note": "hello"},
		Generation:      3,
		ResourceVersion: "42",
		CreatedAt:       now,
		Spec: spec.ProjectSpec{
			DisplayName: "Acme Corp",
			Variables:   []spec.EnvVar{{Name: "ENV", Value: strPtr("prod")}},
		},
		Status: spec.ProjectStatus{
			Namespace:          "acme",
			Phase:              spec.ProjectActive,
			Environments:       []string{"production", "staging"},
			ObservedGeneration: 3,
			Conditions: []spec.Condition{{
				Type:               spec.ConditionReady,
				Status:             spec.ConditionTrue,
				Reason:             "Reconciled",
				Message:            "ready",
				ObservedGeneration: 3,
				LastTransitionTime: now,
			}},
		},
	}

	got := crd.ProjectFromCRD(crd.ProjectToCRD(in))
	if got.Name != in.Name || got.Spec.DisplayName != in.Spec.DisplayName || got.Status.Phase != in.Status.Phase {
		t.Fatalf("round-trip mismatch: got %+v, want %+v", got, in)
	}
	if len(got.Spec.Variables) != 1 || *got.Spec.Variables[0].Value != "prod" {
		t.Fatalf("variables mismatch: %+v", got.Spec.Variables)
	}
	if len(got.Status.Conditions) != 1 || got.Status.Conditions[0].Reason != "Reconciled" {
		t.Fatalf("conditions mismatch: %+v", got.Status.Conditions)
	}
}

func TestEnvironmentConvertRoundTrip(t *testing.T) {
	t.Parallel()
	in := spec.Environment{
		Name:    "staging",
		Project: "acme",
		Spec: spec.EnvironmentSpec{
			DisplayName: "Staging",
			Variables:   []spec.EnvVar{{Name: "LOG_LEVEL", Value: strPtr("debug")}},
		},
		Status: spec.EnvironmentStatus{
			Namespace: "acme-staging",
			Phase:     spec.EnvironmentActive,
		},
	}

	obj := crd.EnvironmentToCRD(in)
	if obj.Namespace != "acme" {
		t.Fatalf("namespace = %q, want acme", obj.Namespace)
	}
	got := crd.EnvironmentFromCRD(obj)
	if got.Project != "acme" || got.Name != "staging" || got.Status.Namespace != "acme-staging" {
		t.Fatalf("round-trip mismatch: %+v", got)
	}
}

func TestComponentConvertRoundTrip(t *testing.T) {
	t.Parallel()

	legacy := spec.Component{
		Name:    "api",
		Project: "acme",
		Spec: spec.ComponentSpec{
			DisplayName: "API",
			Source: &spec.Source{
				Type: spec.SourceGitHub,
				Config: spec.SourceConfig{
					Repo:       "acme/api",
					Image:      "ghcr.io/acme/api",
					Tag:        "main",
					PullSecret: &spec.PullSecretRef{Name: "ghcr", Scope: spec.RegistryScopeProject},
				},
				Trigger: &spec.Trigger{
					Type: spec.TriggerGitHubWebhook,
					Config: spec.TriggerConfig{
						Events:    []spec.WebhookEvent{spec.EventRegistryPackage},
						SecretRef: spec.SecretKeyRef{Name: "gh-hook", Key: "secret"},
					},
				},
			},
			Port:        8080,
			HealthCheck: &spec.HealthCheck{Path: "/healthz", Port: i32Ptr(8081)},
			Replicas:    i32Ptr(2),
			Resources:   &spec.Resources{CPU: "250m", Memory: "256Mi"},
			Env: []spec.EnvVar{
				{Name: "DB_HOST", ValueFrom: &spec.EnvVarSource{ComponentRef: &spec.ComponentRef{Name: "db", Output: spec.OutputHost}}},
				{Name: "API_KEY", ValueFrom: &spec.EnvVarSource{SecretRef: &spec.SecretKeyRef{Name: "app-sec", Key: "key"}}},
			},
			Position: &spec.Position{X: 120.5, Y: 45.25},
		},
		Status: spec.ComponentStatus{Instances: []string{"staging"}},
	}

	obj, err := crd.ComponentToCRD(legacy)
	if err != nil {
		t.Fatalf("ComponentToCRD: %v", err)
	}
	if obj.Annotations[crd.AnnotationUIPosition] != "120.50,45.25" {
		t.Fatalf("ui position annotation = %q", obj.Annotations[crd.AnnotationUIPosition])
	}
	got := crd.ComponentFromCRD(obj)
	if got.Spec.Source == nil || got.Spec.Source.Trigger == nil || got.Spec.Source.Config.PullSecret.Name != "ghcr" {
		t.Fatalf("source round-trip failed: %+v", got.Spec.Source)
	}
	if got.Spec.Resources == nil || got.Spec.Resources.CPU != "250m" || got.Spec.Resources.Memory != "256Mi" {
		t.Fatalf("resources mismatch: %+v", got.Spec.Resources)
	}
	if got.Spec.Position == nil || got.Spec.Position.X != 120.5 || got.Spec.Position.Y != 45.25 {
		t.Fatalf("position mismatch: %+v", got.Spec.Position)
	}

	// Plugin-backed component should keep Source == nil.
	pluginComp := spec.Component{
		Name:    "db",
		Project: "acme",
		Spec: spec.ComponentSpec{
			Plugin:        "postgres",
			ComponentType: "database",
			SchemaVersion: 2,
			Settings:      json.RawMessage(`{"version":"16"}`),
		},
	}
	pObj, err := crd.ComponentToCRD(pluginComp)
	if err != nil {
		t.Fatalf("ComponentToCRD plugin: %v", err)
	}
	pGot := crd.ComponentFromCRD(pObj)
	if pGot.Spec.Source != nil {
		t.Fatalf("expected nil Source for plugin component, got %+v", pGot.Spec.Source)
	}
	if string(pGot.Spec.Settings) != `{"version":"16"}` {
		t.Fatalf("settings = %s", string(pGot.Spec.Settings))
	}

	// Invalid resource quantity must map to driver.ErrInvalid.
	bad := spec.Component{
		Name:    "bad",
		Project: "acme",
		Spec:    spec.ComponentSpec{Resources: &spec.Resources{CPU: "not-a-quantity"}},
	}
	if _, err := crd.ComponentToCRD(bad); !errors.Is(err, driver.ErrInvalid) {
		t.Fatalf("expected driver.ErrInvalid, got %v", err)
	}
}

func TestInstanceConvertRoundTrip(t *testing.T) {
	t.Parallel()
	now := time.Now().UTC().Truncate(time.Second)
	in := spec.Instance{
		Name:        "api",
		Project:     "acme",
		Environment: "staging",
		Spec: spec.InstanceSpec{
			Component:     "api",
			Release:       &spec.Release{Type: spec.ReleaseTrack, Config: &spec.ReleaseConfig{Tag: "main"}},
			SchemaVersion: 1,
			Settings:      json.RawMessage(`{"replicas":2}`),
			Replicas:      i32Ptr(2),
			Resources:     &spec.Resources{CPU: "500m", Memory: "512Mi"},
			Domains:       []string{"api.example.com"},
		},
		Status: spec.InstanceStatus{
			Phase:               spec.PhaseRunning,
			Digest:              "sha256:abc",
			Image:               "ghcr.io/acme/api:main@sha256:abc",
			URL:                 "https://api.example.com",
			ReadyReplicas:       2,
			LastDeployedAt:      &now,
			LastResolvedRequest: "delivery-1",
			Outputs:             &spec.Outputs{Host: "api.acme-staging.svc", Port: 8080},
			ComponentOutputs: map[string]spec.OutputValue{
				"host":     {Value: "db.local", Sensitive: false},
				"password": {Value: "should-not-leak", Sensitive: true},
			},
			Runtime: &spec.WorkloadStatus{
				Phase:             spec.PhaseRunning,
				Revision:          3,
				Image:             "ghcr.io/acme/api:main",
				DesiredReplicas:   2,
				ReadyReplicas:     2,
				AvailableReplicas: 2,
				UpdatedReplicas:   2,
				Replicas: []spec.ReplicaStatus{{
					Name:      "api-0",
					Phase:     "Running",
					Ready:     true,
					Restarts:  1,
					Image:     "ghcr.io/acme/api:main",
					StartedAt: &now,
				}},
			},
			Revisions: []spec.InstanceRevisionSummary{{
				Revision:  3,
				Image:     "ghcr.io/acme/api:main",
				Settings:  json.RawMessage(`{"replicas":2}`),
				CreatedAt: now,
			}},
		},
	}

	obj, err := crd.InstanceToCRD(in)
	if err != nil {
		t.Fatalf("InstanceToCRD: %v", err)
	}
	if obj.Namespace != "acme-staging" {
		t.Fatalf("namespace = %q, want acme-staging", obj.Namespace)
	}
	got := crd.InstanceFromCRD(obj, "", "")
	if got.Project != "acme" || got.Environment != "staging" {
		t.Fatalf("labels not restored: project=%q env=%q", got.Project, got.Environment)
	}
	if got.Status.ComponentOutputs["password"].Value != "" || !got.Status.ComponentOutputs["password"].Sensitive {
		t.Fatalf("sensitive output was not sanitized: %+v", got.Status.ComponentOutputs["password"])
	}
	if got.Status.Runtime == nil || len(got.Status.Runtime.Replicas) != 1 || got.Status.Runtime.Replicas[0].Name != "api-0" {
		t.Fatalf("runtime mismatch: %+v", got.Status.Runtime)
	}
	if len(got.Status.Revisions) != 1 || got.Status.Revisions[0].Revision != 3 {
		t.Fatalf("revisions mismatch: %+v", got.Status.Revisions)
	}
}

func TestPluginAndTaskConvertRoundTrip(t *testing.T) {
	t.Parallel()
	now := time.Now().UTC().Truncate(time.Second)

	plugin := spec.Plugin{
		Name: "postgres",
		Spec: spec.PluginSpec{
			Ref:                  "ghcr.io/moonrakeproject/plugin-postgres:1.0.0",
			PullSecretRef:        &spec.LocalObjectRef{Name: "ghcr"},
			Scope:                spec.PluginScope{Type: spec.PluginScopeProjects, Projects: []string{"acme"}},
			Enabled:              boolPtr(true),
			ApprovedCapabilities: []spec.PluginCapability{spec.PluginCapabilityComponentRead, spec.PluginCapabilityJobsRun},
		},
		Status: spec.PluginStatus{
			Phase:                spec.PluginPhaseReady,
			Version:              "1.0.0",
			BackendEndpoint:      "http://plugin.moonrake-plugin-postgres.svc:8080",
			ComponentTypes:       []spec.PluginComponentTypeSummary{{ID: "database", Outputs: []spec.PluginOutputSummary{{Name: "url", Sensitive: true}}}},
			Panels:               []spec.PluginPanelSummary{{ID: "sql", ComponentTypes: []string{"database"}}},
			Actions:              []spec.PluginActionSummary{{ID: "backup", Role: spec.PluginActionRoleDeployer, Mutating: true}},
			DeclaredCapabilities: []spec.PluginCapability{spec.PluginCapabilityJobsRun},
		},
	}
	gotPlugin := crd.PluginFromCRD(crd.PluginToCRD(plugin))
	if gotPlugin.Name != "postgres" || len(gotPlugin.Status.Actions) != 1 || gotPlugin.Status.Actions[0].Role != spec.PluginActionRoleDeployer {
		t.Fatalf("plugin mismatch: %+v", gotPlugin)
	}

	task := spec.Task{
		Name:        "backup-1",
		Project:     "acme",
		Environment: "staging",
		Spec: spec.TaskSpec{
			Component:               "db",
			Plugin:                  "postgres",
			Image:                   "postgres:16",
			Command:                 []string{"pg_dump"},
			Args:                    []string{"-Fc"},
			Env:                     map[string]string{"PGHOST": "db"},
			SecretEnv:               map[string]string{"PGPASSWORD": "password"},
			TTLSecondsAfterFinished: i32Ptr(3600),
		},
		Status: spec.TaskStatus{
			Phase:       spec.TaskPhaseSucceeded,
			JobName:     "mr-task-backup-1",
			StartedAt:   &now,
			CompletedAt: &now,
			Succeeded:   1,
		},
	}
	taskObj := crd.TaskToCRD(task)
	if taskObj.Namespace != "acme-staging" {
		t.Fatalf("task namespace = %q, want acme-staging", taskObj.Namespace)
	}
	gotTask := crd.TaskFromCRD(taskObj, "", "")
	if gotTask.Project != "acme" || gotTask.Environment != "staging" || gotTask.Status.Phase != spec.TaskPhaseSucceeded {
		t.Fatalf("task mismatch: %+v", gotTask)
	}

	// VarRef conversion helpers.
	vr := spec.VarRef{Component: "db", Output: "host"}
	if back := crd.ComponentRefToVarRef(crd.VarRefToComponentRef(vr)); back != vr {
		t.Fatalf("VarRef round-trip = %+v, want %+v", back, vr)
	}
}

func TestChangesetConvertRoundTrip(t *testing.T) {
	t.Parallel()
	created := time.Now().UTC().Add(-time.Minute).Truncate(time.Second)
	updated := time.Now().UTC().Truncate(time.Second)

	in := spec.Changeset{
		Name:            spec.PendingChangesetName,
		Project:         "acme",
		Environment:     "staging",
		ResourceVersion: "7",
		CreatedAt:       created,
		Changes: []spec.StagedChange{
			{
				Kind:      spec.StagedKindComponent,
				Name:      "api",
				Operation: spec.StagedChangeUpdate,
				Patch:     json.RawMessage(`{"port":9090}`),
				Actor:     "alice",
				UpdatedAt: created,
			},
			{
				Kind:      spec.StagedKindSecret,
				Name:      "app-secrets",
				Operation: spec.StagedChangeCreate,
				Patch:     json.RawMessage(`{"keys":["API_KEY"]}`),
				SecretRef: "changeset-pending-secrets",
				Actor:     "bob",
				UpdatedAt: updated,
			},
		},
	}

	obj := crd.ChangesetToCRD(in)
	if obj.Namespace != "acme-staging" || obj.Name != "pending" {
		t.Fatalf("unexpected object meta: %s/%s", obj.Namespace, obj.Name)
	}
	got := crd.ChangesetFromCRD(obj, "", "")
	if got.Project != "acme" || got.Environment != "staging" || got.Name != "pending" || got.ResourceVersion != "7" {
		t.Fatalf("round-trip metadata mismatch: %+v", got)
	}
	if !got.UpdatedAt.Equal(updated) {
		t.Fatalf("UpdatedAt = %v, want %v", got.UpdatedAt, updated)
	}
	if len(got.Changes) != 2 || string(got.Changes[0].Patch) != `{"port":9090}` || got.Changes[1].SecretRef != "changeset-pending-secrets" {
		t.Fatalf("round-trip changes mismatch: %+v", got.Changes)
	}
}
