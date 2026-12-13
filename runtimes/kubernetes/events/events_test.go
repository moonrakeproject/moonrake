package events

import (
	"context"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/apimachinery/pkg/watch"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"

	"github.com/moonrakeproject/moonrake/packages/core/spec"
)

func TestTranslateCategoriesAndSpotlightReasons(t *testing.T) {
	tests := []struct {
		name     string
		reason   string
		evType   string
		kind     string
		wantKind spec.EventKind
		wantCat  spec.EventCategory
		wantSev  spec.EventSeverity
	}{
		// Deploy
		{
			name:     "deploy started",
			reason:   "ReplicaSetUpdated",
			evType:   corev1.EventTypeNormal,
			kind:     "Deployment",
			wantKind: spec.EventDeployStarted,
			wantCat:  spec.EventCategoryDeploy,
			wantSev:  spec.EventSeverityInfo,
		},
		{
			name:     "deploy succeeded",
			reason:   "NewReplicaSetAvailable",
			evType:   corev1.EventTypeNormal,
			kind:     "Deployment",
			wantKind: spec.EventDeploySucceeded,
			wantCat:  spec.EventCategoryDeploy,
			wantSev:  spec.EventSeverityInfo,
		},
		{
			name:     "deploy failed",
			reason:   "FailedCreate",
			evType:   corev1.EventTypeWarning,
			kind:     "ReplicaSet",
			wantKind: spec.EventDeployFailed,
			wantCat:  spec.EventCategoryDeploy,
			wantSev:  spec.EventSeverityError,
		},
		{
			name:     "deploy rolled back",
			reason:   "DeploymentRollback",
			evType:   corev1.EventTypeNormal,
			kind:     "Deployment",
			wantKind: spec.EventDeployRolledBack,
			wantCat:  spec.EventCategoryDeploy,
			wantSev:  spec.EventSeverityInfo,
		},

		// Image
		{
			name:     "image pulling",
			reason:   "Pulling",
			evType:   corev1.EventTypeNormal,
			kind:     "Pod",
			wantKind: spec.EventImagePulling,
			wantCat:  spec.EventCategoryImage,
			wantSev:  spec.EventSeverityInfo,
		},
		{
			name:     "image pulled",
			reason:   "Pulled",
			evType:   corev1.EventTypeNormal,
			kind:     "Pod",
			wantKind: spec.EventImagePulled,
			wantCat:  spec.EventCategoryImage,
			wantSev:  spec.EventSeverityInfo,
		},
		{
			name:     "image pull backoff",
			reason:   "ImagePullBackOff",
			evType:   corev1.EventTypeWarning,
			kind:     "Pod",
			wantKind: spec.EventImagePullFailed,
			wantCat:  spec.EventCategoryImage,
			wantSev:  spec.EventSeverityError,
		},
		{
			name:     "err image pull",
			reason:   "ErrImagePull",
			evType:   corev1.EventTypeWarning,
			kind:     "Pod",
			wantKind: spec.EventImagePullFailed,
			wantCat:  spec.EventCategoryImage,
			wantSev:  spec.EventSeverityError,
		},

		// Replica
		{
			name:     "replica created",
			reason:   "Created",
			evType:   corev1.EventTypeNormal,
			kind:     "Pod",
			wantKind: spec.EventReplicaCreated,
			wantCat:  spec.EventCategoryReplica,
			wantSev:  spec.EventSeverityInfo,
		},
		{
			name:     "replica started",
			reason:   "Started",
			evType:   corev1.EventTypeNormal,
			kind:     "Pod",
			wantKind: spec.EventReplicaStarted,
			wantCat:  spec.EventCategoryReplica,
			wantSev:  spec.EventSeverityInfo,
		},
		{
			name:     "replica OOMKilled",
			reason:   "OOMKilled",
			evType:   corev1.EventTypeWarning,
			kind:     "Pod",
			wantKind: spec.EventReplicaOOMKilled,
			wantCat:  spec.EventCategoryReplica,
			wantSev:  spec.EventSeverityError,
		},
		{
			name:     "replica OOMKilling",
			reason:   "OOMKilling",
			evType:   corev1.EventTypeWarning,
			kind:     "Pod",
			wantKind: spec.EventReplicaOOMKilled,
			wantCat:  spec.EventCategoryReplica,
			wantSev:  spec.EventSeverityError,
		},
		{
			name:     "replica backoff restarting",
			reason:   "BackOff",
			evType:   corev1.EventTypeWarning,
			kind:     "Pod",
			wantKind: spec.EventReplicaRestarting,
			wantCat:  spec.EventCategoryReplica,
			wantSev:  spec.EventSeverityError,
		},
		{
			name:     "replica crash loop",
			reason:   "CrashLoopBackOff",
			evType:   corev1.EventTypeWarning,
			kind:     "Pod",
			wantKind: spec.EventReplicaCrashed,
			wantCat:  spec.EventCategoryReplica,
			wantSev:  spec.EventSeverityError,
		},
		{
			name:     "replica evicted",
			reason:   "Evicted",
			evType:   corev1.EventTypeWarning,
			kind:     "Pod",
			wantKind: spec.EventReplicaStopped,
			wantCat:  spec.EventCategoryReplica,
			wantSev:  spec.EventSeverityError,
		},

		// Health
		{
			name:     "health unhealthy",
			reason:   "Unhealthy",
			evType:   corev1.EventTypeWarning,
			kind:     "Pod",
			wantKind: spec.EventHealthUnhealthy,
			wantCat:  spec.EventCategoryHealth,
			wantSev:  spec.EventSeverityWarning,
		},
		{
			name:     "health probe warning",
			reason:   "ProbeWarning",
			evType:   corev1.EventTypeWarning,
			kind:     "Pod",
			wantKind: spec.EventHealthUnhealthy,
			wantCat:  spec.EventCategoryHealth,
			wantSev:  spec.EventSeverityWarning,
		},

		// Scaling
		{
			name:     "scaling replicaset",
			reason:   "ScalingReplicaSet",
			evType:   corev1.EventTypeNormal,
			kind:     "Deployment",
			wantKind: spec.EventScalingChanged,
			wantCat:  spec.EventCategoryScaling,
			wantSev:  spec.EventSeverityInfo,
		},
		{
			name:     "hpa rescale",
			reason:   "SuccessfulRescale",
			evType:   corev1.EventTypeNormal,
			kind:     "HorizontalPodAutoscaler",
			wantKind: spec.EventScalingChanged,
			wantCat:  spec.EventCategoryScaling,
			wantSev:  spec.EventSeverityInfo,
		},

		// Storage
		{
			name:     "storage mounted",
			reason:   "SuccessfulMountVolume",
			evType:   corev1.EventTypeNormal,
			kind:     "Pod",
			wantKind: spec.EventStorageMounted,
			wantCat:  spec.EventCategoryStorage,
			wantSev:  spec.EventSeverityInfo,
		},
		{
			name:     "storage failed mount",
			reason:   "FailedMount",
			evType:   corev1.EventTypeWarning,
			kind:     "Pod",
			wantKind: spec.EventStorageFailed,
			wantCat:  spec.EventCategoryStorage,
			wantSev:  spec.EventSeverityError,
		},

		// Network
		{
			name:     "network sandbox failed",
			reason:   "FailedCreatePodSandBox",
			evType:   corev1.EventTypeWarning,
			kind:     "Pod",
			wantKind: spec.EventNetworkFailed,
			wantCat:  spec.EventCategoryNetwork,
			wantSev:  spec.EventSeverityError,
		},
		{
			name:     "network not ready",
			reason:   "NetworkNotReady",
			evType:   corev1.EventTypeWarning,
			kind:     "Pod",
			wantKind: spec.EventNetworkFailed,
			wantCat:  spec.EventCategoryNetwork,
			wantSev:  spec.EventSeverityWarning,
		},
		{
			name:     "network sandbox changed",
			reason:   "SandboxChanged",
			evType:   corev1.EventTypeNormal,
			kind:     "Pod",
			wantKind: spec.EventNetworkReady,
			wantCat:  spec.EventCategoryNetwork,
			wantSev:  spec.EventSeverityInfo,
		},

		// Runtime / Scheduling
		{
			name:     "scheduled",
			reason:   "Scheduled",
			evType:   corev1.EventTypeNormal,
			kind:     "Pod",
			wantKind: spec.EventSchedulingScheduled,
			wantCat:  spec.EventCategoryRuntime,
			wantSev:  spec.EventSeverityInfo,
		},
		{
			name:     "failed scheduling",
			reason:   "FailedScheduling",
			evType:   corev1.EventTypeWarning,
			kind:     "Pod",
			wantKind: spec.EventSchedulingFailed,
			wantCat:  spec.EventCategoryRuntime,
			wantSev:  spec.EventSeverityError,
		},
		{
			name:     "node ready",
			reason:   "NodeReady",
			evType:   corev1.EventTypeNormal,
			kind:     "Node",
			wantKind: spec.EventHealthRecovered,
			wantCat:  spec.EventCategoryRuntime,
			wantSev:  spec.EventSeverityInfo,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			ev := &corev1.Event{
				ObjectMeta: metav1.ObjectMeta{UID: types.UID("uid-" + tc.reason)},
				Type:       tc.evType,
				Reason:     tc.reason,
				Message:    "msg for " + tc.reason,
				InvolvedObject: corev1.ObjectReference{
					Kind: tc.kind,
					Name: "api-abc123",
				},
			}
			got := Translate(ev)
			if got.Kind != tc.wantKind {
				t.Errorf("Kind = %q, want %q", got.Kind, tc.wantKind)
			}
			if got.Category != tc.wantCat {
				t.Errorf("Category = %q, want %q", got.Category, tc.wantCat)
			}
			if got.Severity != tc.wantSev {
				t.Errorf("Severity = %q, want %q", got.Severity, tc.wantSev)
			}
			if got.RawReason != tc.reason {
				t.Errorf("RawReason = %q, want %q", got.RawReason, tc.reason)
			}
			if got.Title == "" {
				t.Errorf("Title is empty for reason %q", tc.reason)
			}
			if tc.kind == "Pod" && got.Replica != "api-abc123" {
				t.Errorf("Replica = %q, want %q", got.Replica, "api-abc123")
			}
			if tc.kind != "Pod" && got.Replica != "" {
				t.Errorf("Replica = %q for kind %q, want empty", got.Replica, tc.kind)
			}
		})
	}
}

