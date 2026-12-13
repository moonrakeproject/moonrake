// Package events reads, watches, and translates Kubernetes Events into
// canonical Moonrake runtime events.
package events

import (
	"context"
	"sort"
	"strings"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/watch"
	"k8s.io/client-go/kubernetes"

	"github.com/moonrakeproject/moonrake/packages/core/spec"
)

type reasonMapping struct {
	kind     spec.EventKind
	category spec.EventCategory
	severity spec.EventSeverity
	title    string
}

// reasonMap translates well-known Kubernetes event reasons into canonical
// Moonrake EventKind, EventCategory, EventSeverity, and human-readable titles.
var reasonMap = map[string]reasonMapping{
	// Kubelet: container lifecycle
	"Created": {
		kind:     spec.EventReplicaCreated,
		category: spec.EventCategoryReplica,
		severity: spec.EventSeverityInfo,
		title:    "Replica created",
	},
	"Started": {
		kind:     spec.EventReplicaStarted,
		category: spec.EventCategoryReplica,
		severity: spec.EventSeverityInfo,
		title:    "Replica started",
	},
	"Failed": {
		kind:     spec.EventReplicaCrashed,
		category: spec.EventCategoryReplica,
		severity: spec.EventSeverityError,
		title:    "Replica failed",
	},
	"Killing": {
		kind:     spec.EventReplicaStopping,
		category: spec.EventCategoryReplica,
		severity: spec.EventSeverityInfo,
		title:    "Replica stopping",
	},
	"Preempting": {
		kind:     spec.EventReplicaStopping,
		category: spec.EventCategoryReplica,
		severity: spec.EventSeverityInfo,
		title:    "Replica preempting",
	},
	"BackOff": {
		kind:     spec.EventReplicaRestarting,
		category: spec.EventCategoryReplica,
		severity: spec.EventSeverityError,
		title:    "Replica restart backoff",
	},
	"CrashLoopBackOff": {
		kind:     spec.EventReplicaCrashed,
		category: spec.EventCategoryReplica,
		severity: spec.EventSeverityError,
		title:    "Replica crash loop",
	},
	"ExceededGracePeriod": {
		kind:     spec.EventReplicaStopping,
		category: spec.EventCategoryReplica,
		severity: spec.EventSeverityWarning,
		title:    "Replica exceeded grace period",
	},
	"ContainerCreating": {
		kind:     spec.EventReplicaCreated,
		category: spec.EventCategoryReplica,
		severity: spec.EventSeverityInfo,
		title:    "Replica creating",
	},
	"ContainerGCFailed": {
		kind:     spec.EventRuntimeNotice,
		category: spec.EventCategoryReplica,
		severity: spec.EventSeverityWarning,
		title:    "Container cleanup failed",
	},
	"OOMKilling": {
		kind:     spec.EventReplicaOOMKilled,
		category: spec.EventCategoryReplica,
		severity: spec.EventSeverityError,
		title:    "Replica killed (out of memory)",
	},

	// Kubelet: image
	"Pulling": {
		kind:     spec.EventImagePulling,
		category: spec.EventCategoryImage,
		severity: spec.EventSeverityInfo,
		title:    "Pulling image",
	},
	"Pulled": {
		kind:     spec.EventImagePulled,
		category: spec.EventCategoryImage,
		severity: spec.EventSeverityInfo,
		title:    "Image pulled",
	},
	"ErrImagePull": {
		kind:     spec.EventImagePullFailed,
		category: spec.EventCategoryImage,
		severity: spec.EventSeverityError,
		title:    "Image pull failed",
	},
	"ImagePullBackOff": {
		kind:     spec.EventImagePullFailed,
		category: spec.EventCategoryImage,
		severity: spec.EventSeverityError,
		title:    "Image pull backoff",
	},
	"ErrImageNeverPull": {
		kind:     spec.EventImagePullFailed,
		category: spec.EventCategoryImage,
		severity: spec.EventSeverityError,
		title:    "Image not present locally",
	},
	"InspectFailed": {
		kind:     spec.EventImagePullFailed,
		category: spec.EventCategoryImage,
		severity: spec.EventSeverityWarning,
		title:    "Image inspect failed",
	},

	// Kubelet: probes & hooks
	"Unhealthy": {
		kind:     spec.EventHealthUnhealthy,
		category: spec.EventCategoryHealth,
		severity: spec.EventSeverityWarning,
		title:    "Health check failed",
	},
	"ProbeWarning": {
		kind:     spec.EventHealthUnhealthy,
		category: spec.EventCategoryHealth,
		severity: spec.EventSeverityWarning,
		title:    "Health probe warning",
	},
	"FailedPostStartHook": {
		kind:     spec.EventHealthUnhealthy,
		category: spec.EventCategoryHealth,
		severity: spec.EventSeverityWarning,
		title:    "Post-start hook failed",
	},
	"FailedPreStopHook": {
		kind:     spec.EventHealthUnhealthy,
		category: spec.EventCategoryHealth,
		severity: spec.EventSeverityWarning,
		title:    "Pre-stop hook failed",
	},

	// Scheduler
	"Scheduled": {
		kind:     spec.EventSchedulingScheduled,
		category: spec.EventCategoryRuntime,
		severity: spec.EventSeverityInfo,
		title:    "Replica scheduled",
	},
	"FailedScheduling": {
		kind:     spec.EventSchedulingFailed,
		category: spec.EventCategoryRuntime,
		severity: spec.EventSeverityError,
		title:    "Scheduling failed",
	},
	"Preempted": {
		kind:     spec.EventReplicaStopped,
		category: spec.EventCategoryReplica,
		severity: spec.EventSeverityInfo,
		title:    "Replica preempted",
	},
	"WaitingForGates": {
		kind:     spec.EventRuntimeNotice,
		category: spec.EventCategoryRuntime,
		severity: spec.EventSeverityInfo,
		title:    "Waiting for scheduling gates",
	},

	// Deployment / ReplicaSet / HPA controllers
	"ScalingReplicaSet": {
		kind:     spec.EventScalingChanged,
		category: spec.EventCategoryScaling,
		severity: spec.EventSeverityInfo,
		title:    "Scaling replicas",
	},
	"SuccessfulCreate": {
		kind:     spec.EventReplicaCreated,
		category: spec.EventCategoryScaling,
		severity: spec.EventSeverityInfo,
		title:    "Replica created",
	},
	"FailedCreate": {
		kind:     spec.EventDeployFailed,
		category: spec.EventCategoryDeploy,
		severity: spec.EventSeverityError,
		title:    "Failed to create replica",
	},
	"SuccessfulDelete": {
		kind:     spec.EventReplicaStopped,
		category: spec.EventCategoryScaling,
		severity: spec.EventSeverityInfo,
		title:    "Replica deleted",
	},
	"FailedDelete": {
		kind:     spec.EventScalingChanged,
		category: spec.EventCategoryScaling,
		severity: spec.EventSeverityWarning,
		title:    "Failed to delete replica",
	},
	"DeploymentRollback": {
		kind:     spec.EventDeployRolledBack,
		category: spec.EventCategoryDeploy,
		severity: spec.EventSeverityInfo,
		title:    "Deployment rolled back",
	},
	"ReplicaSetUpdated": {
		kind:     spec.EventDeployStarted,
		category: spec.EventCategoryDeploy,
		severity: spec.EventSeverityInfo,
		title:    "Deployment started",
	},
	"MinimumReplicasAvailable": {
		kind:     spec.EventDeploySucceeded,
		category: spec.EventCategoryDeploy,
		severity: spec.EventSeverityInfo,
		title:    "Deployment available",
	},
	"NewReplicaSetAvailable": {
		kind:     spec.EventDeploySucceeded,
		category: spec.EventCategoryDeploy,
		severity: spec.EventSeverityInfo,
		title:    "Deployment succeeded",
	},
	"ProgressDeadlineExceeded": {
		kind:     spec.EventDeployFailed,
		category: spec.EventCategoryDeploy,
		severity: spec.EventSeverityError,
		title:    "Deployment timed out",
	},
	"SuccessfulRescale": {
		kind:     spec.EventScalingChanged,
		category: spec.EventCategoryScaling,
		severity: spec.EventSeverityInfo,
		title:    "Replicas rescaled",
	},
	"DesiredReplicasComputed": {
		kind:     spec.EventScalingChanged,
		category: spec.EventCategoryScaling,
		severity: spec.EventSeverityInfo,
		title:    "Desired replicas computed",
	},
	"FailedComputeMetricsReplicas": {
		kind:     spec.EventScalingChanged,
		category: spec.EventCategoryScaling,
		severity: spec.EventSeverityWarning,
		title:    "Failed to compute replica metrics",
	},
	"FailedGetResourceMetric": {
		kind:     spec.EventScalingChanged,
		category: spec.EventCategoryScaling,
		severity: spec.EventSeverityWarning,
		title:    "Failed to read scaling metrics",
	},
	"InvalidMetricSourceType": {
		kind:     spec.EventScalingChanged,
		category: spec.EventCategoryScaling,
		severity: spec.EventSeverityWarning,
		title:    "Invalid scaling metric source",
	},

	// Volume / storage
	"FailedAttachVolume": {
		kind:     spec.EventStorageFailed,
		category: spec.EventCategoryStorage,
		severity: spec.EventSeverityError,
		title:    "Failed to attach volume",
	},
	"SuccessfulAttachVolume": {
		kind:     spec.EventStorageMounted,
		category: spec.EventCategoryStorage,
		severity: spec.EventSeverityInfo,
		title:    "Volume attached",
	},
	"FailedMount": {
		kind:     spec.EventStorageFailed,
		category: spec.EventCategoryStorage,
		severity: spec.EventSeverityError,
		title:    "Failed to mount volume",
	},
	"SuccessfulMountVolume": {
		kind:     spec.EventStorageMounted,
		category: spec.EventCategoryStorage,
		severity: spec.EventSeverityInfo,
		title:    "Volume mounted",
	},
	"FailedDetach": {
		kind:     spec.EventStorageFailed,
		category: spec.EventCategoryStorage,
		severity: spec.EventSeverityWarning,
		title:    "Failed to detach volume",
	},
	"FailedBinding": {
		kind:     spec.EventStorageFailed,
		category: spec.EventCategoryStorage,
		severity: spec.EventSeverityWarning,
		title:    "Volume claim binding failed",
	},
	"ProvisioningSucceeded": {
		kind:     spec.EventStorageMounted,
		category: spec.EventCategoryStorage,
		severity: spec.EventSeverityInfo,
		title:    "Volume provisioned",
	},
	"ProvisioningFailed": {
		kind:     spec.EventStorageFailed,
		category: spec.EventCategoryStorage,
		severity: spec.EventSeverityWarning,
		title:    "Volume provisioning failed",
	},
	"ExternalProvisioning": {
		kind:     spec.EventRuntimeNotice,
		category: spec.EventCategoryStorage,
		severity: spec.EventSeverityInfo,
		title:    "Provisioning volume",
	},
	"VolumeResizeFailed": {
		kind:     spec.EventStorageFailed,
		category: spec.EventCategoryStorage,
		severity: spec.EventSeverityWarning,
		title:    "Volume resize failed",
	},
	"VolumeResizeSuccessful": {
		kind:     spec.EventStorageMounted,
		category: spec.EventCategoryStorage,
		severity: spec.EventSeverityInfo,
		title:    "Volume resized",
	},
	"FileSystemResizeFailed": {
		kind:     spec.EventStorageFailed,
		category: spec.EventCategoryStorage,
		severity: spec.EventSeverityWarning,
		title:    "Filesystem resize failed",
	},
	"FileSystemResizeSuccessful": {
		kind:     spec.EventStorageMounted,
		category: spec.EventCategoryStorage,
		severity: spec.EventSeverityInfo,
		title:    "Filesystem resized",
	},

	// Node
	"NodeReady": {
		kind:     spec.EventHealthRecovered,
		category: spec.EventCategoryRuntime,
		severity: spec.EventSeverityInfo,
		title:    "Node ready",
	},
	"NodeNotReady": {
		kind:     spec.EventHealthUnhealthy,
		category: spec.EventCategoryRuntime,
		severity: spec.EventSeverityWarning,
		title:    "Node not ready",
	},
	"NodeSchedulable": {
		kind:     spec.EventRuntimeNotice,
		category: spec.EventCategoryRuntime,
		severity: spec.EventSeverityInfo,
		title:    "Node schedulable",
	},
	"NodeNotSchedulable": {
		kind:     spec.EventRuntimeNotice,
		category: spec.EventCategoryRuntime,
		severity: spec.EventSeverityWarning,
		title:    "Node unschedulable",
	},
	"Rebooted": {
		kind:     spec.EventRuntimeNotice,
		category: spec.EventCategoryRuntime,
		severity: spec.EventSeverityInfo,
		title:    "Node rebooted",
	},
	"Starting": {
		kind:     spec.EventRuntimeNotice,
		category: spec.EventCategoryRuntime,
		severity: spec.EventSeverityInfo,
		title:    "Node starting",
	},
	"NodeHasSufficientMemory": {
		kind:     spec.EventHealthRecovered,
		category: spec.EventCategoryRuntime,
		severity: spec.EventSeverityInfo,
		title:    "Node memory sufficient",
	},
	"NodeHasNoDiskPressure": {
		kind:     spec.EventHealthRecovered,
		category: spec.EventCategoryRuntime,
		severity: spec.EventSeverityInfo,
		title:    "Node disk pressure cleared",
	},
	"NodeHasSufficientPID": {
		kind:     spec.EventHealthRecovered,
		category: spec.EventCategoryRuntime,
		severity: spec.EventSeverityInfo,
		title:    "Node PID capacity sufficient",
	},
	"NodeHasInsufficientMemory": {
		kind:     spec.EventRuntimeNotice,
		category: spec.EventCategoryRuntime,
		severity: spec.EventSeverityWarning,
		title:    "Node memory pressure",
	},
	"NodeHasDiskPressure": {
		kind:     spec.EventRuntimeNotice,
		category: spec.EventCategoryRuntime,
		severity: spec.EventSeverityWarning,
		title:    "Node disk pressure",
	},
	"NodeHasInsufficientPID": {
		kind:     spec.EventRuntimeNotice,
		category: spec.EventCategoryRuntime,
		severity: spec.EventSeverityWarning,
		title:    "Node PID pressure",
	},
	"EvictionThresholdMet": {
		kind:     spec.EventRuntimeNotice,
		category: spec.EventCategoryRuntime,
		severity: spec.EventSeverityWarning,
		title:    "Node eviction threshold met",
	},
	"Evicted": {
		kind:     spec.EventReplicaStopped,
		category: spec.EventCategoryReplica,
		severity: spec.EventSeverityError,
		title:    "Replica evicted",
	},
	"OOMKilled": {
		kind:     spec.EventReplicaOOMKilled,
		category: spec.EventCategoryReplica,
		severity: spec.EventSeverityError,
		title:    "Replica killed (out of memory)",
	},

	// Network / sandbox
	"FailedCreatePodSandBox": {
		kind:     spec.EventNetworkFailed,
		category: spec.EventCategoryNetwork,
		severity: spec.EventSeverityError,
		title:    "Pod network sandbox failed",
	},
	"NetworkNotReady": {
		kind:     spec.EventNetworkFailed,
		category: spec.EventCategoryNetwork,
		severity: spec.EventSeverityWarning,
		title:    "Network not ready",
	},
	"SandboxChanged": {
		kind:     spec.EventNetworkReady,
		category: spec.EventCategoryNetwork,
		severity: spec.EventSeverityInfo,
		title:    "Pod sandbox changed",
	},

	// Pod / controller lifecycle
	"LeaderElection": {
		kind:     spec.EventRuntimeNotice,
		category: spec.EventCategoryRuntime,
		severity: spec.EventSeverityInfo,
		title:    "Leader elected",
	},
	"SawCompletedJob": {
		kind:     spec.EventReplicaStopped,
		category: spec.EventCategoryReplica,
		severity: spec.EventSeverityInfo,
		title:    "Job completed",
	},
	"FailedSync": {
		kind:     spec.EventDeployFailed,
		category: spec.EventCategoryDeploy,
		severity: spec.EventSeverityError,
		title:    "Sync failed",
	},
	"TaintManagerEviction": {
		kind:     spec.EventReplicaStopped,
		category: spec.EventCategoryReplica,
		severity: spec.EventSeverityError,
		title:    "Replica evicted by node taint",
	},
	"TerminatingEvictedPod": {
		kind:     spec.EventReplicaStopping,
		category: spec.EventCategoryReplica,
		severity: spec.EventSeverityInfo,
		title:    "Terminating evicted replica",
	},
}

