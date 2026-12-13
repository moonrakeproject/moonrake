// Package webhook handles signed GitHub webhook deliveries and requests
// tracking Instances to resolve their image tags against a state store.
package webhook

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"net"
	"net/http"
	"os"
	"slices"
	"strings"
	"time"

	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
)

const (
	// Path is the HTTP path where GitHub sends webhooks.
	Path = "/hooks/github"

	// AnnotationResolveRequested is set on a tracking Instance to the GitHub
	// delivery ID that requested tag re-resolution. Reconcilers resolve when
	// this annotation differs from status.lastResolvedRequest.
	AnnotationResolveRequested = "moonrake.io/resolve-requested"

	// maxBody is GitHub's maximum webhook payload size (25 MiB).
	maxBody = 25 << 20

	// defaultTimeout caps webhook handling duration.
	defaultTimeout = 5 * time.Second
)

// Store is the narrow persistence contract required by Receiver.
type Store interface {
	// ListComponents returns all Components across all Projects.
	ListComponents(ctx context.Context) ([]spec.Component, error)

	// GetWebhookSecret returns the raw HMAC secret bytes for ref in project.
	// Returning driver.ErrNotFound, driver.ErrForbidden, or driver.ErrInvalid
	// skips the component during signature verification.
	GetWebhookSecret(ctx context.Context, project string, ref spec.SecretKeyRef) ([]byte, error)

	// ListComponentInstances returns all Instances of component across every
	// Environment of project.
	ListComponentInstances(ctx context.Context, project, component string) ([]spec.Instance, error)

	// RequestResolve records delivery on inst so its reconciler resolves the
	// tracked tag again.
	RequestResolve(ctx context.Context, inst spec.Instance, delivery string) error
}

// Payload is the subset of a GitHub webhook JSON body inspected by Moonrake.
type Payload struct {
	Action     string `json:"action"`
	Ref        string `json:"ref,omitempty"`
	Repository struct {
		FullName string `json:"full_name"`
	} `json:"repository"`
	WorkflowRun struct {
		Conclusion string `json:"conclusion"`
	} `json:"workflow_run"`
}

// ParsePayload decodes a GitHub webhook JSON body and ensures repository.full_name is set.
func ParsePayload(body []byte) (Payload, error) {
	var p Payload
	if err := json.Unmarshal(body, &p); err != nil {
		return Payload{}, fmt.Errorf("decode webhook payload: %w", err)
	}
	if strings.TrimSpace(p.Repository.FullName) == "" {
		return Payload{}, errors.New("payload has no repository")
	}
	return p, nil
}

// VerifySignature reports whether signature is a valid GitHub X-Hub-Signature-256
// HMAC-SHA256 signature of body computed with secret.
func VerifySignature(body []byte, signature string, secret []byte) bool {
	if len(secret) == 0 {
		return false
	}
	got, ok := strings.CutPrefix(signature, "sha256=")
	if !ok {
		return false
	}
	sig, err := hex.DecodeString(got)
	if err != nil {
		return false
	}
	mac := hmac.New(sha256.New, secret)
	mac.Write(body)
	return hmac.Equal(sig, mac.Sum(nil))
}

// ShouldDeploy reports whether event and payload indicate a new container image is ready.
func ShouldDeploy(event string, p Payload) bool {
	switch spec.WebhookEvent(event) {
	case spec.EventRegistryPackage:
		return p.Action == "published"
	case spec.EventWorkflowRun:
		return p.Action == "completed" && p.WorkflowRun.Conclusion == "success"
	}
	return false
}

// Receiver verifies GitHub webhooks and annotates tracking Instances of matching
// Components. It holds no state: the delivery annotation provides idempotent
// deduplication and signals the Instance reconciler to resolve the tracked tag.
type Receiver struct {
	Store Store
	// Logger receives structured logs; defaults to slog.Default() when nil.
	Logger *slog.Logger
	// Timeout bounds per-request handling; defaults to 5s when <= 0.
	Timeout time.Duration
	// OnInvalidSignature is optionally invoked for each candidate Component when
	// a delivery fails signature verification (for example to emit a runtime event).
	OnInvalidSignature func(ctx context.Context, comp spec.Component, delivery string)
}

// NewReceiver returns a Receiver backed by store.
func NewReceiver(store Store) *Receiver {
	return &Receiver{Store: store}
}

func (r *Receiver) logger() *slog.Logger {
	if r.Logger != nil {
		return r.Logger
	}
	return slog.Default()
}

