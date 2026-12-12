// Package pluginrpc proxies unary and server-streaming plugin actions over
// ConnectRPC with per-plugin token injection, timeouts, and circuit-breaker
// fault isolation.
package pluginrpc

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync/atomic"
	"time"

	"connectrpc.com/connect"
	corev1 "k8s.io/api/core/v1"
	k8serrors "k8s.io/apimachinery/pkg/api/errors"
	"sigs.k8s.io/controller-runtime/pkg/client"

	moonrakev1alpha1 "github.com/moonrakeproject/moonrake/apps/operator/api/v1alpha1"

	"github.com/moonrakeproject/moonrake/apps/backend/pkg/pluginv1"
	"github.com/moonrakeproject/moonrake/apps/backend/pkg/pluginv1/pluginv1connect"
)

const (
	// TokenHeader carries the operator-generated shared secret on every
	// ConnectRPC request to a plugin backend.
	TokenHeader = "X-Moonrake-Plugin-Token"

	// TokenSecretName is the Secret in moonrake-plugin-<name> holding the
	// shared token for TokenHeader.
	TokenSecretName = "moonrake-plugin-token"
	// TokenSecretKey is the data key inside TokenSecretName.
	TokenSecretKey = "token"

	// DefaultConnectTimeout caps TCP dial and TLS handshake latency to a plugin
	// backend.
	DefaultConnectTimeout = 3 * time.Second
	// DefaultUnaryTimeout caps unary InvokeAction calls.
	DefaultUnaryTimeout = 30 * time.Second
	// DefaultStreamTimeout caps the total lifetime of a StreamAction call.
	DefaultStreamTimeout = 5 * time.Minute
	// DefaultStreamIdleTimeout cancels a StreamAction call if no event is
	// received within this duration.
	DefaultStreamIdleTimeout = 5 * time.Minute
	// DefaultMaxResponseBytes caps ConnectRPC response message sizes from
	// plugin backends so a misbehaving plugin cannot OOM the backend.
	DefaultMaxResponseBytes = 16 * 1024 * 1024
)

// ErrPluginUnavailable indicates the target plugin backend is unreachable,
// timed out, missing its runtime token, or fast-failed by its circuit breaker.
var ErrPluginUnavailable = errors.New("plugin backend unavailable")

// TokenProvider returns the shared X-Moonrake-Plugin-Token for a plugin.
type TokenProvider interface {
	Token(ctx context.Context, plugin string) (string, error)
}

// TokenFunc adapts a function to TokenProvider.
type TokenFunc func(ctx context.Context, plugin string) (string, error)

func (f TokenFunc) Token(ctx context.Context, plugin string) (string, error) {
	return f(ctx, plugin)
}

// KubeTokenProvider reads moonrake-plugin-<name>/moonrake-plugin-token using
// the backend's Kubernetes reader.
type KubeTokenProvider struct {
	Reader client.Reader
}

func (p *KubeTokenProvider) Token(ctx context.Context, plugin string) (string, error) {
	if p == nil || p.Reader == nil {
		return "", fmt.Errorf("%w: plugin token reader is not configured", ErrPluginUnavailable)
	}
	var secret corev1.Secret
	key := client.ObjectKey{
		Namespace: moonrakev1alpha1.PluginNamespace(plugin),
		Name:      TokenSecretName,
	}
	if err := p.Reader.Get(ctx, key, &secret); err != nil {
		if k8serrors.IsNotFound(err) {
			return "", fmt.Errorf("%w: plugin token secret %s/%s not found", ErrPluginUnavailable, key.Namespace, key.Name)
		}
		return "", fmt.Errorf("read plugin token secret %s/%s: %w", key.Namespace, key.Name, err)
	}
	token := strings.TrimSpace(string(secret.Data[TokenSecretKey]))
	if token == "" {
		return "", fmt.Errorf("%w: plugin token secret %s/%s has empty %q key", ErrPluginUnavailable, key.Namespace, key.Name, TokenSecretKey)
	}
	return token, nil
}

// InvokeArgs describes a single unary or streaming plugin action invocation.
type InvokeArgs struct {
	Plugin      string
	Endpoint    string
	Action      string
	Context     *pluginv1.ActionContext
	PayloadJSON string
}

// ActionProxy forwards unary and streaming plugin actions to a plugin backend.
type ActionProxy interface {
	Invoke(ctx context.Context, args InvokeArgs) ([]byte, error)
	Stream(ctx context.Context, args InvokeArgs, onEvent func(*pluginv1.StreamActionResponse) error) error
}

