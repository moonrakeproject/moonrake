package logs

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/rest"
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

func newMockLogClientset(t *testing.T, pods []corev1.Pod, logHandler func(w http.ResponseWriter, r *http.Request, pod, container string)) kubernetes.Interface {
	t.Helper()

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/pods") {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(corev1.PodList{
				TypeMeta: metav1.TypeMeta{APIVersion: "v1", Kind: "PodList"},
				Items:    pods,
			})
			return
		}
		if strings.HasSuffix(r.URL.Path, "/log") {
			// Path: /api/v1/namespaces/<ns>/pods/<pod>/log
			trimmed := strings.TrimSuffix(r.URL.Path, "/log")
			pod := trimmed[strings.LastIndex(trimmed, "/")+1:]
			container := r.URL.Query().Get("container")
			logHandler(w, r, pod, container)
			return
		}
		http.NotFound(w, r)
	}))
	t.Cleanup(srv.Close)

	cs, err := kubernetes.NewForConfig(&rest.Config{
		Host: srv.URL,
		ContentConfig: rest.ContentConfig{
			ContentType: "application/json",
		},
	})
	if err != nil {
		t.Fatalf("kubernetes.NewForConfig: %v", err)
	}
	return cs
}

func writeKubeStatus(w http.ResponseWriter, status metav1.Status) {
	status.TypeMeta = metav1.TypeMeta{APIVersion: "v1", Kind: "Status"}
	status.Status = metav1.StatusFailure
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(int(status.Code))
	_ = json.NewEncoder(w).Encode(status)
}

func testPod(name string, containers ...string) corev1.Pod {
	cs := make([]corev1.Container, 0, len(containers))
	for _, c := range containers {
		cs = append(cs, corev1.Container{Name: c})
	}
	return corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{
			Name:      name,
			Namespace: "proj-prod",
			Labels:    map[string]string{LabelComponent: "api"},
		},
		Spec: corev1.PodSpec{Containers: cs},
	}
}

func TestTailWithSelectorEmptyPods(t *testing.T) {
	cs := newMockLogClientset(t, nil, func(http.ResponseWriter, *http.Request, string, string) {
		t.Fatal("unexpected log request when no pods exist")
	})

	lines, err := TailWithSelector(context.Background(), cs, "proj-prod", "api", nil, spec.LogOptions{})
	if err != nil {
		t.Fatalf("TailWithSelector() error = %v, want nil", err)
	}
	if lines == nil {
		t.Fatal("TailWithSelector() returned nil slice, want empty non-nil slice")
	}
	if len(lines) != 0 {
		t.Fatalf("TailWithSelector() = %+v, want 0 lines", lines)
	}
}

func TestTailWithSelectorPartialFailureReturnsSucceededLogs(t *testing.T) {
	t.Run("failing container before succeeding container", func(t *testing.T) {
		pods := []corev1.Pod{testPod("api-1", "broken", "app")}
		cs := newMockLogClientset(t, pods, func(w http.ResponseWriter, _ *http.Request, _, container string) {
			if container == "broken" {
				writeKubeStatus(w, apierrors.NewServiceUnavailable("kubelet busy").ErrStatus)
				return
			}
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("2026-05-01T12:00:00Z INFO ready\n"))
		})

		lines, err := TailWithSelector(context.Background(), cs, "proj-prod", "api", nil, spec.LogOptions{})
		if err != nil {
			t.Fatalf("TailWithSelector() error = %v, want nil", err)
		}
		if len(lines) != 1 || lines[0].Container != "app" || lines[0].Message != "INFO ready" {
			t.Fatalf("TailWithSelector() lines = %+v, want 1 line from app", lines)
		}
	})

	t.Run("succeeding empty pod and failing pod", func(t *testing.T) {
		pods := []corev1.Pod{
			testPod("api-1", "app"),
			testPod("api-2", "app"),
		}
		cs := newMockLogClientset(t, pods, func(w http.ResponseWriter, _ *http.Request, pod, _ string) {
			if pod == "api-2" {
				writeKubeStatus(w, apierrors.NewInternalError(errors.New("kubelet unreachable")).ErrStatus)
				return
			}
			w.WriteHeader(http.StatusOK)
		})

		lines, err := TailWithSelector(context.Background(), cs, "proj-prod", "api", nil, spec.LogOptions{})
		if err != nil {
			t.Fatalf("TailWithSelector() error = %v, want nil", err)
		}
		if len(lines) != 0 {
			t.Fatalf("TailWithSelector() lines = %+v, want 0 lines", lines)
		}
	})
}