// List returns recent canonical events for component in namespace, oldest first.
func List(ctx context.Context, cs kubernetes.Interface, namespace, component string) ([]spec.Event, error) {
	if cs == nil {
		return []spec.Event{}, nil
	}
	raw, err := cs.CoreV1().Events(namespace).List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil, err
	}
	out := make([]spec.Event, 0, len(raw.Items))
	for i := range raw.Items {
		ev := &raw.Items[i]
		if Matches(ev, component) {
			out = append(out, Translate(ev))
		}
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].LastSeen.Before(out[j].LastSeen)
	})
	return out, nil
}

// Stream watches Kubernetes Events in namespace and emits canonical events
// matching component until ctx is canceled or the watch closes.
func Stream(ctx context.Context, cs kubernetes.Interface, namespace, component string) (<-chan spec.Event, error) {
	if cs == nil {
		ch := make(chan spec.Event)
		close(ch)
		return ch, nil
	}
	watcher, err := cs.CoreV1().Events(namespace).Watch(ctx, metav1.ListOptions{})
	if err != nil {
		return nil, err
	}
	ch := make(chan spec.Event, 32)
	go func() {
		defer close(ch)
		defer watcher.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case wev, ok := <-watcher.ResultChan():
				if !ok {
					return
				}
				if wev.Type != watch.Added && wev.Type != watch.Modified {
					continue
				}
				ke, ok := wev.Object.(*corev1.Event)
				if !ok || !Matches(ke, component) {
					continue
				}
				translated := Translate(ke)
				select {
				case ch <- translated:
				case <-ctx.Done():
					return
				}
			}
		}
	}()
	return ch, nil
}

