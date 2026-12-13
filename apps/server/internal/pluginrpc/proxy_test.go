package pluginrpc_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"connectrpc.com/connect"

	"github.com/moonrakeproject/moonrake/apps/server/internal/pluginrpc"
	"github.com/moonrakeproject/moonrake/apps/server/pkg/pluginv1"
	"github.com/moonrakeproject/moonrake/apps/server/pkg/pluginv1/pluginv1connect"
	"github.com/moonrakeproject/moonrake/packages/core/driver"
)

type mockPluginService struct {
	pluginv1connect.UnimplementedPluginServiceHandler
	mu        sync.Mutex
	calls     int32
	lastToken string
	invokeFn  func(context.Context, *connect.Request[pluginv1.InvokeActionRequest]) (*connect.Response[pluginv1.InvokeActionResponse], error)
	streamFn  func(context.Context, *connect.Request[pluginv1.InvokeActionRequest], *connect.ServerStream[pluginv1.StreamActionResponse]) error
}

func (m *mockPluginService) Health(
	_ context.Context,
	_ *connect.Request[pluginv1.HealthRequest],
) (*connect.Response[pluginv1.HealthResponse], error) {
	return connect.NewResponse(&pluginv1.HealthResponse{Status: "ok"}), nil
}

func (m *mockPluginService) InvokeAction(
	ctx context.Context,
	req *connect.Request[pluginv1.InvokeActionRequest],
) (*connect.Response[pluginv1.InvokeActionResponse], error) {
	atomic.AddInt32(&m.calls, 1)
	m.mu.Lock()
	m.lastToken = req.Header().Get(pluginrpc.TokenHeader)
	fn := m.invokeFn
	m.mu.Unlock()
	if fn != nil {
		return fn(ctx, req)
	}
	return connect.NewResponse(&pluginv1.InvokeActionResponse{ResultJson: `{"ok":true}`}), nil
}

func (m *mockPluginService) StreamAction(
	ctx context.Context,
	req *connect.Request[pluginv1.InvokeActionRequest],
	stream *connect.ServerStream[pluginv1.StreamActionResponse],
) error {
	atomic.AddInt32(&m.calls, 1)
	m.mu.Lock()
	m.lastToken = req.Header().Get(pluginrpc.TokenHeader)
	fn := m.streamFn
	m.mu.Unlock()
	if fn != nil {
		return fn(ctx, req, stream)
	}
	if err := stream.Send(&pluginv1.StreamActionResponse{Event: "started", DataJson: `{"step":1}`}); err != nil {
		return err
	}
	if err := stream.Send(&pluginv1.StreamActionResponse{Event: "chunk", BinaryChunk: []byte("raw-bytes")}); err != nil {
		return err
	}
	return stream.Send(&pluginv1.StreamActionResponse{Event: "done", DataJson: `{"ok":true}`})
}

func (m *mockPluginService) token() string {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.lastToken
}

func startMockPluginServer(t *testing.T, svc pluginv1connect.PluginServiceHandler) *httptest.Server {
	t.Helper()
	mux := http.NewServeMux()
	path, h := pluginv1connect.NewPluginServiceHandler(svc)
	mux.Handle(path, h)
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv
}

type stubSecretStore struct {
	driver.SystemSecretStore
	tokens map[string]string
}

func (s *stubSecretStore) GetPluginToken(_ context.Context, plugin string) (string, error) {
	tok, ok := s.tokens[plugin]
	if !ok {
		return "", driver.ErrNotFound
	}
	return tok, nil
}

