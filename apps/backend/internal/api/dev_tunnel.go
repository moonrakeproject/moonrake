package api

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
	"github.com/google/uuid"
	"google.golang.org/protobuf/encoding/protojson"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	moonrakev1alpha1 "github.com/moonrakeproject/moonrake/apps/operator/api/v1alpha1"

	"github.com/moonrakeproject/moonrake/apps/backend/internal/oci"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/platform/apierr"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/pluginrpc"
	"github.com/moonrakeproject/moonrake/apps/backend/pkg/pluginv1"
)

const (
	devTunnelRegisterTimeout = 15 * time.Second
	devTunnelHTTPTimeout     = 30 * time.Second
	devTunnelUnaryTimeout    = 30 * time.Second
	devTunnelStreamTimeout   = 5 * time.Minute
	devTunnelDispatchTimeout = 100 * time.Millisecond
	devTunnelMaxMessageBytes = 16 << 20 // 16 MiB
)

// devHeaders accepts either map[string]string or map[string][]string in JSON
// frames so both Go and JS/TS CLI clients interoperate seamlessly.
type devHeaders map[string][]string

func (h *devHeaders) UnmarshalJSON(data []byte) error {
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		*h = nil
		return nil
	}
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &raw); err != nil {
		return err
	}
	out := make(devHeaders, len(raw))
	for k, v := range raw {
		var single string
		if err := json.Unmarshal(v, &single); err == nil {
			out[k] = []string{single}
			continue
		}
		var multi []string
		if err := json.Unmarshal(v, &multi); err == nil {
			out[k] = multi
			continue
		}
		return fmt.Errorf("invalid header value for %q", k)
	}
	*h = out
	return nil
}

type devTunnelFrame struct {
	Type string `json:"type"`

	// Registration fields
	Plugin    string          `json:"plugin,omitempty"`
	Manifest  json.RawMessage `json:"manifest,omitempty"`
	UIBaseURL string          `json:"uiBaseUrl,omitempty"`
	UIEntry   string          `json:"uiEntry,omitempty"`

	// Correlation ID for multiplexed requests/responses
	ID string `json:"id,omitempty"`

	// HTTP proxy fields
	Method     string     `json:"method,omitempty"`
	Path       string     `json:"path,omitempty"`
	Headers    devHeaders `json:"headers,omitempty"`
	Status     int        `json:"status,omitempty"`
	BodyBase64 string     `json:"bodyBase64,omitempty"`

	// Action proxy fields
	Action       string `json:"action,omitempty"`
	ContextJSON  string `json:"contextJson,omitempty"`
	PayloadJSON  string `json:"payloadJson,omitempty"`
	Streaming    bool   `json:"streaming,omitempty"`
	ResultJSON   string `json:"resultJson,omitempty"`
	Event        string `json:"event,omitempty"`
	DataJSON     string `json:"dataJson,omitempty"`
	BinaryBase64 string `json:"binaryBase64,omitempty"`
	Error        string `json:"error,omitempty"`
	ErrorCode    string `json:"errorCode,omitempty"`
}

type devPendingRequest struct {
	ch     chan devTunnelFrame
	cancel context.CancelFunc
}

type devTunnelSession struct {
	user       string
	pluginName string
	manifest   *oci.Manifest
	summaries  oci.StatusSummaries
	uiBaseURL  string
	connected  time.Time

	conn    *websocket.Conn
	writeMu sync.Mutex

	pendingMu sync.Mutex
	pending   map[string]*devPendingRequest

	closeOnce sync.Once
	closed    chan struct{}
}

func newDevTunnelSession(user, pluginName string, manifest *oci.Manifest, uiBaseURL string, conn *websocket.Conn) *devTunnelSession {
	return &devTunnelSession{
		user:       user,
		pluginName: pluginName,
		manifest:   manifest,
		summaries:  manifest.ToStatusSummaries(),
		uiBaseURL:  uiBaseURL,
		connected:  time.Now().UTC(),
		conn:       conn,
		pending:    make(map[string]*devPendingRequest),
		closed:     make(chan struct{}),
	}
}

func (s *devTunnelSession) close(code websocket.StatusCode, reason string) {
	s.closeOnce.Do(func() {
		close(s.closed)
		if s.conn != nil {
			_ = s.conn.Close(code, reason)
		}
	})
}

func (s *devTunnelSession) sendFrame(ctx context.Context, frame devTunnelFrame) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	return wsjson.Write(ctx, s.conn, frame)
}