// Matches reports whether an event's involved object belongs to component.
// Instance/Deployment/Service/HTTPRoute share component; ReplicaSets and Pods
// are prefixed "<component>-".
func Matches(ev *corev1.Event, component string) bool {
	if ev == nil || component == "" {
		return false
	}
	n := ev.InvolvedObject.Name
	return n == component || strings.HasPrefix(n, component+"-")
}

// Translate converts a Kubernetes Event into a canonical spec.Event.
// Unrecognized reasons fall back losslessly to spec.EventRuntimeNotice with
// RawReason preserved.
func Translate(ev *corev1.Event) spec.Event {
	m, known := reasonMap[ev.Reason]
	if !known {
		title := ev.Reason
		if title == "" {
			title = "Runtime notice"
		}
		m = reasonMapping{
			kind:     spec.EventRuntimeNotice,
			category: spec.EventCategoryRuntime,
			severity: spec.EventSeverityInfo,
			title:    title,
		}
	}

	severity := m.severity
	if ev.Type == corev1.EventTypeWarning && severity == spec.EventSeverityInfo {
		severity = spec.EventSeverityWarning
	}

	firstSeen, lastSeen := eventTimestamps(ev)

	count := int(ev.Count)
	if count == 0 && ev.Series != nil && ev.Series.Count > 0 {
		count = int(ev.Series.Count)
	}
	if count < 1 {
		count = 1
	}

	var replica string
	if strings.EqualFold(ev.InvolvedObject.Kind, "Pod") {
		replica = ev.InvolvedObject.Name
	}

	return spec.Event{
		ID:        string(ev.UID),
		Kind:      m.kind,
		Category:  m.category,
		Severity:  severity,
		Title:     m.title,
		Message:   ev.Message,
		Replica:   replica,
		RawReason: ev.Reason,
		Count:     count,
		FirstSeen: firstSeen,
		LastSeen:  lastSeen,
	}
}

func eventTimestamps(ev *corev1.Event) (firstSeen, lastSeen time.Time) {
	lastSeen = ev.LastTimestamp.Time
	if lastSeen.IsZero() && ev.Series != nil {
		lastSeen = ev.Series.LastObservedTime.Time
	}
	if lastSeen.IsZero() {
		lastSeen = ev.EventTime.Time
	}
	if lastSeen.IsZero() {
		lastSeen = ev.FirstTimestamp.Time
	}
	if lastSeen.IsZero() {
		lastSeen = ev.CreationTimestamp.Time
	}

	firstSeen = ev.FirstTimestamp.Time
	if firstSeen.IsZero() {
		firstSeen = ev.EventTime.Time
	}
	if firstSeen.IsZero() {
		firstSeen = lastSeen
	}
	return firstSeen, lastSeen
}