func (r *Receiver) timeout() time.Duration {
	if r.Timeout > 0 {
		return r.Timeout
	}
	return defaultTimeout
}

// ServeHTTP handles POST /hooks/github deliveries from GitHub.
func (r *Receiver) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	if req.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if r.Store == nil {
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}

	deadline := time.Now().Add(r.timeout())
	ctx, cancel := context.WithDeadline(req.Context(), deadline)
	defer cancel()
	if d, ok := ctx.Deadline(); ok {
		_ = http.NewResponseController(w).SetReadDeadline(d)
	}

	delivery := req.Header.Get("X-GitHub-Delivery")
	event := req.Header.Get("X-GitHub-Event")
	log := r.logger().With("delivery", delivery, "event", event)

	body, err := io.ReadAll(http.MaxBytesReader(w, req.Body, maxBody))
	if err != nil {
		if isReadTimeout(err) {
			http.Error(w, "request timeout", http.StatusRequestTimeout)
			return
		}
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			http.Error(w, "request body too large", http.StatusRequestEntityTooLarge)
			return
		}
		http.Error(w, "cannot read body", http.StatusBadRequest)
		return
	}
	p, err := ParsePayload(body)
	if err != nil {
		http.Error(w, "payload has no repository", http.StatusBadRequest)
		return
	}
	log = log.With("repository", p.Repository.FullName)

	// The repository comes from the unverified body; it only picks which
	// component webhook secrets to try.
	components, err := r.componentsFor(ctx, p.Repository.FullName)
	if err != nil {
		log.ErrorContext(ctx, "list components", "error", err)
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	verified, err := r.verify(ctx, log, components, body, req.Header.Get("X-Hub-Signature-256"))
	if err != nil {
		log.ErrorContext(ctx, "verify signature", "error", err)
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	if len(verified) == 0 {
		if r.OnInvalidSignature != nil {
			for i := range components {
				r.OnInvalidSignature(ctx, components[i], delivery)
			}
		}
		log.InfoContext(ctx, "rejected webhook with missing or invalid signature")
		http.Error(w, "invalid signature", http.StatusUnauthorized)
		return
	}

	if event == "ping" {
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, "pong\n")
		return
	}
	if !ShouldDeploy(event, p) || delivery == "" {
		w.WriteHeader(http.StatusAccepted)
		_, _ = io.WriteString(w, "ignored\n")
		return
	}

	requested := 0
	for i := range verified {
		comp := &verified[i]
		if !slices.Contains(comp.Spec.Source.Trigger.Config.Events, spec.WebhookEvent(event)) {
			continue
		}
		n, err := r.request(ctx, comp, delivery)
		if err != nil {
			// GitHub records the 500 failure so the delivery can be redelivered.
			log.ErrorContext(ctx, "request resolve", "project", comp.Project, "component", comp.Name, "error", err)
			http.Error(w, "internal error", http.StatusInternalServerError)
			return
		}
		requested += n
	}

	log.InfoContext(ctx, "webhook accepted", "instances", requested)
	w.WriteHeader(http.StatusAccepted)
	_, _ = fmt.Fprintf(w, "requested %d instances\n", requested)
}

func isReadTimeout(err error) bool {
	if errors.Is(err, os.ErrDeadlineExceeded) || errors.Is(err, context.DeadlineExceeded) {
		return true
	}
	var netErr net.Error
	return errors.As(err, &netErr) && netErr.Timeout()
}

// componentsFor returns Components with a githubWebhook trigger matching repo
// (GitHub repository names are case-insensitive).
func (r *Receiver) componentsFor(ctx context.Context, repo string) ([]spec.Component, error) {
	all, err := r.Store.ListComponents(ctx)
	if err != nil {
		return nil, err
	}
	var out []spec.Component
	for _, comp := range all {
		src := comp.Spec.Source
		if src == nil || src.Trigger == nil || src.Trigger.Type != spec.TriggerGitHubWebhook {
			continue
		}
		if strings.EqualFold(src.Config.Repo, repo) {
			out = append(out, comp)
		}
	}
	return out, nil
}