func TestTailWithSelectorContainerNotReadyReturnsEmpty(t *testing.T) {
	t.Run("waiting to start", func(t *testing.T) {
		pod := testPod("api-1", "app")
		pod.Status.Phase = corev1.PodPending
		cs := newMockLogClientset(t, []corev1.Pod{pod}, func(w http.ResponseWriter, _ *http.Request, _, _ string) {
			writeKubeStatus(w, apierrors.NewBadRequest(`container "app" in pod "api-1" is waiting to start: ContainerCreating`).ErrStatus)
		})

		lines, err := TailWithSelector(context.Background(), cs, "proj-prod", "api", nil, spec.LogOptions{})
		if err != nil {
			t.Fatalf("TailWithSelector() error = %v, want nil", err)
		}
		if lines == nil || len(lines) != 0 {
			t.Fatalf("TailWithSelector() lines = %#v, want empty non-nil slice", lines)
		}
	})

	t.Run("unscheduled pod without host", func(t *testing.T) {
		cs := newMockLogClientset(t, []corev1.Pod{testPod("api-1", "app")}, func(w http.ResponseWriter, _ *http.Request, _, _ string) {
			writeKubeStatus(w, apierrors.NewBadRequest(`pod "api-1" does not have a host assigned`).ErrStatus)
		})

		lines, err := TailWithSelector(context.Background(), cs, "proj-prod", "api", nil, spec.LogOptions{})
		if err != nil {
			t.Fatalf("TailWithSelector() error = %v, want nil", err)
		}
		if len(lines) != 0 {
			t.Fatalf("TailWithSelector() lines = %+v, want 0 lines", lines)
		}
	})

	t.Run("pending container does not mask real error on sibling container", func(t *testing.T) {
		pod := testPod("api-1", "init-waiting", "app")
		pod.Status.Phase = corev1.PodPending
		cs := newMockLogClientset(t, []corev1.Pod{pod}, func(w http.ResponseWriter, _ *http.Request, _, container string) {
			if container == "init-waiting" {
				writeKubeStatus(w, apierrors.NewBadRequest(`container "init-waiting" in pod "api-1" is waiting to start: ContainerCreating`).ErrStatus)
				return
			}
			writeKubeStatus(w, apierrors.NewInternalError(errors.New("kubelet unreachable")).ErrStatus)
		})

		_, err := TailWithSelector(context.Background(), cs, "proj-prod", "api", nil, spec.LogOptions{})
		if !apierrors.IsInternalError(err) {
			t.Fatalf("TailWithSelector() error = %v, want InternalError", err)
		}
	})

	t.Run("pending pod still surfaces 403 forbidden", func(t *testing.T) {
		pod := testPod("api-1", "app")
		pod.Status.Phase = corev1.PodPending
		cs := newMockLogClientset(t, []corev1.Pod{pod}, func(w http.ResponseWriter, _ *http.Request, _, _ string) {
			writeKubeStatus(w, apierrors.NewForbidden(schema.GroupResource{Resource: "pods/log"}, "api-1", errors.New("denied")).ErrStatus)
		})

		_, err := TailWithSelector(context.Background(), cs, "proj-prod", "api", nil, spec.LogOptions{})
		if !apierrors.IsForbidden(err) {
			t.Fatalf("TailWithSelector() error = %v, want Forbidden", err)
		}
	})
}

