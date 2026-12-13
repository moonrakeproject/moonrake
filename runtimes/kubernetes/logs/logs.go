// Package logs tails and streams Kubernetes pod logs for a Moonrake component.
package logs

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"sort"
	"strings"
	"sync"
	"time"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/client-go/kubernetes"

	"github.com/moonrakeproject/moonrake/packages/core/spec"
)

const (
	// LabelComponent is the Kubernetes label identifying the Moonrake component
	// that owns a Pod.
	LabelComponent = "moonrake.io/component"

	// DefaultLimit is the number of log lines returned by Tail when opts.Limit <= 0.
	DefaultLimit = 200
	// MaxLimit is the maximum number of log lines accepted for Tail/Stream.
	MaxLimit = 2000
	// DefaultSinceWindow is the lookback duration used by Tail when opts.Since is zero.
	DefaultSinceWindow = 15 * time.Minute
)

// Tail returns up to opts.Limit log lines across matching pods of component in
// namespace, sorted oldest first.
func Tail(ctx context.Context, cs kubernetes.Interface, namespace, component string, opts spec.LogOptions) ([]spec.LogLine, error) {
	return TailWithSelector(ctx, cs, namespace, component, nil, opts)
}

// TailWithSelector is like Tail but allows an optional label selector override
// for operator-managed workloads (for example CloudNativePG clusters).
func TailWithSelector(ctx context.Context, cs kubernetes.Interface, namespace, component string, selector map[string]string, opts spec.LogOptions) ([]spec.LogLine, error) {
	if cs == nil {
		return []spec.LogLine{}, nil
	}
	limit := clampLimit(opts.Limit)
	since := opts.Since
	if since.IsZero() {
		since = time.Now().Add(-DefaultSinceWindow)
	}

	pods, err := listPods(ctx, cs, namespace, component, selector, opts.Replica)
	if err != nil {
		return nil, err
	}

	out := make([]spec.LogLine, 0)
	sinceTime := metav1.NewTime(since)
	tailLines := int64(limit)
	var (
		firstErr  error
		succeeded bool
	)
	for _, p := range pods {
		for _, c := range p.Spec.Containers {
			lines, err := fetchContainer(ctx, cs, p, c.Name, &corev1.PodLogOptions{
				SinceTime:  &sinceTime,
				TailLines:  &tailLines,
				Timestamps: true,
				Container:  c.Name,
			})
			if err != nil {
				if ctx.Err() != nil {
					return nil, ctx.Err()
				}
				if apierrors.IsForbidden(err) || apierrors.IsUnauthorized(err) {
					return nil, err
				}
				if isContainerNotReady(p, err) {
					continue
				}
				if firstErr == nil {
					firstErr = err
				}
				continue
			}
			succeeded = true
			out = append(out, lines...)
		}
	}
	if !succeeded && firstErr != nil {
		return nil, firstErr
	}

	sort.Slice(out, func(i, j int) bool {
		return out[i].Timestamp.Before(out[j].Timestamp)
	})
	if len(out) > limit {
		out = out[len(out)-limit:]
	}
	return out, nil
}

// Stream follows logs from matching pods of component in namespace until ctx is
// canceled or all container streams close.
func Stream(ctx context.Context, cs kubernetes.Interface, namespace, component string, opts spec.LogOptions) (<-chan spec.LogLine, error) {
	return StreamWithSelector(ctx, cs, namespace, component, nil, opts)
}

