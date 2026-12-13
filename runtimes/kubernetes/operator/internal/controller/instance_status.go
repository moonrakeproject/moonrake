package controller

import (
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	v1alpha1 "github.com/moonrakeproject/moonrake/state/crd/api/v1alpha1"
)

// instanceStatus sets an Instance's conditions and derives its phase
// from them: Pending while waiting on something, Deploying while rolling out,
// Running once available, Failed when it cannot proceed without a change.
type instanceStatus struct {
	*v1alpha1.InstanceStatus
	generation int64
}

func (s *instanceStatus) set(conditionType string, ok bool, reason, message string) {
	status := metav1.ConditionFalse
	if ok {
		status = metav1.ConditionTrue
	}
	meta.SetStatusCondition(&s.Conditions, metav1.Condition{
		Type:               conditionType,
		Status:             status,
		Reason:             reason,
		Message:            message,
		ObservedGeneration: s.generation,
	})
}

// source sets SourceReady.
func (s *instanceStatus) source(ok bool, reason, message string) {
	s.set(v1alpha1.ConditionSourceReady, ok, reason, message)
}

// secretsReady sets SecretsReady.
func (s *instanceStatus) secretsReady(ok bool, reason, message string) {
	s.set(v1alpha1.ConditionSecretsReady, ok, reason, message)
}

func (s *instanceStatus) sourceReady() bool {
	return meta.IsStatusConditionTrue(s.Conditions, v1alpha1.ConditionSourceReady)
}

// wait marks the instance Pending on something that may still appear.
func (s *instanceStatus) wait(reason, message string) {
	s.set(v1alpha1.ConditionReady, false, reason, message)
	s.Phase = v1alpha1.PhasePending
}

// fail marks the instance Failed until its spec or the outside world changes.
func (s *instanceStatus) fail(reason, message string) {
	s.set(v1alpha1.ConditionReady, false, reason, message)
	s.Phase = v1alpha1.PhaseFailed
}

// available sets Available, then Ready and the phase.
func (s *instanceStatus) available(ok bool, reason, message string) {
	s.set(v1alpha1.ConditionAvailable, ok, reason, message)
	switch {
	case reason == v1alpha1.ReasonRolloutFailed:
		s.fail(reason, message)
	case !ok:
		s.set(v1alpha1.ConditionReady, false, reason, message)
		s.Phase = v1alpha1.PhaseDeploying
	case !s.sourceReady():
		// The last good image keeps running while the registry is retried.
		c := meta.FindStatusCondition(s.Conditions, v1alpha1.ConditionSourceReady)
		s.set(v1alpha1.ConditionReady, false, c.Reason, "running "+s.Image+"; "+c.Message)
		s.Phase = v1alpha1.PhaseRunning
	default:
		s.set(v1alpha1.ConditionReady, true, reason, message)
		s.Phase = v1alpha1.PhaseRunning
	}
}

// unrouted marks the instance not Ready because its domains cannot be served.
// The phase is kept: the app still runs inside the cluster.
func (s *instanceStatus) unrouted(reason, message string) {
	s.set(v1alpha1.ConditionReady, false, reason, message)
}