func TestTailWithSelectorTotalFailureReturnsFirstError(t *testing.T) {
	pods := []corev1.Pod{testPod("api-1", "c1", "c2")}
	cs := newMockLogClientset(t, pods, func(w http.ResponseWriter, _ *http.Request, _, container string) {
		if container == "c1" {
			writeKubeStatus(w, apierrors.NewServiceUnavailable("kubelet unavailable").ErrStatus)
			return
		}
		writeKubeStatus(w, apierrors.NewInternalError(errors.New("apiserver error")).ErrStatus)
	})

	lines, err := TailWithSelector(context.Background(), cs, "proj-prod", "api", nil, spec.LogOptions{})
	if err == nil {
		t.Fatal("TailWithSelector() error = nil, want first error")
	}
	if lines != nil {
		t.Fatalf("TailWithSelector() lines = %+v, want nil on error", lines)
	}
	if !apierrors.IsServiceUnavailable(err) {
		t.Fatalf("TailWithSelector() error = %v, want ServiceUnavailable (first error)", err)
	}
}

func TestTailWithSelectorAuthErrorsReturnImmediately(t *testing.T) {
	tests := []struct {
		name      string
		status    metav1.Status
		checkFunc func(error) bool
	}{
		{
			name:      "403 forbidden after earlier container succeeded",
			status:    apierrors.NewForbidden(schema.GroupResource{Resource: "pods/log"}, "api-1", errors.New("RBAC denied")).ErrStatus,
			checkFunc: apierrors.IsForbidden,
		},
		{
			name:      "401 unauthorized after earlier container succeeded",
			status:    apierrors.NewUnauthorized("invalid bearer token").ErrStatus,
			checkFunc: apierrors.IsUnauthorized,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			var calls atomic.Int32
			pods := []corev1.Pod{testPod("api-1", "ok", "denied", "never-reached")}
			cs := newMockLogClientset(t, pods, func(w http.ResponseWriter, _ *http.Request, _, container string) {
				calls.Add(1)
				switch container {
				case "ok":
					w.WriteHeader(http.StatusOK)
					_, _ = w.Write([]byte("2026-05-01T12:00:00Z INFO hello\n"))
				case "denied":
					writeKubeStatus(w, tc.status)
				case "never-reached":
					t.Error("expected TailWithSelector to stop immediately on auth error")
				}
			})

			lines, err := TailWithSelector(context.Background(), cs, "proj-prod", "api", nil, spec.LogOptions{})
			if !tc.checkFunc(err) {
				t.Fatalf("TailWithSelector() err = %v, did not match expected auth error", err)
			}
			if lines != nil {
				t.Fatalf("TailWithSelector() lines = %+v, want nil", lines)
			}
			if got := calls.Load(); got != 2 {
				t.Fatalf("log requests = %d, want 2", got)
			}
		})
	}
}

func TestTailWithSelectorContextErrorsReturnImmediately(t *testing.T) {
	t.Run("canceled", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()

		var calls atomic.Int32
		pods := []corev1.Pod{testPod("api-1", "ok", "cancel-me", "never-reached")}
		cs := newMockLogClientset(t, pods, func(w http.ResponseWriter, r *http.Request, _, container string) {
			calls.Add(1)
			switch container {
			case "ok":
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write([]byte("2026-05-01T12:00:00Z INFO ok\n"))
			case "cancel-me":
				cancel()
				<-r.Context().Done()
			case "never-reached":
				t.Error("expected TailWithSelector to stop immediately on canceled context")
			}
		})

		lines, err := TailWithSelector(ctx, cs, "proj-prod", "api", nil, spec.LogOptions{})
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("TailWithSelector() err = %v, want context.Canceled", err)
		}
		if lines != nil {
			t.Fatalf("TailWithSelector() lines = %+v, want nil", lines)
		}
		if got := calls.Load(); got != 2 {
			t.Fatalf("log requests = %d, want 2", got)
		}
	})

	t.Run("deadline exceeded", func(t *testing.T) {
		ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
		defer cancel()

		pods := []corev1.Pod{testPod("api-1", "slow", "never-reached")}
		cs := newMockLogClientset(t, pods, func(_ http.ResponseWriter, r *http.Request, _, container string) {
			if container == "never-reached" {
				t.Error("expected TailWithSelector to stop immediately on deadline exceeded")
				return
			}
			<-r.Context().Done()
		})

		lines, err := TailWithSelector(ctx, cs, "proj-prod", "api", nil, spec.LogOptions{})
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("TailWithSelector() err = %v, want context.DeadlineExceeded", err)
		}
		if lines != nil {
			t.Fatalf("TailWithSelector() lines = %+v, want nil", lines)
		}
	})
}