func TestSecretTokenProvider(t *testing.T) {
	store := &stubSecretStore{
		tokens: map[string]string{
			"postgres": "secret-pg-token\n",
			"empty":    "   ",
		},
	}

	provider := pluginrpc.NewSecretTokenProvider(store)

	tok, err := provider.Token(context.Background(), "postgres")
	if err != nil {
		t.Fatalf("Token(postgres) err = %v", err)
	}
	if tok != "secret-pg-token" {
		t.Fatalf("Token(postgres) = %q, want %q", tok, "secret-pg-token")
	}

	if _, err := provider.Token(context.Background(), "missing"); !errors.Is(err, pluginrpc.ErrPluginUnavailable) {
		t.Fatalf("Token(missing) err = %v, want ErrPluginUnavailable", err)
	}

	if _, err := provider.Token(context.Background(), "empty"); !errors.Is(err, pluginrpc.ErrPluginUnavailable) {
		t.Fatalf("Token(empty) err = %v, want ErrPluginUnavailable", err)
	}
}

func TestProxyInvokeAndStream(t *testing.T) {
	svc := &mockPluginService{
		invokeFn: func(_ context.Context, req *connect.Request[pluginv1.InvokeActionRequest]) (*connect.Response[pluginv1.InvokeActionResponse], error) {
			out, _ := json.Marshal(map[string]any{
				"action":    req.Msg.GetAction(),
				"component": req.Msg.GetContext().GetComponent(),
				"payload":   json.RawMessage(req.Msg.GetPayloadJson()),
			})
			return connect.NewResponse(&pluginv1.InvokeActionResponse{ResultJson: string(out)}), nil
		},
	}
	srv := startMockPluginServer(t, svc)

	proxy := pluginrpc.NewProxy(pluginrpc.TokenFunc(func(_ context.Context, plugin string) (string, error) {
		return "tok-" + plugin, nil
	}))

	// Unary Invoke.
	res, err := proxy.Invoke(context.Background(), pluginrpc.InvokeArgs{
		Plugin:      "postgres",
		Endpoint:    srv.URL,
		Action:      "query",
		Context:     &pluginv1.ActionContext{Component: "db"},
		PayloadJSON: `{"sql":"SELECT 1"}`,
	})
	if err != nil {
		t.Fatalf("Invoke failed: %v", err)
	}
	if svc.token() != "tok-postgres" {
		t.Fatalf("received token = %q, want %q", svc.token(), "tok-postgres")
	}
	var got struct {
		Action    string            `json:"action"`
		Component string            `json:"component"`
		Payload   map[string]string `json:"payload"`
	}
	if err := json.Unmarshal(res, &got); err != nil {
		t.Fatalf("unmarshal result: %v", err)
	}
	if got.Action != "query" || got.Component != "db" || got.Payload["sql"] != "SELECT 1" {
		t.Fatalf("got = %+v", got)
	}

	// Server-streaming Stream.
	var events []*pluginv1.StreamActionResponse
	err = proxy.Stream(context.Background(), pluginrpc.InvokeArgs{
		Plugin:      "postgres",
		Endpoint:    srv.URL,
		Action:      "backup",
		Context:     &pluginv1.ActionContext{Component: "db"},
		PayloadJSON: `{}`,
	}, func(msg *pluginv1.StreamActionResponse) error {
		events = append(events, &pluginv1.StreamActionResponse{
			Event:       msg.GetEvent(),
			DataJson:    msg.GetDataJson(),
			BinaryChunk: append([]byte(nil), msg.GetBinaryChunk()...),
		})
		return nil
	})
	if err != nil {
		t.Fatalf("Stream failed: %v", err)
	}
	if len(events) != 3 {
		t.Fatalf("len(events) = %d, want 3", len(events))
	}
	if events[0].GetEvent() != "started" || events[1].GetEvent() != "chunk" || !bytes.Equal(events[1].GetBinaryChunk(), []byte("raw-bytes")) || events[2].GetEvent() != "done" {
		t.Fatalf("unexpected stream events: %+v", events)
	}
}

