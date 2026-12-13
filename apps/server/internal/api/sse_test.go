package api

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/moonrakeproject/moonrake/packages/core/driver"
)

// sseRecorder is a thread-safe http.ResponseWriter + http.Flusher that emits
// each flushed chunk on a channel for deterministic SSE testing.
type sseRecorder struct {
	mu       sync.Mutex
	header   http.Header
	status   int
	pending  bytes.Buffer
	flushed  chan string
	writeErr error
}

func newSSERecorder() *sseRecorder {
	return &sseRecorder{
		header:  make(http.Header),
		flushed: make(chan string, 64),
	}
}

func (r *sseRecorder) Header() http.Header { return r.header }

func (r *sseRecorder) WriteHeader(code int) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.status == 0 {
		r.status = code
	}
}

func (r *sseRecorder) Write(p []byte) (int, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.writeErr != nil {
		return 0, r.writeErr
	}
	if r.status == 0 {
		r.status = http.StatusOK
	}
	return r.pending.Write(p)
}

func (r *sseRecorder) Flush() {
	r.mu.Lock()
	chunk := r.pending.String()
	r.pending.Reset()
	r.mu.Unlock()
	if chunk != "" {
		r.flushed <- chunk
	}
}

func readSSEFrame(t *testing.T, ch <-chan string, timeout time.Duration) string {
	t.Helper()
	select {
	case frame := <-ch:
		return frame
	case <-time.After(timeout):
		t.Fatalf("timed out waiting for SSE frame after %v", timeout)
		return ""
	}
}

func decodeSSEData[T any](t *testing.T, frame string) T {
	t.Helper()
	raw, ok := strings.CutPrefix(frame, "data: ")
	if !ok || !strings.HasSuffix(raw, "\n\n") {
		t.Fatalf("SSE frame = %q, want \"data: <json>\\n\\n\"", frame)
	}
	raw = strings.TrimSuffix(raw, "\n\n")
	var out T
	if err := json.Unmarshal([]byte(raw), &out); err != nil {
		t.Fatalf("unmarshal SSE frame %q: %v", frame, err)
	}
	return out
}

func waitDone(t *testing.T, done <-chan error, timeout time.Duration) error {
	t.Helper()
	select {
	case err := <-done:
		return err
	case <-time.After(timeout):
		t.Fatalf("serveDebouncedSSE did not exit within %v", timeout)
		return nil
	}
}

func TestServeDebouncedSSE_InitialSnapshotAndHeaders(t *testing.T) {
	t.Parallel()

	rec := newSSERecorder()
	req := httptest.NewRequest(http.MethodGet, "/sse", nil)
	watchCh := make(chan driver.WatchEvent[string])

	state := map[string]int{"count": 1}
	done := make(chan error, 1)
	go func() {
		done <- serveDebouncedSSE(rec, req, debouncedSSEArgs[string]{
			watchCh:  watchCh,
			apply:    func(driver.WatchEvent[string]) bool { return false },
			snapshot: func() any { return state },
			debounce: 20 * time.Millisecond,
		})
	}()

	frame := readSSEFrame(t, rec.flushed, time.Second)
	got := decodeSSEData[map[string]int](t, frame)
	if got["count"] != 1 {
		t.Fatalf("initial snapshot = %v, want count=1", got)
	}

	close(watchCh)
	if err := waitDone(t, done, time.Second); err != nil {
		t.Fatalf("serveDebouncedSSE returned error: %v", err)
	}

	wantHeaders := map[string]string{
		"Content-Type":      "text/event-stream",
		"Cache-Control":     "no-cache",
		"Connection":        "keep-alive",
		"X-Accel-Buffering": "no",
	}
	for k, want := range wantHeaders {
		if got := rec.Header().Get(k); got != want {
			t.Errorf("header %s = %q, want %q", k, got, want)
		}
	}
}

func TestServeDebouncedSSE_CoalescesRapidEvents(t *testing.T) {
	t.Parallel()

	rec := newSSERecorder()
	req := httptest.NewRequest(http.MethodGet, "/sse", nil)
	watchCh := make(chan driver.WatchEvent[int], 16)

	current := 0
	done := make(chan error, 1)
	go func() {
		done <- serveDebouncedSSE(rec, req, debouncedSSEArgs[int]{
			watchCh: watchCh,
			apply: func(ev driver.WatchEvent[int]) bool {
				current = ev.Object
				return true
			},
			snapshot: func() any { return map[string]int{"v": current} },
			debounce: 80 * time.Millisecond,
		})
	}()

	// Initial snapshot.
	initVal := decodeSSEData[map[string]int](t, readSSEFrame(t, rec.flushed, time.Second))
	if initVal["v"] != 0 {
		t.Fatalf("initial v = %d, want 0", initVal["v"])
	}

	// Send a burst of rapid events; they should coalesce into a single flush with v=5.
	for i := 1; i <= 5; i++ {
		watchCh <- driver.WatchEvent[int]{Type: driver.WatchModified, Object: i}
	}

	coalesced := decodeSSEData[map[string]int](t, readSSEFrame(t, rec.flushed, time.Second))
	if coalesced["v"] != 5 {
		t.Fatalf("coalesced v = %d, want 5", coalesced["v"])
	}

	// A subsequent event after the debounce window flushes as a new snapshot.
	watchCh <- driver.WatchEvent[int]{Type: driver.WatchModified, Object: 6}
	next := decodeSSEData[map[string]int](t, readSSEFrame(t, rec.flushed, time.Second))
	if next["v"] != 6 {
		t.Fatalf("next v = %d, want 6", next["v"])
	}

	close(watchCh)
	if err := waitDone(t, done, time.Second); err != nil {
		t.Fatalf("serveDebouncedSSE returned error: %v", err)
	}

	// No extra frames should remain queued.
	select {
	case extra := <-rec.flushed:
		t.Fatalf("unexpected extra SSE frame: %q", extra)
	default:
	}
}