// StreamWithSelector is like Stream but allows an optional label selector
// override for operator-managed workloads.
func StreamWithSelector(ctx context.Context, cs kubernetes.Interface, namespace, component string, selector map[string]string, opts spec.LogOptions) (<-chan spec.LogLine, error) {
	if cs == nil {
		ch := make(chan spec.LogLine)
		close(ch)
		return ch, nil
	}

	pods, err := listPods(ctx, cs, namespace, component, selector, opts.Replica)
	if err != nil {
		return nil, err
	}

	ch := make(chan spec.LogLine, 64)
	var wg sync.WaitGroup
	for _, p := range pods {
		for _, c := range p.Spec.Containers {
			podOpts := &corev1.PodLogOptions{
				Container:  c.Name,
				Follow:     true,
				Timestamps: true,
			}
			if !opts.Since.IsZero() {
				sinceTime := metav1.NewTime(opts.Since)
				podOpts.SinceTime = &sinceTime
			}
			if opts.Limit > 0 {
				tailLines := int64(clampLimit(opts.Limit))
				podOpts.TailLines = &tailLines
			}

			wg.Add(1)
			go func(pod corev1.Pod, container string, podLogOpts *corev1.PodLogOptions) {
				defer wg.Done()
				stream, err := cs.CoreV1().Pods(pod.Namespace).GetLogs(pod.Name, podLogOpts).Stream(ctx)
				if err != nil {
					return
				}
				defer func() { _ = stream.Close() }()
				_ = scanStream(ctx, stream, pod.Name, container, func(line spec.LogLine) bool {
					select {
					case ch <- line:
						return true
					case <-ctx.Done():
						return false
					}
				})
			}(p, c.Name, podOpts)
		}
	}

	go func() {
		wg.Wait()
		close(ch)
	}()

	return ch, nil
}

func listPods(ctx context.Context, cs kubernetes.Interface, namespace, component string, selector map[string]string, replica string) ([]corev1.Pod, error) {
	labelSelector := LabelComponent + "=" + component
	if len(selector) > 0 {
		labelSelector = labels.Set(selector).String()
	}
	list, err := cs.CoreV1().Pods(namespace).List(ctx, metav1.ListOptions{
		LabelSelector: labelSelector,
	})
	if err != nil {
		return nil, fmt.Errorf("list pods: %w", err)
	}
	return filterPodsByReplica(list.Items, replica), nil
}

func filterPodsByReplica(pods []corev1.Pod, replica string) []corev1.Pod {
	if replica == "" {
		return pods
	}
	filtered := make([]corev1.Pod, 0, 1)
	for _, p := range pods {
		if p.Name == replica {
			filtered = append(filtered, p)
		}
	}
	return filtered
}

// isContainerNotReady reports whether err is a Kubernetes 400 BadRequest caused
// by a container that has not started yet (e.g. unscheduled pod,
// ContainerCreating, PodInitializing). Such containers legitimately have no
// logs yet rather than indicating a runtime or authorization failure.
func isContainerNotReady(pod corev1.Pod, err error) bool {
	if !apierrors.IsBadRequest(err) {
		return false
	}
	if pod.Status.Phase == corev1.PodPending {
		return true
	}
	msg := err.Error()
	return strings.Contains(msg, "waiting to start") || strings.Contains(msg, "does not have a host assigned")
}

func fetchContainer(ctx context.Context, cs kubernetes.Interface, pod corev1.Pod, container string, opts *corev1.PodLogOptions) ([]spec.LogLine, error) {
	stream, err := cs.CoreV1().Pods(pod.Namespace).GetLogs(pod.Name, opts).Stream(ctx)
	if err != nil {
		return nil, err
	}
	defer func() { _ = stream.Close() }()

	var out []spec.LogLine
	err = scanStream(ctx, stream, pod.Name, container, func(line spec.LogLine) bool {
		out = append(out, line)
		return true
	})
	return out, err
}

func scanStream(ctx context.Context, r io.Reader, replica, container string, emit func(spec.LogLine) bool) error {
	scanner := bufio.NewScanner(r)
	scanner.Buffer(make([]byte, 4096), 1024*1024)
	for scanner.Scan() {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		ts, msg := splitTimestamp(scanner.Text())
		line := spec.LogLine{
			Timestamp: ts,
			Level:     parseLevel(msg),
			Message:   msg,
			Replica:   replica,
			Container: container,
		}
		if !emit(line) {
			return nil
		}
	}
	return scanner.Err()
}

func clampLimit(limit int) int {
	if limit <= 0 {
		return DefaultLimit
	}
	if limit > MaxLimit {
		return MaxLimit
	}
	return limit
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