func (s *devTunnelSession) registerPending(id string, cancel context.CancelFunc) (chan devTunnelFrame, func()) {
	req := &devPendingRequest{
		ch:     make(chan devTunnelFrame, 64),
		cancel: cancel,
	}
	s.pendingMu.Lock()
	s.pending[id] = req
	s.pendingMu.Unlock()
	cleanup := func() {
		s.pendingMu.Lock()
		if s.pending[id] == req {
			delete(s.pending, id)
		}
		s.pendingMu.Unlock()
	}
	return req.ch, cleanup
}

func (s *devTunnelSession) dispatch(frame devTunnelFrame) {
	if frame.ID == "" {
		return
	}
	s.pendingMu.Lock()
	req := s.pending[frame.ID]
	s.pendingMu.Unlock()
	if req == nil {
		return
	}
	select {
	case req.ch <- frame:
		return
	case <-s.closed:
		return
	default:
	}

	timer := time.NewTimer(devTunnelDispatchTimeout)
	defer timer.Stop()
	select {
	case req.ch <- frame:
	case <-s.closed:
	case <-timer.C:
		s.pendingMu.Lock()
		if s.pending[frame.ID] == req {
			delete(s.pending, frame.ID)
		}
		s.pendingMu.Unlock()
		if req.cancel != nil {
			req.cancel()
		}
	}
}

func (s *devTunnelSession) toPluginResponse() PluginResponse {
	ref := "dev://" + s.pluginName
	if s.uiBaseURL != "" {
		ref = s.uiBaseURL
	}
	return PluginResponse{
		Name: s.pluginName,
		Ref:  ref,
		Scope: PluginScopeResponse{
			Type:     moonrakev1alpha1.PluginScopeCluster,
			Projects: []string{},
		},
		Enabled:              true,
		Dev:                  true,
		ApprovedCapabilities: nonNilSlice(s.summaries.DeclaredCapabilities),
		Status: PluginStatusResponse{
			Phase:                moonrakev1alpha1.PluginPhaseReady,
			Version:              s.manifest.Version,
			DisplayName:          s.manifest.DisplayName,
			Description:          s.manifest.Description,
			ResolvedDigest:       "dev",
			PluginAPIVersion:     s.manifest.PluginAPIVersion,
			UIEntry:              s.manifest.UIEntry,
			ComponentTypes:       nonNilSlice(s.summaries.ComponentTypes),
			Panels:               nonNilSlice(s.summaries.Panels),
			Actions:              nonNilSlice(s.summaries.Actions),
			DeclaredCapabilities: nonNilSlice(s.summaries.DeclaredCapabilities),
			Conditions:           []metav1.Condition{},
		},
		CreatedAt: s.connected,
	}
}

// roundTripHTTP sends an http_request frame over the tunnel and waits for the
// matching http_response frame.
func (s *devTunnelSession) roundTripHTTP(ctx context.Context, method, path string, headers devHeaders, body []byte) (devTunnelFrame, error) {
	callCtx, cancel := context.WithTimeout(ctx, devTunnelHTTPTimeout)
	defer cancel()

	reqID := uuid.NewString()
	ch, cleanup := s.registerPending(reqID, cancel)
	defer cleanup()

	frame := devTunnelFrame{
		Type:       "http_request",
		ID:         reqID,
		Method:     method,
		Path:       path,
		Headers:    headers,
		BodyBase64: base64.StdEncoding.EncodeToString(body),
	}
	if err := s.sendFrame(callCtx, frame); err != nil {
		return devTunnelFrame{}, fmt.Errorf("%w: send dev tunnel http_request: %w", pluginrpc.ErrPluginUnavailable, err)
	}

	select {
	case resp := <-ch:
		if resp.Type != "http_response" {
			return devTunnelFrame{}, fmt.Errorf("%w: unexpected dev tunnel frame %q", pluginrpc.ErrPluginUnavailable, resp.Type)
		}
		return resp, nil
	case <-s.closed:
		return devTunnelFrame{}, fmt.Errorf("%w: dev tunnel disconnected", pluginrpc.ErrPluginUnavailable)
	case <-callCtx.Done():
		return devTunnelFrame{}, fmt.Errorf("%w: dev tunnel http request timed out: %w", pluginrpc.ErrPluginUnavailable, callCtx.Err())
	}
}