func TestServeDebouncedSSE_IgnoresNonMatchingEvents(t *testing.T) {
	t.Parallel()

	rec := newSSERecorder()
	req := httptest.NewRequest(http.MethodGet, "/sse", nil)
	watchCh := make(chan driver.WatchEvent[string], 8)

	current := "init"
	done := make(chan error, 1)
	go func() {
		done <- serveDebouncedSSE(rec, req, debouncedSSEArgs[string]{
			watchCh: watchCh,
			apply: func(ev driver.WatchEvent[string]) bool {
				if ev.Object == "ignore" {
					return false
				}
				current = ev.Object
				return true
			},
			snapshot: func() any { return current },
			debounce: 25 * time.Millisecond,
		})
	}()

	if got := decodeSSEData[string](t, readSSEFrame(t, rec.flushed, time.Second)); got != "init" {
		t.Fatalf("initial = %q, want %q", got, "init")
	}

	watchCh <- driver.WatchEvent[string]{Type: driver.WatchModified, Object: "ignore"}
	watchCh <- driver.WatchEvent[string]{Type: driver.WatchModified, Object: "ignore"}

	select {
	case unexpected := <-rec.flushed:
		t.Fatalf("received unexpected frame for ignored events: %q", unexpected)
	case <-time.After(80 * time.Millisecond):
	}

	// Matching event afterwards should still trigger a debounced snapshot.
	watchCh <- driver.WatchEvent[string]{Type: driver.WatchModified, Object: "accepted"}
	if got := decodeSSEData[string](t, readSSEFrame(t, rec.flushed, time.Second)); got != "accepted" {
		t.Fatalf("after accepted event = %q, want %q", got, "accepted")
	}

	close(watchCh)
	if err := waitDone(t, done, time.Second); err != nil {
		t.Fatalf("serveDebouncedSSE returned error: %v", err)
	}
}

func TestServeDebouncedSSE_ContextCancelExitsCleanly(t *testing.T) {
	t.Parallel()

	rec := newSSERecorder()
	ctx, cancel := context.WithCancel(t.Context())
	req := httptest.NewRequest(http.MethodGet, "/sse", nil).WithContext(ctx)
	watchCh := make(chan driver.WatchEvent[string])

	done := make(chan error, 1)
	go func() {
		done <- serveDebouncedSSE(rec, req, debouncedSSEArgs[string]{
			watchCh:  watchCh,
			apply:    func(driver.WatchEvent[string]) bool { return true },
			snapshot: func() any { return "ok" },
			debounce: 20 * time.Millisecond,
		})
	}()

	_ = readSSEFrame(t, rec.flushed, time.Second)
	cancel()
	if err := waitDone(t, done, time.Second); err != nil {
		t.Fatalf("serveDebouncedSSE returned error: %v", err)
	}
}

func TestServeDebouncedSSE_WatchCloseWhilePendingExitsCleanly(t *testing.T) {
	t.Parallel()

	rec := newSSERecorder()
	req := httptest.NewRequest(http.MethodGet, "/sse", nil)
	watchCh := make(chan driver.WatchEvent[int], 2)

	current := 0
	done := make(chan error, 1)
	go func() {
		done <- serveDebouncedSSE(rec, req, debouncedSSEArgs[int]{
			watchCh: watchCh,
			apply: func(ev driver.WatchEvent[int]) bool {
				current = ev.Object
				return true
			},
			snapshot: func() any { return current },
			debounce: 500 * time.Millisecond,
		})
	}()

	_ = readSSEFrame(t, rec.flushed, time.Second)
	watchCh <- driver.WatchEvent[int]{Type: driver.WatchModified, Object: 1}
	close(watchCh)

	if err := waitDone(t, done, time.Second); err != nil {
		t.Fatalf("serveDebouncedSSE returned error: %v", err)
	}
}