// TestAllWebEventsReasonsCovered verifies every Kubernetes event reason from
// apps/web/src/components/component/drawer/events.ts has an explicit mapping.
func TestAllWebEventsReasonsCovered(t *testing.T) {
	allKnown := []string{
		// container
		"Created", "Started", "Failed", "Killing", "Preempting", "BackOff",
		"CrashLoopBackOff", "ExceededGracePeriod", "ContainerCreating",
		"ContainerGCFailed", "OOMKilling",
		// image
		"Pulling", "Pulled", "ErrImagePull", "ImagePullBackOff",
		"ErrImageNeverPull", "InspectFailed",
		// probe
		"Unhealthy", "ProbeWarning", "FailedPostStartHook", "FailedPreStopHook",
		// scheduling
		"Scheduled", "FailedScheduling", "Preempted", "WaitingForGates",
		// scaling
		"ScalingReplicaSet", "SuccessfulCreate", "FailedCreate", "SuccessfulDelete",
		"FailedDelete", "DeploymentRollback", "SuccessfulRescale",
		"DesiredReplicasComputed", "FailedComputeMetricsReplicas",
		"FailedGetResourceMetric", "InvalidMetricSourceType",
		// volume
		"FailedAttachVolume", "SuccessfulAttachVolume", "FailedMount",
		"SuccessfulMountVolume", "FailedDetach", "FailedBinding",
		"ProvisioningSucceeded", "ProvisioningFailed", "ExternalProvisioning",
		"VolumeResizeFailed", "VolumeResizeSuccessful",
		"FileSystemResizeFailed", "FileSystemResizeSuccessful",
		// node
		"NodeReady", "NodeNotReady", "NodeSchedulable", "NodeNotSchedulable",
		"Rebooted", "Starting", "NodeHasSufficientMemory", "NodeHasNoDiskPressure",
		"NodeHasSufficientPID", "NodeHasInsufficientMemory", "NodeHasDiskPressure",
		"NodeHasInsufficientPID", "EvictionThresholdMet", "Evicted", "OOMKilled",
		// network
		"FailedCreatePodSandBox", "NetworkNotReady", "SandboxChanged",
		// lifecycle
		"LeaderElection", "SawCompletedJob", "FailedSync",
		"TaintManagerEviction", "TerminatingEvictedPod",
	}

	for _, reason := range allKnown {
		if _, ok := reasonMap[reason]; !ok {
			t.Errorf("reason %q from web drawer events.ts is missing from reasonMap", reason)
		}
	}
}