// invokeAction sends a unary action_request frame over the tunnel and waits
// for action_response or action_error.
func (s *devTunnelSession) invokeAction(ctx context.Context, action string, actionCtx *pluginv1.ActionContext, payloadJSON string) ([]byte, error) {
	callCtx, cancel := context.WithTimeout(ctx, devTunnelUnaryTimeout)
	defer cancel()

	ctxBytes, err := protojson.MarshalOptions{UseProtoNames: false}.Marshal(actionCtx)
	if err != nil {
		return nil, fmt.Errorf("marshal action context: %w", err)
	}

	reqID := uuid.NewString()
	ch, cleanup := s.registerPending(reqID, cancel)
	defer cleanup()

	frame := devTunnelFrame{
		Type:        "action_request",
		ID:          reqID,
		Action:      action,
		ContextJSON: string(ctxBytes),
		PayloadJSON: payloadJSON,
		Streaming:   false,
	}
	if err := s.sendFrame(callCtx, frame); err != nil {
		return nil, fmt.Errorf("%w: send dev tunnel action_request: %w", pluginrpc.ErrPluginUnavailable, err)
	}

	select {
	case resp := <-ch:
		switch resp.Type {
		case "action_response":
			raw := resp.ResultJSON
			if raw == "" {
				raw = resp.DataJSON
			}
			return []byte(raw), nil
		case "action_error":
			return nil, devTunnelActionError(resp.ErrorCode, resp.Error)
		default:
			return nil, fmt.Errorf("%w: unexpected dev tunnel frame %q", pluginrpc.ErrPluginUnavailable, resp.Type)
		}
	case <-s.closed:
		return nil, fmt.Errorf("%w: dev tunnel disconnected", pluginrpc.ErrPluginUnavailable)
	case <-callCtx.Done():
		return nil, fmt.Errorf("%w: dev tunnel action timed out: %w", pluginrpc.ErrPluginUnavailable, callCtx.Err())
	}
}

// streamAction sends a streaming action_request frame over the tunnel and
// delivers each action_event frame to onEvent until action_done or action_error.
func (s *devTunnelSession) streamAction(
	ctx context.Context,
	action string,
	actionCtx *pluginv1.ActionContext,
	payloadJSON string,
	onEvent func(*pluginv1.StreamActionResponse) error,
) error {
	callCtx, cancel := context.WithTimeout(ctx, devTunnelStreamTimeout)
	defer cancel()

	ctxBytes, err := protojson.MarshalOptions{UseProtoNames: false}.Marshal(actionCtx)
	if err != nil {
		return fmt.Errorf("marshal action context: %w", err)
	}

	reqID := uuid.NewString()
	ch, cleanup := s.registerPending(reqID, cancel)
	defer cleanup()

	frame := devTunnelFrame{
		Type:        "action_request",
		ID:          reqID,
		Action:      action,
		ContextJSON: string(ctxBytes),
		PayloadJSON: payloadJSON,
		Streaming:   true,
	}
	if err := s.sendFrame(callCtx, frame); err != nil {
		return fmt.Errorf("%w: send dev tunnel action_request: %w", pluginrpc.ErrPluginUnavailable, err)
	}

	for {
		if callCtx.Err() != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			return fmt.Errorf("%w: dev tunnel action stream cancelled: %w", pluginrpc.ErrPluginUnavailable, callCtx.Err())
		}
		select {
		case resp := <-ch:
			switch resp.Type {
			case "action_event":
				msg := &pluginv1.StreamActionResponse{
					Event:    resp.Event,
					DataJson: resp.DataJSON,
				}
				if resp.BinaryBase64 != "" {
					chunk, err := base64.StdEncoding.DecodeString(resp.BinaryBase64)
					if err != nil {
						return fmt.Errorf("decode dev tunnel binary event: %w", err)
					}
					msg.BinaryChunk = chunk
				}
				if onEvent != nil {
					if err := onEvent(msg); err != nil {
						return err
					}
				}
			case "action_done":
				return nil
			case "action_error":
				return devTunnelActionError(resp.ErrorCode, resp.Error)
			case "action_response":
				// Allow single-event response fallback if plugin responds with action_response.
				raw := resp.ResultJSON
				if raw == "" {
					raw = resp.DataJSON
				}
				if onEvent != nil {
					if err := onEvent(&pluginv1.StreamActionResponse{Event: "message", DataJson: raw}); err != nil {
						return err
					}
				}
				return nil
			default:
				return fmt.Errorf("%w: unexpected dev tunnel frame %q", pluginrpc.ErrPluginUnavailable, resp.Type)
			}
		case <-s.closed:
			return fmt.Errorf("%w: dev tunnel disconnected", pluginrpc.ErrPluginUnavailable)
		case <-callCtx.Done():
			if ctx.Err() != nil {
				return ctx.Err()
			}
			return fmt.Errorf("%w: dev tunnel action stream timed out: %w", pluginrpc.ErrPluginUnavailable, callCtx.Err())
		}
	}
}

