package api

import (
	"encoding/json"
	"fmt"
	"net/http"
	"time"

	corev1 "k8s.io/api/core/v1"
	k8serrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/watch"
	"sigs.k8s.io/controller-runtime/pkg/client"

	moonrakev1alpha1 "github.com/moonrakeproject/moonrake/apps/operator/api/v1alpha1"

	"github.com/moonrakeproject/moonrake/apps/backend/internal/k8sevents"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/platform/apierr"
)

const (
	sseDebounce  = 200 * time.Millisecond
	sseHeartbeat = 25 * time.Second
)

// streamEnvStatus watches ServiceInstances in an Environment namespace and
// pushes full status maps (keyed by service name) over SSE. Errors before the
// stream starts are returned; afterwards the stream just ends, including when
// the session expires.
func (h *Handler) streamEnvStatus(w http.ResponseWriter, r *http.Request) error {
	ns, err := h.envNamespace(r, r.PathValue("env"))
	if err != nil {
		return err
	}

	uc, err := h.userClient(r)
	if err != nil {
		return err
	}

	var list moonrakev1alpha1.ServiceInstanceList
	if err := uc.Client.List(r.Context(), &list, client.InNamespace(ns)); err != nil {
		return apierr.FromUserKube(err)
	}
	statuses := make(map[string]moonrakev1alpha1.ServiceInstanceStatus, len(list.Items))
	for i := range list.Items {
		si := &list.Items[i]
		statuses[si.Name] = si.Status
	}

	watcher, err := uc.Client.Watch(r.Context(), &moonrakev1alpha1.ServiceInstanceList{}, client.InNamespace(ns), &client.ListOptions{
		Raw: &metav1.ListOptions{ResourceVersion: list.ResourceVersion},
	})
	if err != nil {
		if k8serrors.IsForbidden(err) {
			return apierr.FromUserKube(err)
		}
		return apierr.ServiceUnavailable(err.Error())
	}
	defer watcher.Stop()

	rc := initSSE(w)
	send := func() bool {
		payload, err := json.Marshal(statuses)
		if err != nil {
			return false
		}
		if _, err := fmt.Fprintf(w, "data: %s\n\n", payload); err != nil {
			return false
		}
		return rc.Flush() == nil
	}

	if !send() {
		return nil
	}

	debounce := time.NewTimer(0)
	if !debounce.Stop() {
		<-debounce.C
	}
	defer debounce.Stop()
	heartbeat := time.NewTicker(sseHeartbeat)
	defer heartbeat.Stop()
	pending := false

	for {
		select {
		case <-r.Context().Done():
			return nil
		case ev, ok := <-watcher.ResultChan():
			if !ok {
				return nil
			}
			si, ok := ev.Object.(*moonrakev1alpha1.ServiceInstance)
			if !ok {
				continue
			}
			switch ev.Type {
			case watch.Added, watch.Modified:
				statuses[si.Name] = si.Status
			case watch.Deleted:
				delete(statuses, si.Name)
			default:
				continue
			}
			if !pending {
				pending = true
				debounce.Reset(sseDebounce)
			}
		case <-debounce.C:
			pending = false
			if !send() {
				return nil
			}
		case <-heartbeat.C:
			if _, err := fmt.Fprint(w, ": ping\n\n"); err != nil {
				return nil
			}
			if rc.Flush() != nil {
				return nil
			}
		}
	}
}

// streamServiceEvents watches Events in the Environment namespace and streams
// the ones about the given service over SSE.
func (h *Handler) streamServiceEvents(w http.ResponseWriter, r *http.Request) error {
	ns, err := h.envNamespace(r, r.PathValue("env"))
	if err != nil {
		return err
	}
	uc, err := h.userClient(r)
	if err != nil {
		return err
	}
	serviceName := r.PathValue("service")

	watcher, err := uc.Clientset.CoreV1().Events(ns).Watch(r.Context(), metav1.ListOptions{})
	if err != nil {
		if k8serrors.IsForbidden(err) {
			return apierr.FromUserKube(err)
		}
		return apierr.ServiceUnavailable(err.Error())
	}
	defer watcher.Stop()

	rc := initSSE(w)
	if _, err := fmt.Fprint(w, ": ready\n\n"); err != nil {
		return nil
	}
	if rc.Flush() != nil {
		return nil
	}

	heartbeat := time.NewTicker(sseHeartbeat)
	defer heartbeat.Stop()

	for {
		select {
		case <-r.Context().Done():
			return nil
		case ev, ok := <-watcher.ResultChan():
			if !ok {
				return nil
			}
			if ev.Type != watch.Added && ev.Type != watch.Modified {
				continue
			}
			ke, ok := ev.Object.(*corev1.Event)
			if !ok || !k8sevents.Matches(ke, serviceName) {
				continue
			}
			payload, err := json.Marshal(k8sevents.Convert(ke))
			if err != nil {
				continue
			}
			if _, err := fmt.Fprintf(w, "data: %s\n\n", payload); err != nil {
				return nil
			}
			if rc.Flush() != nil {
				return nil
			}
		case <-heartbeat.C:
			if _, err := fmt.Fprint(w, ": ping\n\n"); err != nil {
				return nil
			}
			if rc.Flush() != nil {
				return nil
			}
		}
	}
}

func initSSE(w http.ResponseWriter) *http.ResponseController {
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")
	return http.NewResponseController(w)
}