// Options configures a Proxy constructed with NewProxy.
type Options struct {
	// HTTPClient overrides the default HTTP client built with ConnectTimeout.
	HTTPClient        *http.Client
	ConnectTimeout    time.Duration
	UnaryTimeout      time.Duration
	StreamTimeout     time.Duration
	StreamIdleTimeout time.Duration
	FailureThreshold  int
	Cooldown          time.Duration
	Now               func() time.Time
}

// Proxy calls plugin ConnectRPC backends with token injection, timeouts, and
// per-plugin circuit breaking.
type Proxy struct {
	httpClient        *http.Client
	tokens            TokenProvider
	breaker           *CircuitBreaker
	unaryTimeout      time.Duration
	streamTimeout     time.Duration
	streamIdleTimeout time.Duration
}

// NewProxy constructs a Proxy using tokens and optional configuration overrides.
func NewProxy(tokens TokenProvider, opts ...Options) *Proxy {
	var cfg Options
	if len(opts) > 0 {
		cfg = opts[0]
	}
	connectTimeout := cfg.ConnectTimeout
	if connectTimeout <= 0 {
		connectTimeout = DefaultConnectTimeout
	}
	unaryTimeout := cfg.UnaryTimeout
	if unaryTimeout <= 0 {
		unaryTimeout = DefaultUnaryTimeout
	}
	streamTimeout := cfg.StreamTimeout
	if streamTimeout <= 0 {
		streamTimeout = DefaultStreamTimeout
	}
	streamIdleTimeout := cfg.StreamIdleTimeout
	if streamIdleTimeout <= 0 {
		streamIdleTimeout = DefaultStreamIdleTimeout
	}
	httpClient := cfg.HTTPClient
	if httpClient == nil {
		var transport *http.Transport
		if dt, ok := http.DefaultTransport.(*http.Transport); ok {
			transport = dt.Clone()
		} else {
			transport = &http.Transport{}
		}
		dialer := &net.Dialer{
			Timeout:   connectTimeout,
			KeepAlive: 30 * time.Second,
		}
		transport.DialContext = dialer.DialContext
		transport.TLSHandshakeTimeout = connectTimeout
		httpClient = &http.Client{Transport: transport}
	}
	return &Proxy{
		httpClient:        httpClient,
		tokens:            tokens,
		breaker:           NewCircuitBreaker(cfg.FailureThreshold, cfg.Cooldown, cfg.Now),
		unaryTimeout:      unaryTimeout,
		streamTimeout:     streamTimeout,
		streamIdleTimeout: streamIdleTimeout,
	}
}

// BreakerState reports the current circuit breaker state for plugin.
func (p *Proxy) BreakerState(plugin string) BreakerState {
	return p.breaker.State(plugin)
}

// Invoke executes a unary InvokeAction RPC against args.Endpoint.
func (p *Proxy) Invoke(ctx context.Context, args InvokeArgs) ([]byte, error) {
	if strings.TrimSpace(args.Endpoint) == "" {
		return nil, fmt.Errorf("%w: plugin %q has no backend endpoint", ErrPluginUnavailable, args.Plugin)
	}
	if !p.breaker.Allow(args.Plugin) {
		return nil, fmt.Errorf("%w: circuit breaker open for plugin %q", ErrPluginUnavailable, args.Plugin)
	}

	callCtx, cancel := context.WithTimeout(ctx, p.unaryTimeout)
	defer cancel()

	token, err := p.resolveToken(callCtx, args.Plugin)
	if err != nil {
		p.breaker.ReleaseProbe(args.Plugin)
		return nil, err
	}

	rpcClient := pluginv1connect.NewPluginServiceClient(
		p.httpClient,
		args.Endpoint,
		connect.WithReadMaxBytes(DefaultMaxResponseBytes),
	)
	req := connect.NewRequest(&pluginv1.InvokeActionRequest{
		Action:      args.Action,
		Context:     args.Context,
		PayloadJson: args.PayloadJSON,
	})
	if token != "" {
		req.Header().Set(TokenHeader, token)
	}

	res, err := rpcClient.InvokeAction(callCtx, req)
	if err != nil {
		return nil, p.handleRPCError(ctx, args.Plugin, err, false)
	}

	p.breaker.RecordSuccess(args.Plugin)
	return []byte(res.Msg.GetResultJson()), nil
}

