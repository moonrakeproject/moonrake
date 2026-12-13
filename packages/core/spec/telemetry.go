package spec

import "time"

// EventCategory groups canonical runtime events by domain.
type EventCategory string

// Canonical event categories.
const (
	EventCategoryDeploy  EventCategory = "deploy"
	EventCategoryImage   EventCategory = "image"
	EventCategoryReplica EventCategory = "replica"
	EventCategoryHealth  EventCategory = "health"
	EventCategoryScaling EventCategory = "scaling"
	EventCategoryStorage EventCategory = "storage"
	EventCategoryNetwork EventCategory = "network"
	EventCategoryRuntime EventCategory = "runtime"
)

// EventSeverity indicates how urgent a runtime event is.
type EventSeverity string

// Canonical event severities.
const (
	EventSeverityInfo    EventSeverity = "info"
	EventSeverityWarning EventSeverity = "warning"
	EventSeverityError   EventSeverity = "error"
)

// EventKind identifies the canonical runtime event type independent of any
// underlying orchestrator (Kubernetes, Docker, etc.).
type EventKind string

// Canonical event kinds.
const (
	EventDeployStarted    EventKind = "deploy.started"
	EventDeploySucceeded  EventKind = "deploy.succeeded"
	EventDeployFailed     EventKind = "deploy.failed"
	EventDeployRolledBack EventKind = "deploy.rolled_back"

	EventImagePulling    EventKind = "image.pulling"
	EventImagePulled     EventKind = "image.pulled"
	EventImagePullFailed EventKind = "image.pull_failed"

	EventReplicaCreated    EventKind = "replica.created"
	EventReplicaStarted    EventKind = "replica.started"
	EventReplicaStopping   EventKind = "replica.stopping"
	EventReplicaStopped    EventKind = "replica.stopped"
	EventReplicaCrashed    EventKind = "replica.crashed"
	EventReplicaOOMKilled  EventKind = "replica.oom_killed"
	EventReplicaRestarting EventKind = "replica.restarting"

	EventHealthUnhealthy EventKind = "health.unhealthy"
	EventHealthRecovered EventKind = "health.recovered"

	EventScalingChanged EventKind = "scaling.changed"

	EventStorageMounted EventKind = "storage.mounted"
	EventStorageFailed  EventKind = "storage.failed"

	EventNetworkReady  EventKind = "network.ready"
	EventNetworkFailed EventKind = "network.failed"

	EventSchedulingScheduled EventKind = "scheduling.scheduled"
	EventSchedulingFailed    EventKind = "scheduling.failed"
	EventRuntimeNotice       EventKind = "runtime.notice"
)

// Event is a canonical, runtime-agnostic lifecycle or diagnostic event.
type Event struct {
	ID        string        `json:"id"`
	Kind      EventKind     `json:"kind"`
	Category  EventCategory `json:"category"`
	Severity  EventSeverity `json:"severity"`
	Title     string        `json:"title"`
	Message   string        `json:"message"`
	Replica   string        `json:"replica,omitempty"`
	RawReason string        `json:"rawReason,omitempty"`
	Count     int           `json:"count"`
	FirstSeen time.Time     `json:"firstSeen"`
	LastSeen  time.Time     `json:"lastSeen"`
}

// LogLine is a single line of container output from a running workload replica.
type LogLine struct {
	Timestamp time.Time `json:"timestamp"`
	Level     string    `json:"level,omitempty"`
	Message   string    `json:"message"`
	Replica   string    `json:"replica"`
	Container string    `json:"container,omitempty"`
	Stream    string    `json:"stream,omitempty"`
}

// LogOptions configures log retrieval or streaming from a Runtime.
type LogOptions struct {
	Since   time.Time
	Limit   int
	Follow  bool
	Replica string
}

// ReplicaStatus summarizes one running unit (Pod or container) of a workload.
type ReplicaStatus struct {
	Name      string     `json:"name"`
	Phase     string     `json:"phase,omitempty"`
	Ready     bool       `json:"ready,omitempty"`
	Restarts  int32      `json:"restarts,omitempty"`
	Image     string     `json:"image,omitempty"`
	StartedAt *time.Time `json:"startedAt,omitempty"`
}

// WorkloadStatus summarizes the live execution state of an Instance workload.
type WorkloadStatus struct {
	Phase             InstancePhase     `json:"phase,omitempty"`
	Revision          int32             `json:"revision,omitempty"`
	Image             string            `json:"image,omitempty"`
	DesiredReplicas   int32             `json:"desiredReplicas,omitempty"`
	ReadyReplicas     int32             `json:"readyReplicas,omitempty"`
	AvailableReplicas int32             `json:"availableReplicas,omitempty"`
	UpdatedReplicas   int32             `json:"updatedReplicas,omitempty"`
	Replicas          []ReplicaStatus   `json:"replicas,omitempty"`
	PodSelector       map[string]string `json:"podSelector,omitempty"`
}

// RuntimeAuthSettings describes optional runtime-specific user authentication
// configuration (for example Kubernetes impersonation vs OIDC token forwarding).
type RuntimeAuthSettings struct {
	Mode                   string   `json:"mode"`
	OIDCEnabled            bool     `json:"oidcEnabled,omitempty"`
	AvailableModes         []string `json:"availableModes,omitempty"`
	ImpersonationAvailable bool     `json:"impersonationAvailable,omitempty"`
}

// RuntimeAuthTestOptions supplies identity prefix expectations when testing a
// runtime authentication mode such as Kubernetes OIDC token forwarding.
type RuntimeAuthTestOptions struct {
	OIDCUsernamePrefix string
	OIDCGroupsPrefix   string
}

// RuntimeAuthTestResult reports the outcome of testing a runtime authentication
// mode (for example pre-switch Kubernetes OIDC token forwarding verification).
type RuntimeAuthTestResult struct {
	OK              bool     `json:"ok"`
	ClusterUsername string   `json:"clusterUsername,omitempty"`
	ClusterGroups   []string `json:"clusterGroups,omitempty"`
	PrefixMatch     bool     `json:"prefixMatch"`
	IsAdmin         bool     `json:"isAdmin"`
	Error           string   `json:"error,omitempty"`
}