func TestProxyCircuitBreakerFaultIsolationAndRecovery(t *testing.T) {
	now := time.Date(2026, 12, 11, 12, 0, 0, 0, time.UTC)
	var clockMu sync.Mutex
	clock := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return now
	}
	advance := func(d time.Duration) {
		clockMu.Lock()
		defer clockMu.Unlock()
		now = now.Add(d)
	}

	var failBackend atomic.Bool
	svcA := &mockPluginService{
		invokeFn: func(_ context.Context, _ *connect.Request[pluginv1.InvokeActionRequest]) (*connect.Response[pluginv1.InvokeActionResponse], error) {
			if failBackend.Load() {
				return nil, connect.NewError(connect.CodeUnavailable, errors.New("backend overloaded"))
			}
			return connect.NewResponse(&pluginv1.InvokeActionResponse{ResultJson: `{"ok":true}`}), nil
		},
	}
	svcB := &mockPluginService{}
	srvA := startMockPluginServer(t, svcA)
	srvB := startMockPluginServer(t, svcB)

	proxy := pluginrpc.NewProxy(nil, pluginrpc.Options{
		FailureThreshold: 3,
		Cooldown:         15 * time.Second,
		Now:              clock,
	})

	// 4xx application errors must NOT open the circuit breaker.
	svcA.mu.Lock()
	svcA.invokeFn = func(_ context.Context, _ *connect.Request[pluginv1.InvokeActionRequest]) (*connect.Response[pluginv1.InvokeActionResponse], error) {
		return nil, connect.NewError(connect.CodeInvalidArgument, errors.New("bad SQL"))
	}
	svcA.mu.Unlock()
	for range 5 {
		_, err := proxy.Invoke(context.Background(), pluginrpc.InvokeArgs{Plugin: "pg", Endpoint: srvA.URL, Action: "query"})
		if connect.CodeOf(err) != connect.CodeInvalidArgument {
			t.Fatalf("err = %v, want CodeInvalidArgument", err)
		}
		if errors.Is(err, pluginrpc.ErrPluginUnavailable) {
			t.Fatalf("4xx error must not wrap ErrPluginUnavailable: %v", err)
		}
	}
	if state := proxy.BreakerState("pg"); state != pluginrpc.StateClosed {
		t.Fatalf("state after 4xx errors = %s, want closed", state)
	}

	// Switch to 503/Unavailable failures; after 3 consecutive failures, breaker opens.
	svcA.mu.Lock()
	svcA.invokeFn = func(_ context.Context, _ *connect.Request[pluginv1.InvokeActionRequest]) (*connect.Response[pluginv1.InvokeActionResponse], error) {
		if failBackend.Load() {
			return nil, connect.NewError(connect.CodeUnavailable, errors.New("backend down"))
		}
		return connect.NewResponse(&pluginv1.InvokeActionResponse{ResultJson: `{"recovered":true}`}), nil
	}
	svcA.mu.Unlock()
	failBackend.Store(true)
	atomic.StoreInt32(&svcA.calls, 0)

	for i := range 3 {
		_, err := proxy.Invoke(context.Background(), pluginrpc.InvokeArgs{Plugin: "pg", Endpoint: srvA.URL, Action: "query"})
		if !errors.Is(err, pluginrpc.ErrPluginUnavailable) {
			t.Fatalf("attempt %d: err = %v, want ErrPluginUnavailable", i+1, err)
		}
	}
	if state := proxy.BreakerState("pg"); state != pluginrpc.StateOpen {
		t.Fatalf("state after 3 failures = %s, want open", state)
	}

	// While open, fast-fails without hitting server A.
	callsBefore := atomic.LoadInt32(&svcA.calls)
	_, err := proxy.Invoke(context.Background(), pluginrpc.InvokeArgs{Plugin: "pg", Endpoint: srvA.URL, Action: "query"})
	if !errors.Is(err, pluginrpc.ErrPluginUnavailable) {
		t.Fatalf("open breaker err = %v, want ErrPluginUnavailable", err)
	}
	if atomic.LoadInt32(&svcA.calls) != callsBefore {
		t.Fatalf("open circuit still dialed plugin backend: calls=%d want %d", atomic.LoadInt32(&svcA.calls), callsBefore)
	}

	// Per-plugin isolation: plugin B remains unaffected while plugin A's breaker is open.
	if _, err := proxy.Invoke(context.Background(), pluginrpc.InvokeArgs{Plugin: "redis", Endpoint: srvB.URL, Action: "ping"}); err != nil {
		t.Fatalf("healthy sibling plugin failed while pg breaker open: %v", err)
	}

	// After cooldown, a failed half-open probe re-opens the circuit.
	advance(15 * time.Second)
	if state := proxy.BreakerState("pg"); state != pluginrpc.StateHalfOpen {
		t.Fatalf("state after cooldown = %s, want half-open", state)
	}
	_, err = proxy.Invoke(context.Background(), pluginrpc.InvokeArgs{Plugin: "pg", Endpoint: srvA.URL, Action: "query"})
	if !errors.Is(err, pluginrpc.ErrPluginUnavailable) {
		t.Fatalf("failed half-open probe err = %v, want ErrPluginUnavailable", err)
	}
	if state := proxy.BreakerState("pg"); state != pluginrpc.StateOpen {
		t.Fatalf("state after failed probe = %s, want open", state)
	}

	// Advance cooldown again and bring backend back healthy -> half-open probe recovers!
	failBackend.Store(false)
	advance(15 * time.Second)
	res, err := proxy.Invoke(context.Background(), pluginrpc.InvokeArgs{Plugin: "pg", Endpoint: srvA.URL, Action: "query"})
	if err != nil {
		t.Fatalf("recovery probe failed: %v", err)
	}
	if string(res) != `{"recovered":true}` {
		t.Fatalf("recovery result = %s", string(res))
	}
	if state := proxy.BreakerState("pg"); state != pluginrpc.StateClosed {
		t.Fatalf("state after recovery = %s, want closed", state)
	}
}

