// Package k8sevents reads Kubernetes Events for a Moonrake ServiceInstance.
package k8sevents

import (
	"context"
	"sort"
	"strings"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
)

// Event is the normalized wire form of a Kubernetes Event.
type Event struct {
	ID           string    `json:"id"`
	Type         string    `json:"type"`
	Reason       string    `json:"reason"`
	Message      string    `json:"message"`
	Timestamp    time.Time `json:"timestamp"`
	InvolvedKind string    `json:"involvedKind"`
	InvolvedName string    `json:"involvedName"`
	Count        int       `json:"count"`
}

// List returns recent events for serviceName in namespace, oldest first.
func List(ctx context.Context, cs kubernetes.Interface, namespace, serviceName string) ([]Event, error) {
	if cs == nil {
		return []Event{}, nil
	}
	raw, err := cs.CoreV1().Events(namespace).List(ctx, metav1.ListOptions{})
	if err != nil {
		return nil, err
	}
	out := make([]Event, 0, len(raw.Items))
	for i := range raw.Items {
		ev := &raw.Items[i]
		if Matches(ev, serviceName) {
			out = append(out, Convert(ev))
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Timestamp.Before(out[j].Timestamp) })
	return out, nil
}

// Matches reports whether an event's involved object belongs to serviceName.
// ServiceInstance/Deployment/Service/HTTPRoute share serviceName; ReplicaSets
// and Pods are prefixed "<serviceName>-".
func Matches(ev *corev1.Event, serviceName string) bool {
	n := ev.InvolvedObject.Name
	return n == serviceName || strings.HasPrefix(n, serviceName+"-")
}

// Convert normalizes a Kubernetes Event.
func Convert(ev *corev1.Event) Event {
	ts := ev.LastTimestamp.Time
	if ts.IsZero() {
		ts = ev.EventTime.Time
	}
	if ts.IsZero() {
		ts = ev.FirstTimestamp.Time
	}
	typ := ev.Type
	if typ == "" {
		typ = "Normal"
	}
	count := int(ev.Count)
	if count < 1 {
		count = 1
	}
	return Event{
		ID:           string(ev.UID),
		Type:         typ,
		Reason:       ev.Reason,
		Message:      ev.Message,
		Timestamp:    ts,
		InvolvedKind: ev.InvolvedObject.Kind,
		InvolvedName: ev.InvolvedObject.Name,
		Count:        count,
	}
}