func TestTranslateFallbackAndMetadata(t *testing.T) {
	first := time.Date(2026, 5, 1, 10, 0, 0, 0, time.UTC)
	last := time.Date(2026, 5, 1, 10, 5, 0, 0, time.UTC)

	t.Run("unknown normal reason", func(t *testing.T) {
		got := Translate(&corev1.Event{
			ObjectMeta:     metav1.ObjectMeta{UID: "u1"},
			Type:           corev1.EventTypeNormal,
			Reason:         "CustomControllerThing",
			Message:        "did something custom",
			Count:          3,
			FirstTimestamp: metav1.NewTime(first),
			LastTimestamp:  metav1.NewTime(last),
		})
		if got.Kind != spec.EventRuntimeNotice {
			t.Fatalf("Kind = %q, want %q", got.Kind, spec.EventRuntimeNotice)
		}
		if got.Category != spec.EventCategoryRuntime {
			t.Fatalf("Category = %q, want %q", got.Category, spec.EventCategoryRuntime)
		}
		if got.Severity != spec.EventSeverityInfo {
			t.Fatalf("Severity = %q, want %q", got.Severity, spec.EventSeverityInfo)
		}
		if got.Title != "CustomControllerThing" {
			t.Fatalf("Title = %q, want CustomControllerThing", got.Title)
		}
		if got.RawReason != "CustomControllerThing" {
			t.Fatalf("RawReason = %q, want CustomControllerThing", got.RawReason)
		}
		if got.Count != 3 {
			t.Fatalf("Count = %d, want 3", got.Count)
		}
		if !got.FirstSeen.Equal(first) || !got.LastSeen.Equal(last) {
			t.Fatalf("timestamps = (%v, %v), want (%v, %v)", got.FirstSeen, got.LastSeen, first, last)
		}
	})

	t.Run("unknown warning reason bumps severity", func(t *testing.T) {
		got := Translate(&corev1.Event{
			ObjectMeta: metav1.ObjectMeta{UID: "u2"},
			Type:       corev1.EventTypeWarning,
			Reason:     "WeirdWarning",
		})
		if got.Kind != spec.EventRuntimeNotice {
			t.Fatalf("Kind = %q, want %q", got.Kind, spec.EventRuntimeNotice)
		}
		if got.Severity != spec.EventSeverityWarning {
			t.Fatalf("Severity = %q, want %q", got.Severity, spec.EventSeverityWarning)
		}
		if got.Count != 1 {
			t.Fatalf("Count = %d, want 1", got.Count)
		}
	})

	t.Run("empty reason falls back to default title", func(t *testing.T) {
		got := Translate(&corev1.Event{
			ObjectMeta: metav1.ObjectMeta{UID: "u3"},
			EventTime:  metav1.NewMicroTime(first),
			Series: &corev1.EventSeries{
				Count:            7,
				LastObservedTime: metav1.NewMicroTime(last),
			},
		})
		if got.Title != "Runtime notice" {
			t.Fatalf("Title = %q, want Runtime notice", got.Title)
		}
		if got.Count != 7 {
			t.Fatalf("Count = %d, want 7", got.Count)
		}
		if !got.FirstSeen.Equal(first) || !got.LastSeen.Equal(last) {
			t.Fatalf("timestamps = (%v, %v), want (%v, %v)", got.FirstSeen, got.LastSeen, first, last)
		}
	})
}