// Stream executes a server-streaming StreamAction RPC against args.Endpoint,
// invoking onEvent for every message received until the stream ends.
func (p *Proxy) Stream(ctx context.Context, args InvokeArgs, onEvent func(*pluginv1.StreamActionResponse) error) error {
	if strings.TrimSpace(args.Endpoint) == "" {
		return fmt.Errorf("%w: plugin %q has no backend endpoint", ErrPluginUnavailable, args.Plugin)
	}
	if !p.breaker.Allow(args.Plugin) {
		return fmt.Errorf("%w: circuit breaker open for plugin %q", ErrPluginUnavailable, args.Plugin)
	}

	streamCtx, cancel := context.WithTimeout(ctx, p.streamTimeout)
	defer cancel()

	token, err := p.resolveToken(streamCtx, args.Plugin)
	if err != nil {
		p.breaker.ReleaseProbe(args.Plugin)
		return err
	}

	var idleTimedOut atomic.Bool
	idleTimer := time.AfterFunc(p.streamIdleTimeout, func() {
		idleTimedOut.Store(true)
		cancel()
	})
	defer idleTimer.Stop()

	rpcClient := pluginv1connect.NewPluginServiceClient(
		p.httpClient,
		args.Endpoint,
		connect.WithReadMaxBytes(DefaultMaxResponseBytes),
	)
	req := connect.NewRequest(&pluginv1.InvokeActionRequest{
		Action:      args.Action,
		Context:     args.Context,
		PayloadJson: args.PayloadJSON,
	})
	if token != "" {
		req.Header().Set(TokenHeader, token)
	}

	stream, err := rpcClient.StreamAction(streamCtx, req)
	if err != nil {
		return p.handleRPCError(ctx, args.Plugin, err, idleTimedOut.Load())
	}
	defer func() { _ = stream.Close() }()

	for stream.Receive() {
		idleTimer.Reset(p.streamIdleTimeout)
		if onEvent != nil {
			if err := onEvent(stream.Msg()); err != nil {
				p.breaker.RecordSuccess(args.Plugin)
				return err
			}
		}
	}
	if err := stream.Err(); err != nil {
		return p.handleRPCError(ctx, args.Plugin, err, idleTimedOut.Load())
	}

	p.breaker.RecordSuccess(args.Plugin)
	return nil
}

func (p *Proxy) resolveToken(ctx context.Context, plugin string) (string, error) {
	if p.tokens == nil {
		return "", nil
	}
	return p.tokens.Token(ctx, plugin)
}

// handleRPCError updates the circuit breaker based on whether err reflects a
// backend availability/5xx fault or an application-level 4xx response, and
// wraps transport/availability failures with ErrPluginUnavailable.
func (p *Proxy) handleRPCError(parentCtx context.Context, plugin string, err error, idleTimedOut bool) error {
	// Client-initiated cancellation is not a plugin backend failure.
	if errors.Is(parentCtx.Err(), context.Canceled) {
		p.breaker.ReleaseProbe(plugin)
		return err
	}
	if idleTimedOut {
		p.breaker.RecordFailure(plugin)
		return fmt.Errorf("%w: plugin %q stream idle timeout: %w", ErrPluginUnavailable, plugin, err)
	}

	var ce *connect.Error
	if errors.As(err, &ce) {
		switch ce.Code() {
		case connect.CodeUnavailable, connect.CodeDeadlineExceeded:
			p.breaker.RecordFailure(plugin)
			return fmt.Errorf("%w: %w", ErrPluginUnavailable, err)
		case connect.CodeInternal, connect.CodeUnknown:
			p.breaker.RecordFailure(plugin)
			if ce.Code() == connect.CodeUnknown && isTransportError(err) {
				return fmt.Errorf("%w: %w", ErrPluginUnavailable, err)
			}
			return err
		default:
			// Application-level 4xx responses mean the plugin backend is
			// reachable and healthy.
			p.breaker.RecordSuccess(plugin)
			return err
		}
	}

	// Non-Connect transport/network/timeout error.
	p.breaker.RecordFailure(plugin)
	return fmt.Errorf("%w: %w", ErrPluginUnavailable, err)
}

func isTransportError(err error) bool {
	if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
		return true
	}
	var urlErr *url.Error
	if errors.As(err, &urlErr) {
		return true
	}
	var opErr *net.OpError
	return errors.As(err, &opErr)
}