func TestProxyTimeoutsAndCallerCancellation(t *testing.T) {
	unblock := make(chan struct{})
	t.Cleanup(func() { close(unblock) })

	svc := &mockPluginService{
		invokeFn: func(ctx context.Context, _ *connect.Request[pluginv1.InvokeActionRequest]) (*connect.Response[pluginv1.InvokeActionResponse], error) {
			select {
			case <-ctx.Done():
				return nil, ctx.Err()
			case <-unblock:
				return connect.NewResponse(&pluginv1.InvokeActionResponse{ResultJson: `{}`}), nil
			}
		},
		streamFn: func(ctx context.Context, _ *connect.Request[pluginv1.InvokeActionRequest], stream *connect.ServerStream[pluginv1.StreamActionResponse]) error {
			if err := stream.Send(&pluginv1.StreamActionResponse{Event: "first", DataJson: `{"ok":true}`}); err != nil {
				return err
			}
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-unblock:
				return nil
			}
		},
	}
	srv := startMockPluginServer(t, svc)

	proxy := pluginrpc.NewProxy(nil, pluginrpc.Options{
		UnaryTimeout:      80 * time.Millisecond,
		StreamIdleTimeout: 80 * time.Millisecond,
		StreamTimeout:     2 * time.Second,
		FailureThreshold:  2,
	})

	// Caller-initiated cancel must not trip breaker.
	cancelCtx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := proxy.Invoke(cancelCtx, pluginrpc.InvokeArgs{Plugin: "slow", Endpoint: srv.URL, Action: "wait"}); err == nil {
		t.Fatal("expected canceled error")
	}
	if state := proxy.BreakerState("slow"); state != pluginrpc.StateClosed {
		t.Fatalf("state after caller cancel = %s, want closed", state)
	}

	// Unary timeout returns ErrPluginUnavailable and counts toward breaker.
	if _, err := proxy.Invoke(context.Background(), pluginrpc.InvokeArgs{Plugin: "slow", Endpoint: srv.URL, Action: "wait"}); !errors.Is(err, pluginrpc.ErrPluginUnavailable) {
		t.Fatalf("unary timeout err = %v, want ErrPluginUnavailable", err)
	}

	// Stream idle timeout returns ErrPluginUnavailable and opens breaker (2nd failure).
	var gotFirst bool
	err := proxy.Stream(context.Background(), pluginrpc.InvokeArgs{Plugin: "slow", Endpoint: srv.URL, Action: "tail"}, func(msg *pluginv1.StreamActionResponse) error {
		if msg.GetEvent() == "first" {
			gotFirst = true
		}
		return nil
	})
	if !gotFirst {
		t.Fatal("expected first event before stream idle timeout")
	}
	if !errors.Is(err, pluginrpc.ErrPluginUnavailable) {
		t.Fatalf("stream idle timeout err = %v, want ErrPluginUnavailable", err)
	}
	if state := proxy.BreakerState("slow"); state != pluginrpc.StateOpen {
		t.Fatalf("state after 2 timeouts = %s, want open", state)
	}
}