func TestMatches(t *testing.T) {
	tests := []struct {
		name      string
		involved  string
		component string
		want      bool
	}{
		{name: "exact match", involved: "api", component: "api", want: true},
		{name: "pod suffix", involved: "api-7f8d9c6b-x2k9p", component: "api", want: true},
		{name: "similar prefix no dash", involved: "api2-pod", component: "api", want: false},
		{name: "different component", involved: "web-123", component: "api", want: false},
		{name: "empty component", involved: "api", component: "", want: false},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			ev := &corev1.Event{
				InvolvedObject: corev1.ObjectReference{Name: tc.involved},
			}
			if got := Matches(ev, tc.component); got != tc.want {
				t.Fatalf("Matches(%q, %q) = %v, want %v", tc.involved, tc.component, got, tc.want)
			}
		})
	}
	if Matches(nil, "api") {
		t.Fatal("Matches(nil, api) = true, want false")
	}
}

func TestListWithFakeClientset(t *testing.T) {
	ctx := context.Background()
	t1 := time.Date(2026, 5, 1, 10, 0, 0, 0, time.UTC)
	t2 := time.Date(2026, 5, 1, 10, 1, 0, 0, time.UTC)
	t3 := time.Date(2026, 5, 1, 10, 2, 0, 0, time.UTC)

	cs := fake.NewClientset(
		&corev1.Event{
			ObjectMeta:     metav1.ObjectMeta{Name: "ev-2", Namespace: "proj-prod", UID: "2"},
			Reason:         "Started",
			Message:        "Started container app",
			InvolvedObject: corev1.ObjectReference{Kind: "Pod", Name: "api-abc"},
			LastTimestamp:  metav1.NewTime(t2),
		},
		&corev1.Event{
			ObjectMeta:     metav1.ObjectMeta{Name: "ev-1", Namespace: "proj-prod", UID: "1"},
			Reason:         "Pulling",
			Message:        "Pulling image",
			InvolvedObject: corev1.ObjectReference{Kind: "Pod", Name: "api-abc"},
			LastTimestamp:  metav1.NewTime(t1),
		},
		&corev1.Event{
			ObjectMeta:     metav1.ObjectMeta{Name: "ev-other", Namespace: "proj-prod", UID: "3"},
			Reason:         "Started",
			InvolvedObject: corev1.ObjectReference{Kind: "Pod", Name: "worker-xyz"},
			LastTimestamp:  metav1.NewTime(t3),
		},
		&corev1.Event{
			ObjectMeta:     metav1.ObjectMeta{Name: "ev-other-ns", Namespace: "proj-dev", UID: "4"},
			Reason:         "Started",
			InvolvedObject: corev1.ObjectReference{Kind: "Pod", Name: "api-abc"},
			LastTimestamp:  metav1.NewTime(t3),
		},
	)

	got, err := List(ctx, cs, "proj-prod", "api")
	if err != nil {
		t.Fatalf("List() error = %v", err)
	}
	if len(got) != 2 {
		t.Fatalf("len(List()) = %d, want 2", len(got))
	}
	if got[0].ID != "1" || got[0].Kind != spec.EventImagePulling {
		t.Errorf("got[0] = %+v, want ID=1 kind=image.pulling", got[0])
	}
	if got[1].ID != "2" || got[1].Kind != spec.EventReplicaStarted {
		t.Errorf("got[1] = %+v, want ID=2 kind=replica.started", got[1])
	}

	nilEvents, err := List(ctx, nil, "proj-prod", "api")
	if err != nil || len(nilEvents) != 0 {
		t.Fatalf("List(nil) = (%v, %v), want empty slice, nil", nilEvents, err)
	}
}