// verify returns the Components whose webhook secret signed body.
func (r *Receiver) verify(ctx context.Context, log *slog.Logger, components []spec.Component, body []byte, signature string) ([]spec.Component, error) {
	if !strings.HasPrefix(signature, "sha256=") {
		return nil, nil
	}
	var (
		verified   []spec.Component
		lookupErrs []error
	)
	for _, comp := range components {
		ref := comp.Spec.Source.Trigger.Config.SecretRef
		key, err := r.Store.GetWebhookSecret(ctx, comp.Project, ref)
		if err != nil {
			if errors.Is(err, driver.ErrNotFound) || errors.Is(err, driver.ErrForbidden) || errors.Is(err, driver.ErrInvalid) {
				continue
			}
			lookupErrs = append(lookupErrs, fmt.Errorf("%s/%s: %w", comp.Project, comp.Name, err))
			continue
		}
		if VerifySignature(body, signature, key) {
			verified = append(verified, comp)
		}
	}
	if len(lookupErrs) > 0 {
		joined := errors.Join(lookupErrs...)
		if len(verified) == 0 {
			return nil, joined
		}
		log.WarnContext(ctx, "partial webhook secret lookup errors", "error", joined)
	}
	return verified, nil
}

// request marks each tracking Instance of comp with delivery. Instances already
// marked with delivery are skipped so duplicate/redelivered webhooks are no-ops.
func (r *Receiver) request(ctx context.Context, comp *spec.Component, delivery string) (int, error) {
	instances, err := r.Store.ListComponentInstances(ctx, comp.Project, comp.Name)
	if err != nil {
		return 0, err
	}
	n := 0
	var errs []error
	for i := range instances {
		inst := instances[i]
		if inst.Spec.Release == nil || inst.Spec.Release.Type != spec.ReleaseTrack {
			continue
		}
		if inst.Annotations[AnnotationResolveRequested] == delivery {
			continue
		}
		if err := r.Store.RequestResolve(ctx, inst, delivery); err != nil {
			errs = append(errs, fmt.Errorf("%s/%s/%s: %w", inst.Project, inst.Environment, inst.Name, err))
			continue
		}
		n++
	}
	return n, errors.Join(errs...)
}

// StateStore adapts any driver.State implementation to Store.
type StateStore struct {
	State driver.State
}

// NewStateStore returns a Store backed by state.
func NewStateStore(state driver.State) *StateStore {
	return &StateStore{State: state}
}

var _ Store = (*StateStore)(nil)

// ListComponents lists every Component across all Projects in State.
func (s *StateStore) ListComponents(ctx context.Context) ([]spec.Component, error) {
	projects, err := s.State.Projects().List(ctx)
	if err != nil {
		return nil, err
	}
	var out []spec.Component
	for _, proj := range projects {
		comps, err := s.State.Components().List(ctx, proj.Name)
		if err != nil {
			return nil, err
		}
		out = append(out, comps...)
	}
	return out, nil
}

// GetWebhookSecret reads ref.Key from the project-scoped Secret ref.Name.
func (s *StateStore) GetWebhookSecret(ctx context.Context, project string, ref spec.SecretKeyRef) ([]byte, error) {
	if strings.TrimSpace(ref.Name) == "" || strings.TrimSpace(ref.Key) == "" {
		return nil, driver.ErrInvalid
	}
	sec, err := s.State.Secrets().Get(ctx, project, "", ref.Name)
	if err != nil {
		return nil, err
	}
	val, ok := sec.Data[ref.Key]
	if !ok || len(val) == 0 {
		return nil, driver.ErrNotFound
	}
	return val, nil
}

// ListComponentInstances lists every Instance of component across all
// Environments of project.
func (s *StateStore) ListComponentInstances(ctx context.Context, project, component string) ([]spec.Instance, error) {
	envs, err := s.State.Environments().List(ctx, project)
	if err != nil {
		return nil, err
	}
	var out []spec.Instance
	for _, env := range envs {
		inst, err := s.State.Instances().Get(ctx, project, env.Name, component)
		if err != nil {
			if errors.Is(err, driver.ErrNotFound) {
				continue
			}
			return nil, err
		}
		out = append(out, inst)
	}
	return out, nil
}

// RequestResolve sets AnnotationResolveRequested on inst and persists it via State.
func (s *StateStore) RequestResolve(ctx context.Context, inst spec.Instance, delivery string) error {
	next := inst
	next.Annotations = maps.Clone(inst.Annotations)
	if next.Annotations == nil {
		next.Annotations = map[string]string{}
	}
	next.Annotations[AnnotationResolveRequested] = delivery
	_, err := s.State.Instances().Update(ctx, next)
	return err
}