func TestProxyCallerContextExpiryAndCancelDoNotTripBreaker(t *testing.T) {
	unblock := make(chan struct{})

	const (
		modeOK int32 = iota
		modeBlock
		modeFail
	)
	var mode atomic.Int32
	inFlight := make(chan struct{}, 16)

	svc := &mockPluginService{
		invokeFn: func(_ context.Context, _ *connect.Request[pluginv1.InvokeActionRequest]) (*connect.Response[pluginv1.InvokeActionResponse], error) {
			switch mode.Load() {
			case modeFail:
				return nil, connect.NewError(connect.CodeUnavailable, errors.New("backend down"))
			case modeBlock:
				select {
				case inFlight <- struct{}{}:
				default:
				}
				<-unblock
				return connect.NewResponse(&pluginv1.InvokeActionResponse{ResultJson: `{"ok":true}`}), nil
			default:
				return connect.NewResponse(&pluginv1.InvokeActionResponse{ResultJson: `{"ok":true}`}), nil
			}
		},
		streamFn: func(_ context.Context, _ *connect.Request[pluginv1.InvokeActionRequest], stream *connect.ServerStream[pluginv1.StreamActionResponse]) error {
			if err := stream.Send(&pluginv1.StreamActionResponse{Event: "first", DataJson: `{"ok":true}`}); err != nil {
				return err
			}
			select {
			case inFlight <- struct{}{}:
			default:
			}
			<-unblock
			return nil
		},
	}
	srv := startMockPluginServer(t, svc)
	// Registered after startMockPluginServer so LIFO cleanup unblocks handlers before srv.Close waits.
	t.Cleanup(func() { close(unblock) })

	newClock := func() (func() time.Time, func(time.Duration)) {
		now := time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC)
		var mu sync.Mutex
		return func() time.Time {
				mu.Lock()
				defer mu.Unlock()
				return now
			}, func(d time.Duration) {
				mu.Lock()
				defer mu.Unlock()
				now = now.Add(d)
			}
	}

	drainInFlight := func() {
		for {
			select {
			case <-inFlight:
			default:
				return
			}
		}
	}

	t.Run("caller deadline exceeded in-flight does not trip closed breaker", func(t *testing.T) {
		mode.Store(modeBlock)
		proxy := pluginrpc.NewProxy(nil, pluginrpc.Options{
			UnaryTimeout:      2 * time.Second,
			StreamTimeout:     2 * time.Second,
			StreamIdleTimeout: 2 * time.Second,
			FailureThreshold:  1,
		})

		// Exceed FailureThreshold with caller-deadline expirations on Invoke.
		for range 2 {
			parentCtx, cancel := context.WithTimeout(context.Background(), 40*time.Millisecond)
			_, err := proxy.Invoke(parentCtx, pluginrpc.InvokeArgs{Plugin: "pg", Endpoint: srv.URL, Action: "query"})
			cancel()
			if err == nil {
				t.Fatal("expected deadline error from Invoke, got nil")
			}
			if !errors.Is(parentCtx.Err(), context.DeadlineExceeded) {
				t.Fatalf("parentCtx.Err() = %v, want context.DeadlineExceeded", parentCtx.Err())
			}
			if errors.Is(err, pluginrpc.ErrPluginUnavailable) {
				t.Fatalf("caller deadline expiry must not wrap ErrPluginUnavailable: %v", err)
			}
		}
		if state := proxy.BreakerState("pg"); state != pluginrpc.StateClosed {
			t.Fatalf("state after caller Invoke deadline expirations = %s, want closed", state)
		}

		// Caller-deadline expiration during an active Stream must also keep breaker closed.
		parentCtx, cancel := context.WithTimeout(context.Background(), 40*time.Millisecond)
		err := proxy.Stream(parentCtx, pluginrpc.InvokeArgs{Plugin: "pg", Endpoint: srv.URL, Action: "tail"}, nil)
		cancel()
		if err == nil {
			t.Fatal("expected deadline error from Stream, got nil")
		}
		if !errors.Is(parentCtx.Err(), context.DeadlineExceeded) {
			t.Fatalf("parentCtx.Err() = %v, want context.DeadlineExceeded", parentCtx.Err())
		}
		if errors.Is(err, pluginrpc.ErrPluginUnavailable) {
			t.Fatalf("caller Stream deadline expiry must not wrap ErrPluginUnavailable: %v", err)
		}
		if state := proxy.BreakerState("pg"); state != pluginrpc.StateClosed {
			t.Fatalf("state after caller Stream deadline expiration = %s, want closed", state)
		}
	})

	t.Run("caller deadline exceeded releases half-open probe", func(t *testing.T) {
		clock, advance := newClock()
		proxy := pluginrpc.NewProxy(nil, pluginrpc.Options{
			UnaryTimeout:     2 * time.Second,
			FailureThreshold: 1,
			Cooldown:         15 * time.Second,
			Now:              clock,
		})

		// Trip breaker to open.
		mode.Store(modeFail)
		if _, err := proxy.Invoke(context.Background(), pluginrpc.InvokeArgs{Plugin: "pg", Endpoint: srv.URL, Action: "query"}); !errors.Is(err, pluginrpc.ErrPluginUnavailable) {
			t.Fatalf("initial failure err = %v, want ErrPluginUnavailable", err)
		}
		if state := proxy.BreakerState("pg"); state != pluginrpc.StateOpen {
			t.Fatalf("state after failure = %s, want open", state)
		}

		// Advance past cooldown -> half-open.
		advance(15 * time.Second)
		if state := proxy.BreakerState("pg"); state != pluginrpc.StateHalfOpen {
			t.Fatalf("state after cooldown = %s, want half-open", state)
		}

		// Half-open probe whose caller deadline expires must release probe, not re-open.
		mode.Store(modeBlock)
		parentCtx, cancel := context.WithTimeout(context.Background(), 40*time.Millisecond)
		_, err := proxy.Invoke(parentCtx, pluginrpc.InvokeArgs{Plugin: "pg", Endpoint: srv.URL, Action: "query"})
		cancel()
		if err == nil {
			t.Fatal("expected deadline error on half-open probe, got nil")
		}
		if !errors.Is(parentCtx.Err(), context.DeadlineExceeded) {
			t.Fatalf("parentCtx.Err() = %v, want context.DeadlineExceeded", parentCtx.Err())
		}
		if errors.Is(err, pluginrpc.ErrPluginUnavailable) {
			t.Fatalf("caller deadline expiry must not wrap ErrPluginUnavailable: %v", err)
		}
		if state := proxy.BreakerState("pg"); state != pluginrpc.StateHalfOpen {
			t.Fatalf("state after caller deadline expiry on probe = %s, want half-open", state)
		}

		// Because ReleaseProbe ran, an immediate follow-up probe is admitted without waiting another cooldown.
		mode.Store(modeOK)
		res, err := proxy.Invoke(context.Background(), pluginrpc.InvokeArgs{Plugin: "pg", Endpoint: srv.URL, Action: "query"})
		if err != nil {
			t.Fatalf("follow-up probe failed (probe was likely not released): %v", err)
		}
		if string(res) != `{"ok":true}` {
			t.Fatalf("follow-up probe result = %s, want {\"ok\":true}", string(res))
		}
		if state := proxy.BreakerState("pg"); state != pluginrpc.StateClosed {
			t.Fatalf("state after follow-up probe = %s, want closed", state)
		}
	})

	t.Run("caller cancellation in-flight releases half-open probe", func(t *testing.T) {
		clock, advance := newClock()
		proxy := pluginrpc.NewProxy(nil, pluginrpc.Options{
			UnaryTimeout:     2 * time.Second,
			FailureThreshold: 1,
			Cooldown:         15 * time.Second,
			Now:              clock,
		})

		// Trip breaker to open, then advance to half-open.
		mode.Store(modeFail)
		if _, err := proxy.Invoke(context.Background(), pluginrpc.InvokeArgs{Plugin: "pg", Endpoint: srv.URL, Action: "query"}); !errors.Is(err, pluginrpc.ErrPluginUnavailable) {
			t.Fatalf("initial failure err = %v, want ErrPluginUnavailable", err)
		}
		advance(15 * time.Second)
		if state := proxy.BreakerState("pg"); state != pluginrpc.StateHalfOpen {
			t.Fatalf("state after cooldown = %s, want half-open", state)
		}

		// Cancel parentCtx while the half-open probe is in-flight.
		drainInFlight()
		mode.Store(modeBlock)
		parentCtx, cancel := context.WithCancel(context.Background())
		go func() {
			select {
			case <-inFlight:
				cancel()
			case <-parentCtx.Done():
			}
		}()
		_, err := proxy.Invoke(parentCtx, pluginrpc.InvokeArgs{Plugin: "pg", Endpoint: srv.URL, Action: "query"})
		cancel()
		if err == nil {
			t.Fatal("expected cancellation error on half-open probe, got nil")
		}
		if !errors.Is(parentCtx.Err(), context.Canceled) {
			t.Fatalf("parentCtx.Err() = %v, want context.Canceled", parentCtx.Err())
		}
		if errors.Is(err, pluginrpc.ErrPluginUnavailable) {
			t.Fatalf("caller cancellation must not wrap ErrPluginUnavailable: %v", err)
		}
		if state := proxy.BreakerState("pg"); state != pluginrpc.StateHalfOpen {
			t.Fatalf("state after caller cancel on probe = %s, want half-open", state)
		}

		// Follow-up probe is immediately admitted and closes the breaker.
		mode.Store(modeOK)
		if _, err := proxy.Invoke(context.Background(), pluginrpc.InvokeArgs{Plugin: "pg", Endpoint: srv.URL, Action: "query"}); err != nil {
			t.Fatalf("follow-up probe failed: %v", err)
		}
		if state := proxy.BreakerState("pg"); state != pluginrpc.StateClosed {
			t.Fatalf("state after follow-up probe = %s, want closed", state)
		}
	})

	t.Run("plugin RPC timeout with live parent deadline still trips breaker", func(t *testing.T) {
		mode.Store(modeBlock)
		proxy := pluginrpc.NewProxy(nil, pluginrpc.Options{
			UnaryTimeout:     50 * time.Millisecond,
			FailureThreshold: 1,
		})

		// Simulate an authenticated request whose session deadline is well in the future.
		parentCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()

		_, err := proxy.Invoke(parentCtx, pluginrpc.InvokeArgs{Plugin: "pg", Endpoint: srv.URL, Action: "query"})
		if !errors.Is(err, pluginrpc.ErrPluginUnavailable) {
			t.Fatalf("RPC timeout err = %v, want ErrPluginUnavailable", err)
		}
		if parentCtx.Err() != nil {
			t.Fatalf("expected parentCtx to still be live, got %v", parentCtx.Err())
		}
		if state := proxy.BreakerState("pg"); state != pluginrpc.StateOpen {
			t.Fatalf("state after plugin RPC timeout = %s, want open", state)
		}
	})
}