func TestStreamWithFakeClientset(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	fakeWatcher := watch.NewFake()
	cs := fake.NewClientset()
	cs.PrependWatchReactor("events", k8stesting.DefaultWatchReactor(fakeWatcher, nil))

	ch, err := Stream(ctx, cs, "proj-prod", "api")
	if err != nil {
		t.Fatalf("Stream() error = %v", err)
	}

	go func() {
		// Ignored: wrong component
		fakeWatcher.Add(&corev1.Event{
			ObjectMeta:     metav1.ObjectMeta{Name: "e1", Namespace: "proj-prod", UID: "other"},
			Reason:         "Started",
			InvolvedObject: corev1.ObjectReference{Kind: "Pod", Name: "web-123"},
		})
		// Ignored: deleted event
		fakeWatcher.Delete(&corev1.Event{
			ObjectMeta:     metav1.ObjectMeta{Name: "e2", Namespace: "proj-prod", UID: "del"},
			Reason:         "Started",
			InvolvedObject: corev1.ObjectReference{Kind: "Pod", Name: "api-123"},
		})
		// Emitted: Added matching event
		fakeWatcher.Add(&corev1.Event{
			ObjectMeta:     metav1.ObjectMeta{Name: "e3", Namespace: "proj-prod", UID: "add-1"},
			Type:           corev1.EventTypeWarning,
			Reason:         "ImagePullBackOff",
			Message:        "Back-off pulling image",
			InvolvedObject: corev1.ObjectReference{Kind: "Pod", Name: "api-123"},
		})
		// Emitted: Modified matching event
		fakeWatcher.Modify(&corev1.Event{
			ObjectMeta:     metav1.ObjectMeta{Name: "e4", Namespace: "proj-prod", UID: "mod-1"},
			Type:           corev1.EventTypeNormal,
			Reason:         "Started",
			Message:        "Started container",
			InvolvedObject: corev1.ObjectReference{Kind: "Pod", Name: "api-123"},
		})
		fakeWatcher.Stop()
	}()

	var received []spec.Event
	for ev := range ch {
		received = append(received, ev)
	}

	if len(received) != 2 {
		t.Fatalf("received %d events, want 2: %+v", len(received), received)
	}
	if received[0].ID != "add-1" || received[0].Kind != spec.EventImagePullFailed || received[0].Severity != spec.EventSeverityError {
		t.Errorf("received[0] = %+v, want add-1 image.pull_failed error", received[0])
	}
	if received[1].ID != "mod-1" || received[1].Kind != spec.EventReplicaStarted || received[1].Replica != "api-123" {
		t.Errorf("received[1] = %+v, want mod-1 replica.started api-123", received[1])
	}

	// Nil clientset yields closed channel.
	nilCh, err := Stream(ctx, nil, "proj-prod", "api")
	if err != nil {
		t.Fatalf("Stream(nil) error = %v", err)
	}
	if _, ok := <-nilCh; ok {
		t.Fatal("Stream(nil) channel should be closed")
	}
}
