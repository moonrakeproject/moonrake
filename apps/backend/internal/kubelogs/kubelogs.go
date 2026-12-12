// Package kubelogs tails Kubernetes pod logs for a Moonrake component.
package kubelogs

import (
	"bufio"
	"context"
	"fmt"
	"sort"
	"strings"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"

	moonrakev1alpha1 "github.com/moonrakeproject/moonrake/apps/operator/api/v1alpha1"
)

type LogLine struct {
	Timestamp time.Time `json:"timestamp"`
	Level     string    `json:"level"`
	Message   string    `json:"message"`
	Pod       string    `json:"pod"`
	Container string    `json:"container"`
}

// Tail returns up to limit log lines across pods of componentName in namespace.
func Tail(ctx context.Context, cs kubernetes.Interface, namespace, componentName string, since time.Time, limit int) ([]LogLine, error) {
	if cs == nil {
		return []LogLine{}, nil
	}
	if limit <= 0 {
		limit = 200
	}
	if limit > 2000 {
		limit = 2000
	}
	if since.IsZero() {
		since = time.Now().Add(-15 * time.Minute)
	}

	pods, err := cs.CoreV1().Pods(namespace).List(ctx, metav1.ListOptions{
		LabelSelector: moonrakev1alpha1.LabelComponent + "=" + componentName,
	})
	if err != nil {
		return nil, fmt.Errorf("list pods: %w", err)
	}

	out := make([]LogLine, 0)
	sinceTime := metav1.NewTime(since)
	tailLines := int64(limit)
	for _, p := range pods.Items {
		for _, c := range p.Spec.Containers {
			lines, err := fetchContainer(ctx, cs, p, c.Name, &corev1.PodLogOptions{
				SinceTime:  &sinceTime,
				TailLines:  &tailLines,
				Timestamps: true,
				Container:  c.Name,
			})
			if err != nil {
				continue
			}
			out = append(out, lines...)
		}
	}

	sort.Slice(out, func(i, j int) bool { return out[i].Timestamp.Before(out[j].Timestamp) })
	if len(out) > limit {
		out = out[len(out)-limit:]
	}
	return out, nil
}

func fetchContainer(ctx context.Context, cs kubernetes.Interface, pod corev1.Pod, container string, opts *corev1.PodLogOptions) ([]LogLine, error) {
	req := cs.CoreV1().Pods(pod.Namespace).GetLogs(pod.Name, opts)
	stream, err := req.Stream(ctx)
	if err != nil {
		return nil, err
	}
	defer stream.Close()

	var out []LogLine
	scanner := bufio.NewScanner(stream)
	scanner.Buffer(make([]byte, 4096), 1024*1024)
	for scanner.Scan() {
		ts, msg := splitTimestamp(scanner.Text())
		out = append(out, LogLine{
			Timestamp: ts,
			Level:     parseLevel(msg),
			Message:   msg,
			Pod:       pod.Name,
			Container: container,
		})
	}
	return out, scanner.Err()
}

func splitTimestamp(raw string) (time.Time, string) {
	if i := strings.IndexByte(raw, ' '); i > 0 {
		if t, err := time.Parse(time.RFC3339Nano, raw[:i]); err == nil {
			return t, raw[i+1:]
		}
	}
	return time.Now().UTC(), raw
}

func parseLevel(msg string) string {
	low := strings.ToLower(msg)
	switch {
	case strings.Contains(low, "error") || strings.Contains(low, "fatal") || strings.Contains(low, "panic"):
		return "error"
	case strings.Contains(low, "warn"):
		return "warn"
	case strings.Contains(low, "debug") || strings.Contains(low, "trace"):
		return "debug"
	default:
		return "info"
	}
}