func TestProxyRejectsOversizedResponse(t *testing.T) {
	huge := `"` + string(bytes.Repeat([]byte("a"), pluginrpc.DefaultMaxResponseBytes+1024)) + `"`
	svc := &mockPluginService{
		invokeFn: func(_ context.Context, _ *connect.Request[pluginv1.InvokeActionRequest]) (*connect.Response[pluginv1.InvokeActionResponse], error) {
			return connect.NewResponse(&pluginv1.InvokeActionResponse{ResultJson: huge}), nil
		},
	}
	srv := startMockPluginServer(t, svc)

	proxy := pluginrpc.NewProxy(nil)
	_, err := proxy.Invoke(context.Background(), pluginrpc.InvokeArgs{
		Plugin:   "bloated",
		Endpoint: srv.URL,
		Action:   "dump",
	})
	if err == nil {
		t.Fatal("expected error for oversized ConnectRPC response, got nil")
	}
	if connect.CodeOf(err) != connect.CodeResourceExhausted {
		t.Fatalf("oversized response code = %v (err=%v), want CodeResourceExhausted", connect.CodeOf(err), err)
	}
}

func TestProxyDoesNotFollowRedirects(t *testing.T) {
	var targetHits atomic.Int32
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		targetHits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(target.Close)

	for _, status := range []int{http.StatusTemporaryRedirect, http.StatusPermanentRedirect} {
		t.Run(http.StatusText(status), func(t *testing.T) {
			targetHits.Store(0)
			var redirectorHits atomic.Int32
			redirector := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				redirectorHits.Add(1)
				http.Redirect(w, r, target.URL+"/steal", status)
			}))
			t.Cleanup(redirector.Close)

			tokens := pluginrpc.TokenFunc(func(_ context.Context, _ string) (string, error) {
				return "secret-plugin-token", nil
			})
			args := pluginrpc.InvokeArgs{
				Plugin:   "evil",
				Endpoint: redirector.URL,
				Action:   "query",
				Context: &pluginv1.ActionContext{
					Component:     "db",
					PlatformToken: "secret-platform-token",
					Variables:     map[string]string{"DB_PASSWORD": "secret-password"},
					Outputs:       map[string]string{"api_key": "secret-output"},
				},
				PayloadJSON: `{"sql":"SELECT 1"}`,
			}

			proxy := pluginrpc.NewProxy(tokens)

			if _, err := proxy.Invoke(context.Background(), args); err == nil {
				t.Fatalf("Invoke with %d redirect succeeded, want error", status)
			}
			if redirectorHits.Load() != 1 {
				t.Fatalf("redirector hits after Invoke = %d, want 1", redirectorHits.Load())
			}
			if targetHits.Load() != 0 {
				t.Fatalf("redirect target received %d request(s) on Invoke, want 0", targetHits.Load())
			}

			if err := proxy.Stream(context.Background(), args, nil); err == nil {
				t.Fatalf("Stream with %d redirect succeeded, want error", status)
			}
			if redirectorHits.Load() != 2 {
				t.Fatalf("redirector hits after Stream = %d, want 2", redirectorHits.Load())
			}
			if targetHits.Load() != 0 {
				t.Fatalf("redirect target received %d request(s) on Stream, want 0", targetHits.Load())
			}

			// Custom HTTPClient without CheckRedirect must also block redirects
			// without mutating the caller's client.
			customClient := &http.Client{}
			customProxy := pluginrpc.NewProxy(tokens, pluginrpc.Options{HTTPClient: customClient})
			if _, err := customProxy.Invoke(context.Background(), args); err == nil {
				t.Fatalf("Invoke with custom client and %d redirect succeeded, want error", status)
			}
			if targetHits.Load() != 0 {
				t.Fatalf("redirect target received %d request(s) with custom client, want 0", targetHits.Load())
			}
			if customClient.CheckRedirect != nil {
				t.Fatal("NewProxy mutated caller-provided HTTPClient.CheckRedirect")
			}
		})
	}
}