func TestServeDebouncedSSE_BusOnlyAndDualChannelBehavior(t *testing.T) {
	t.Parallel()

	t.Run("bus only exits when bus closes", func(t *testing.T) {
		t.Parallel()
		rec := newSSERecorder()
		req := httptest.NewRequest(http.MethodGet, "/sse", nil)
		busCh := make(chan driver.Message, 4)

		current := "empty"
		done := make(chan error, 1)
		go func() {
			done <- serveDebouncedSSE(rec, req, debouncedSSEArgs[string]{
				busCh: busCh,
				applyBus: func(msg driver.Message) bool {
					if string(msg.Data) == "bad" {
						return false
					}
					current = string(msg.Data)
					return true
				},
				snapshot: func() any { return current },
				debounce: 20 * time.Millisecond,
			})
		}()

		if got := decodeSSEData[string](t, readSSEFrame(t, rec.flushed, time.Second)); got != "empty" {
			t.Fatalf("initial = %q, want empty", got)
		}

		busCh <- driver.Message{Data: []byte("bad")}
		select {
		case unexpected := <-rec.flushed:
			t.Fatalf("received unexpected frame for ignored bus message: %q", unexpected)
		case <-time.After(60 * time.Millisecond):
		}

		busCh <- driver.Message{Data: []byte("updated")}
		if got := decodeSSEData[string](t, readSSEFrame(t, rec.flushed, time.Second)); got != "updated" {
			t.Fatalf("bus update = %q, want updated", got)
		}

		close(busCh)
		if err := waitDone(t, done, time.Second); err != nil {
			t.Fatalf("serveDebouncedSSE returned error: %v", err)
		}
	})

	t.Run("closing bus keeps watch stream alive", func(t *testing.T) {
		t.Parallel()
		rec := newSSERecorder()
		req := httptest.NewRequest(http.MethodGet, "/sse", nil)
		watchCh := make(chan driver.WatchEvent[string], 4)
		busCh := make(chan driver.Message, 4)

		current := "init"
		done := make(chan error, 1)
		go func() {
			done <- serveDebouncedSSE(rec, req, debouncedSSEArgs[string]{
				watchCh: watchCh,
				apply: func(ev driver.WatchEvent[string]) bool {
					current = ev.Object
					return true
				},
				busCh: busCh,
				applyBus: func(msg driver.Message) bool {
					current = string(msg.Data)
					return true
				},
				snapshot: func() any { return current },
				debounce: 20 * time.Millisecond,
			})
		}()

		_ = readSSEFrame(t, rec.flushed, time.Second)
		close(busCh)

		// Watch stream must remain active after bus closes.
		watchCh <- driver.WatchEvent[string]{Type: driver.WatchModified, Object: "from-watch"}
		if got := decodeSSEData[string](t, readSSEFrame(t, rec.flushed, time.Second)); got != "from-watch" {
			t.Fatalf("watch update after bus close = %q, want from-watch", got)
		}

		close(watchCh)
		if err := waitDone(t, done, time.Second); err != nil {
			t.Fatalf("serveDebouncedSSE returned error: %v", err)
		}
	})
}

func TestServeDebouncedSSE_Heartbeat(t *testing.T) {
	t.Parallel()

	rec := newSSERecorder()
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	req := httptest.NewRequest(http.MethodGet, "/sse", nil).WithContext(ctx)
	watchCh := make(chan driver.WatchEvent[string])

	done := make(chan error, 1)
	go func() {
		done <- serveDebouncedSSE(rec, req, debouncedSSEArgs[string]{
			watchCh:   watchCh,
			apply:     func(driver.WatchEvent[string]) bool { return false },
			snapshot:  func() any { return "init" },
			debounce:  50 * time.Millisecond,
			heartbeat: 25 * time.Millisecond,
		})
	}()

	_ = readSSEFrame(t, rec.flushed, time.Second)
	ping := readSSEFrame(t, rec.flushed, time.Second)
	if ping != ": ping\n\n" {
		t.Fatalf("heartbeat frame = %q, want %q", ping, ": ping\n\n")
	}

	cancel()
	if err := waitDone(t, done, time.Second); err != nil {
		t.Fatalf("serveDebouncedSSE returned error: %v", err)
	}
}

func TestServeDebouncedSSE_InitialWriteFailureExits(t *testing.T) {
	t.Parallel()

	rec := newSSERecorder()
	rec.writeErr = errors.New("broken pipe")
	req := httptest.NewRequest(http.MethodGet, "/sse", nil)
	watchCh := make(chan driver.WatchEvent[string])

	if err := serveDebouncedSSE(rec, req, debouncedSSEArgs[string]{
		watchCh:  watchCh,
		apply:    func(driver.WatchEvent[string]) bool { return false },
		snapshot: func() any { return "init" },
		debounce: 20 * time.Millisecond,
	}); err != nil {
		t.Fatalf("serveDebouncedSSE returned error: %v, want nil", err)
	}
}
