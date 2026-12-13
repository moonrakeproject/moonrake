package logs

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"

	"github.com/moonrakeproject/moonrake/packages/core/spec"
)

func TestSplitTimestamp(t *testing.T) {
	wantTime := time.Date(2026, 5, 1, 12, 34, 56, 789000000, time.UTC)

	tests := []struct {
		name     string
		raw      string
		wantTS   time.Time
		wantMsg  string
		checkNow bool
	}{
		{
			name:    "RFC3339Nano prefix",
			raw:     "2026-05-01T12:34:56.789Z server listening on :8080",
			wantTS:  wantTime,
			wantMsg: "server listening on :8080",
		},
		{
			name:    "RFC3339 prefix without nanos",
			raw:     "2026-05-01T12:34:56Z hello world",
			wantTS:  time.Date(2026, 5, 1, 12, 34, 56, 0, time.UTC),
			wantMsg: "hello world",
		},
		{
			name:     "no timestamp",
			raw:      "plain log message",
			wantMsg:  "plain log message",
			checkNow: true,
		},
		{
			name:     "invalid timestamp token",
			raw:      "not-a-timestamp some text",
			wantMsg:  "not-a-timestamp some text",
			checkNow: true,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			before := time.Now().UTC().Add(-time.Second)
			ts, msg := splitTimestamp(tc.raw)
			after := time.Now().UTC().Add(time.Second)

			if msg != tc.wantMsg {
				t.Errorf("msg = %q, want %q", msg, tc.wantMsg)
			}
			if tc.checkNow {
				if ts.Before(before) || ts.After(after) {
					t.Errorf("fallback timestamp %v not near now", ts)
				}
			} else if !ts.Equal(tc.wantTS) {
				t.Errorf("ts = %v, want %v", ts, tc.wantTS)
			}
		})
	}
}

func TestParseLevel(t *testing.T) {
	tests := []struct {
		msg  string
		want string
	}{
		{msg: "ERROR failed to connect to db", want: "error"},
		{msg: "FATAL: crash", want: "error"},
		{msg: "panic: runtime error", want: "error"},
		{msg: "WARN retrying request", want: "warn"},
		{msg: "level=warning slow query", want: "warn"},
		{msg: "DEBUG cache hit", want: "debug"},
		{msg: "TRACE entering handler", want: "debug"},
		{msg: "started HTTP server on :8080", want: "info"},
	}

	for _, tc := range tests {
		if got := parseLevel(tc.msg); got != tc.want {
			t.Errorf("parseLevel(%q) = %q, want %q", tc.msg, got, tc.want)
		}
	}
}

func TestClampLimit(t *testing.T) {
	tests := []struct {
		in   int
		want int
	}{
		{in: -10, want: DefaultLimit},
		{in: 0, want: DefaultLimit},
		{in: 50, want: 50},
		{in: 2000, want: 2000},
		{in: 9999, want: MaxLimit},
	}
	for _, tc := range tests {
		if got := clampLimit(tc.in); got != tc.want {
			t.Errorf("clampLimit(%d) = %d, want %d", tc.in, got, tc.want)
		}
	}
}

func TestFilterPodsByReplica(t *testing.T) {
	pods := []corev1.Pod{
		{ObjectMeta: metav1.ObjectMeta{Name: "api-1"}},
		{ObjectMeta: metav1.ObjectMeta{Name: "api-2"}},
	}

	if got := filterPodsByReplica(pods, ""); len(got) != 2 {
		t.Fatalf("empty replica returned %d pods, want 2", len(got))
	}
	got := filterPodsByReplica(pods, "api-2")
	if len(got) != 1 || got[0].Name != "api-2" {
		t.Fatalf("replica=api-2 returned %+v, want [api-2]", got)
	}
	if got := filterPodsByReplica(pods, "api-99"); len(got) != 0 {
		t.Fatalf("missing replica returned %d pods, want 0", len(got))
	}
}