func devTunnelActionError(code, msg string) error {
	if strings.TrimSpace(msg) == "" {
		msg = "dev plugin action failed"
	}
	switch strings.ToLower(strings.TrimSpace(code)) {
	case "invalid_argument", "bad_request":
		return apierr.BadRequest(msg)
	case "not_found":
		return apierr.NotFound(msg)
	case "permission_denied", "forbidden":
		return apierr.Forbidden(msg)
	case "unauthenticated", "unauthorized":
		return apierr.Unauthorized(msg)
	case "already_exists", "failed_precondition", "aborted", "conflict":
		return apierr.Conflict(msg)
	case "unavailable", "deadline_exceeded":
		return fmt.Errorf("%w: %s", pluginrpc.ErrPluginUnavailable, msg)
	default:
		return apierr.Internal(errors.New(msg))
	}
}

// devTunnelRegistry stores active developer plugin tunnels keyed strictly by
// authenticated username (id.User) -> plugin name -> session.
type devTunnelRegistry struct {
	mu     sync.RWMutex
	byUser map[string]map[string]*devTunnelSession
}

func newDevTunnelRegistry() *devTunnelRegistry {
	return &devTunnelRegistry{
		byUser: make(map[string]map[string]*devTunnelSession),
	}
}

func (r *devTunnelRegistry) set(user, plugin string, sess *devTunnelSession) {
	if r == nil || user == "" || plugin == "" || sess == nil {
		return
	}
	r.mu.Lock()
	if r.byUser[user] == nil {
		r.byUser[user] = make(map[string]*devTunnelSession)
	}
	prev := r.byUser[user][plugin]
	r.byUser[user][plugin] = sess
	r.mu.Unlock()

	if prev != nil && prev != sess {
		prev.close(websocket.StatusNormalClosure, "replaced by newer dev tunnel")
	}
}

func (r *devTunnelRegistry) remove(user, plugin string, sess *devTunnelSession) {
	if r == nil || user == "" || plugin == "" {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	plugins := r.byUser[user]
	if plugins == nil {
		return
	}
	if cur, ok := plugins[plugin]; ok && cur == sess {
		delete(plugins, plugin)
		if len(plugins) == 0 {
			delete(r.byUser, user)
		}
	}
}

func (r *devTunnelRegistry) get(user, plugin string) *devTunnelSession {
	if r == nil || user == "" || plugin == "" {
		return nil
	}
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.byUser[user][plugin]
}

func (r *devTunnelRegistry) listForUser(user string) []*devTunnelSession {
	if r == nil || user == "" {
		return nil
	}
	r.mu.RLock()
	defer r.mu.RUnlock()
	plugins := r.byUser[user]
	if len(plugins) == 0 {
		return nil
	}
	out := make([]*devTunnelSession, 0, len(plugins))
	for _, sess := range plugins {
		out = append(out, sess)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].pluginName < out[j].pluginName })
	return out
}

