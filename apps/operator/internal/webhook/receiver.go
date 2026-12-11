// Package webhook receives GitHub webhooks and asks tracking ServiceInstances
// to resolve their tag again.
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
	"net/http"
	"slices"
	"strings"
	"time"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/client-go/tools/events"
	ctrl "sigs.k8s.io/controller-runtime"
	"sigs.k8s.io/controller-runtime/pkg/client"

	v1alpha1 "github.com/moonrakeproject/moonrake/apps/operator/api/v1alpha1"
	"github.com/moonrakeproject/moonrake/apps/operator/internal/controller"
)

// Path is where GitHub sends webhooks.
const Path = "/hooks/github"

// maxBody is GitHub's maximum webhook payload size.
const maxBody = 25 << 20

// Receiver verifies GitHub webhooks and annotates the tracking
// ServiceInstances of matching Services. It holds no state: the annotation is
// the request, and the ServiceInstance controller does the work.
type Receiver struct {
	// Client reads Services and ServiceInstances and patches instances.
	Client client.Client
	// APIReader reads webhook Secrets, which are not cached.
	APIReader client.Reader
	Recorder  events.EventRecorder
}

// +kubebuilder:rbac:groups=events.k8s.io,resources=events,verbs=create;patch

// payload is the part of a webhook body Moonrake reads.
type payload struct {
	Action     string `json:"action"`
	Repository struct {
		FullName string `json:"full_name"`
	} `json:"repository"`
	WorkflowRun struct {
		Conclusion string `json:"conclusion"`
	} `json:"workflow_run"`
}

func (r *Receiver) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	if req.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	ctx, cancel := context.WithTimeout(req.Context(), 5*time.Second)
	defer cancel()
	log := ctrl.LoggerFrom(ctx).WithValues("delivery", req.Header.Get("X-GitHub-Delivery"),
		"event", req.Header.Get("X-GitHub-Event"))

	body, err := io.ReadAll(http.MaxBytesReader(w, req.Body, maxBody))
	if err != nil {
		http.Error(w, "cannot read body", http.StatusBadRequest)
		return
	}
	var p payload
	if err := json.Unmarshal(body, &p); err != nil || p.Repository.FullName == "" {
		http.Error(w, "payload has no repository", http.StatusBadRequest)
		return
	}
	log = log.WithValues("repository", p.Repository.FullName)

	// The repository comes from the unverified body; it only picks which
	// secrets to try.
	services, err := r.servicesFor(ctx, p.Repository.FullName)
	if err != nil {
		log.Error(err, "list services")
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	verified, err := r.verify(ctx, services, body, req.Header.Get("X-Hub-Signature-256"))
	if err != nil {
		log.Error(err, "verify signature")
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	if len(verified) == 0 {
		for i := range services {
			r.Recorder.Eventf(&services[i], nil, corev1.EventTypeWarning, "InvalidSignature", "VerifyWebhook",
				"rejected webhook delivery %s: missing or invalid X-Hub-Signature-256", req.Header.Get("X-GitHub-Delivery"))
		}
		log.Info("rejected webhook with missing or invalid signature")
		http.Error(w, "invalid signature", http.StatusUnauthorized)
		return
	}

	event := req.Header.Get("X-GitHub-Event")
	if event == "ping" {
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, "pong\n")
		return
	}
	delivery := req.Header.Get("X-GitHub-Delivery")
	if !deploys(event, p) || delivery == "" {
		w.WriteHeader(http.StatusAccepted)
		_, _ = io.WriteString(w, "ignored\n")
		return
	}

	requested := 0
	for _, svc := range verified {
		if !slices.Contains(svc.Spec.Source.Trigger.Config.Events, v1alpha1.WebhookEvent(event)) {
			continue
		}
		n, err := r.request(ctx, &svc, delivery)
		if err != nil {
			// GitHub shows the failure; the delivery can be redelivered.
			log.Error(err, "request resolve", "project", svc.Namespace, "service", svc.Name)
			http.Error(w, "internal error", http.StatusInternalServerError)
			return
		}
		requested += n
	}
	log.Info("webhook accepted", "instances", requested)
	w.WriteHeader(http.StatusAccepted)
	_, _ = fmt.Fprintf(w, "requested %d instances\n", requested)
}

// deploys reports whether event means a new image is ready.
func deploys(event string, p payload) bool {
	switch v1alpha1.WebhookEvent(event) {
	case v1alpha1.EventRegistryPackage:
		return p.Action == "published"
	case v1alpha1.EventWorkflowRun:
		return p.Action == "completed" && p.WorkflowRun.Conclusion == "success"
	}
	return false
}

// servicesFor lists Services with a githubWebhook trigger for repo. GitHub
// repository names are case-insensitive.
func (r *Receiver) servicesFor(ctx context.Context, repo string) ([]v1alpha1.Service, error) {
	var list v1alpha1.ServiceList
	if err := r.Client.List(ctx, &list); err != nil {
		return nil, err
	}
	var out []v1alpha1.Service
	for _, svc := range list.Items {
		src := svc.Spec.Source
		if strings.EqualFold(src.Config.Repo, repo) &&
			src.Trigger != nil && src.Trigger.Type == v1alpha1.TriggerGitHubWebhook {
			out = append(out, svc)
		}
	}
	return out, nil
}

// verify returns the Services whose webhook secret signed body.
func (r *Receiver) verify(ctx context.Context, services []v1alpha1.Service, body []byte, signature string) ([]v1alpha1.Service, error) {
	got, ok := strings.CutPrefix(signature, "sha256=")
	if !ok {
		return nil, nil
	}
	sig, err := hex.DecodeString(got)
	if err != nil {
		return nil, nil
	}

	var verified []v1alpha1.Service
	for _, svc := range services {
		ref := svc.Spec.Source.Trigger.Config.SecretRef
		var s corev1.Secret
		if err := r.APIReader.Get(ctx, client.ObjectKey{Namespace: svc.Namespace, Name: ref.Name}, &s); err != nil {
			if client.IgnoreNotFound(err) != nil {
				return nil, err
			}
			continue
		}
		key := s.Data[ref.Key]
		if len(key) == 0 {
			continue
		}
		mac := hmac.New(sha256.New, key)
		mac.Write(body)
		if hmac.Equal(sig, mac.Sum(nil)) {
			verified = append(verified, svc)
		}
	}
	return verified, nil
}

// request annotates the service's tracking instances with the delivery ID.
// Instances already annotated with it are skipped, so redelivered or
// duplicate webhooks do nothing.
func (r *Receiver) request(ctx context.Context, svc *v1alpha1.Service, delivery string) (int, error) {
	instances, err := controller.InstancesOf(ctx, r.Client, svc.Namespace, svc.Name)
	if err != nil {
		return 0, err
	}
	n := 0
	var errs []error
	for i := range instances {
		si := &instances[i]
		if si.Spec.Release.Type != v1alpha1.ReleaseTrack ||
			si.Annotations[v1alpha1.AnnotationResolveRequested] == delivery {
			continue
		}
		patch := client.MergeFrom(si.DeepCopy())
		if si.Annotations == nil {
			si.Annotations = map[string]string{}
		}
		si.Annotations[v1alpha1.AnnotationResolveRequested] = delivery
		if err := r.Client.Patch(ctx, si, patch); err != nil {
			errs = append(errs, fmt.Errorf("%s/%s: %w", si.Namespace, si.Name, err))
			continue
		}
		n++
	}
	return n, errors.Join(errs...)
}