func TestScanStream(t *testing.T) {
	input := strings.Join([]string{
		"2026-05-01T12:00:00Z INFO booting",
		"2026-05-01T12:00:01Z WARN slow startup",
		"2026-05-01T12:00:02Z ERROR connection refused",
	}, "\n")

	var lines []spec.LogLine
	err := scanStream(context.Background(), strings.NewReader(input), "api-pod-1", "app", func(l spec.LogLine) bool {
		lines = append(lines, l)
		return true
	})
	if err != nil {
		t.Fatalf("scanStream error = %v", err)
	}
	if len(lines) != 3 {
		t.Fatalf("len(lines) = %d, want 3", len(lines))
	}
	if lines[0].Replica != "api-pod-1" || lines[0].Container != "app" || lines[0].Level != "info" || lines[0].Message != "INFO booting" {
		t.Errorf("lines[0] = %+v", lines[0])
	}
	if lines[1].Level != "warn" {
		t.Errorf("lines[1].Level = %q, want warn", lines[1].Level)
	}
	if lines[2].Level != "error" {
		t.Errorf("lines[2].Level = %q, want error", lines[2].Level)
	}
}

func TestTailAndStreamWithFakeClientset(t *testing.T) {
	ctx := context.Background()

	cs := fake.NewClientset(
		&corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{
				Name:      "api-1",
				Namespace: "proj-prod",
				Labels:    map[string]string{LabelComponent: "api"},
			},
			Spec: corev1.PodSpec{
				Containers: []corev1.Container{{Name: "app"}},
			},
		},
		&corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{
				Name:      "api-2",
				Namespace: "proj-prod",
				Labels:    map[string]string{LabelComponent: "api"},
			},
			Spec: corev1.PodSpec{
				Containers: []corev1.Container{{Name: "app"}},
			},
		},
		&corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{
				Name:      "worker-1",
				Namespace: "proj-prod",
				Labels:    map[string]string{LabelComponent: "worker"},
			},
			Spec: corev1.PodSpec{
				Containers: []corev1.Container{{Name: "worker"}},
			},
		},
	)

	// Tail filtered by Replica only returns lines from api-2.
	lines, err := Tail(ctx, cs, "proj-prod", "api", spec.LogOptions{
		Replica: "api-2",
		Limit:   10,
	})
	if err != nil {
		t.Fatalf("Tail() error = %v", err)
	}
	for _, l := range lines {
		if l.Replica != "api-2" {
			t.Errorf("got line for replica %q, want api-2", l.Replica)
		}
		if l.Container != "app" {
			t.Errorf("got line for container %q, want app", l.Container)
		}
	}

	// Stream returns lines for matching replica and closes cleanly.
	ch, err := Stream(ctx, cs, "proj-prod", "api", spec.LogOptions{
		Replica: "api-1",
		Limit:   5,
	})
	if err != nil {
		t.Fatalf("Stream() error = %v", err)
	}
	for l := range ch {
		if l.Replica != "api-1" {
			t.Errorf("streamed line for replica %q, want api-1", l.Replica)
		}
	}

	// Nil clientset returns empty / closed cleanly.
	nilLines, err := Tail(ctx, nil, "proj-prod", "api", spec.LogOptions{})
	if err != nil || len(nilLines) != 0 {
		t.Fatalf("Tail(nil) = (%v, %v), want empty, nil", nilLines, err)
	}
	nilCh, err := Stream(ctx, nil, "proj-prod", "api", spec.LogOptions{})
	if err != nil {
		t.Fatalf("Stream(nil) error = %v", err)
	}
	if _, ok := <-nilCh; ok {
		t.Fatal("Stream(nil) channel should be closed")
	}
}

func TestTailAndStreamPropagateListError(t *testing.T) {
	boom := errors.New("list pods failed")
	cs := fake.NewClientset()
	cs.PrependReactor("list", "pods", func(k8stesting.Action) (bool, runtime.Object, error) {
		return true, nil, boom
	})

	if _, err := Tail(context.Background(), cs, "proj-prod", "api", spec.LogOptions{}); !errors.Is(err, boom) {
		t.Fatalf("Tail() err = %v, want %v", err, boom)
	}
	if _, err := Stream(context.Background(), cs, "proj-prod", "api", spec.LogOptions{}); !errors.Is(err, boom) {
		t.Fatalf("Stream() err = %v, want %v", err, boom)
	}
}