func (h *Handler) handleDevPluginTunnel(w http.ResponseWriter, r *http.Request) error {
	id := identity(r.Context())
	if id.User == "" {
		return apierr.Unauthorized("log in to continue")
	}

	// Capture session deadline before upgrading so the WebSocket does not
	// outlive the caller's authenticated session.
	var (
		connCtx context.Context
		cancel  context.CancelFunc
	)
	if deadline, ok := r.Context().Deadline(); ok {
		connCtx, cancel = context.WithDeadline(context.Background(), deadline)
	} else {
		connCtx, cancel = context.WithCancel(context.Background())
	}
	defer cancel()

	conn, err := websocket.Accept(w, r, nil)
	if err != nil {
		// websocket.Accept already wrote the HTTP error response.
		return nil
	}
	conn.SetReadLimit(devTunnelMaxMessageBytes)

	regCtx, regCancel := context.WithTimeout(connCtx, devTunnelRegisterTimeout)
	var regFrame devTunnelFrame
	err = wsjson.Read(regCtx, conn, &regFrame)
	regCancel()
	if err != nil {
		_ = conn.Close(websocket.StatusPolicyViolation, "expected register frame")
		return nil
	}
	if regFrame.Type != "register" {
		_ = conn.Close(websocket.StatusPolicyViolation, "first frame must be register")
		return nil
	}

	var manifest oci.Manifest
	if err := json.Unmarshal(regFrame.Manifest, &manifest); err != nil {
		_ = conn.Close(websocket.StatusPolicyViolation, "invalid plugin manifest: "+err.Error())
		return nil
	}
	if manifest.UIEntry == "" && strings.TrimSpace(regFrame.UIEntry) != "" {
		manifest.UIEntry = strings.TrimSpace(regFrame.UIEntry)
	}
	if err := manifest.Validate(); err != nil {
		_ = conn.Close(websocket.StatusPolicyViolation, "invalid plugin manifest: "+err.Error())
		return nil
	}
	pluginName := strings.TrimSpace(strings.ToLower(regFrame.Plugin))
	if pluginName == "" {
		pluginName = strings.TrimSpace(strings.ToLower(manifest.Name))
	}
	if err := validatePluginName(pluginName); err != nil {
		_ = conn.Close(websocket.StatusPolicyViolation, err.Error())
		return nil
	}

	sess := newDevTunnelSession(id.User, pluginName, &manifest, strings.TrimSpace(regFrame.UIBaseURL), conn)
	h.devTunnels.set(id.User, pluginName, sess)
	defer func() {
		h.devTunnels.remove(id.User, pluginName, sess)
		sess.close(websocket.StatusNormalClosure, "tunnel closed")
	}()

	if err := sess.sendFrame(connCtx, devTunnelFrame{
		Type:   "registered",
		Plugin: pluginName,
	}); err != nil {
		return nil
	}

	for {
		var frame devTunnelFrame
		if err := wsjson.Read(connCtx, conn, &frame); err != nil {
			return nil
		}
		sess.dispatch(frame)
	}
}

func (h *Handler) serveDevPluginUIAsset(w http.ResponseWriter, r *http.Request) error {
	id := identity(r.Context())
	pluginName := r.PathValue("name")
	sess := h.devTunnels.get(id.User, pluginName)
	if sess == nil {
		return apierr.NotFound(fmt.Sprintf("no active dev tunnel for plugin %q", pluginName))
	}

	assetPath := r.PathValue("path")
	if hasUnsafeEscapedPath(r.URL.EscapedPath()) ||
		assetPath == "" ||
		strings.ContainsRune(assetPath, '\\') ||
		strings.ContainsRune(assetPath, '\x00') ||
		slices.Contains(strings.Split(assetPath, "/"), "..") {
		return apierr.BadRequest("invalid asset path")
	}

	reqPath := "/" + strings.TrimPrefix(assetPath, "/")
	if r.URL.RawQuery != "" {
		reqPath += "?" + r.URL.RawQuery
	}
	fwdHeaders := devHeaders{}
	for _, key := range []string{"Accept", "If-None-Match", "If-Modified-Since"} {
		if vals := r.Header.Values(key); len(vals) > 0 {
			fwdHeaders[key] = slices.Clone(vals)
		}
	}

	resp, err := sess.roundTripHTTP(r.Context(), r.Method, reqPath, fwdHeaders, nil)
	if err != nil {
		if errors.Is(err, pluginrpc.ErrPluginUnavailable) {
			return apierr.ServiceUnavailable(err.Error())
		}
		return apierr.Internal(err)
	}

	var body []byte
	if resp.BodyBase64 != "" {
		body, err = base64.StdEncoding.DecodeString(resp.BodyBase64)
		if err != nil {
			return apierr.Internal(fmt.Errorf("decode dev tunnel http response body: %w", err))
		}
	}

	for k, vals := range resp.Headers {
		lower := strings.ToLower(k)
		if lower == "connection" || lower == "transfer-encoding" || lower == "content-length" || lower == "set-cookie" || lower == "cache-control" {
			continue
		}
		for _, v := range vals {
			w.Header().Add(k, v)
		}
	}
	if w.Header().Get("Content-Type") == "" {
		w.Header().Set("Content-Type", uiAssetContentType(assetPath))
	}
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")

	status := resp.Status
	if status < 100 || status > 599 {
		status = http.StatusOK
	}
	w.WriteHeader(status)
	_, _ = w.Write(body)
	return nil
}
