// Package webhook adapts packages/core/webhook to Kubernetes controller-runtime
// clients and event recording inside the Moonrake operator.
package webhook

import (
	"context"
	"fmt"
	"maps"
	"net/http"
	"strings"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/tools/events"
	"sigs.k8s.io/controller-runtime/pkg/client"

	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
	corewebhook "github.com/moonrakeproject/moonrake/packages/core/webhook"
	"github.com/moonrakeproject/moonrake/runtimes/kubernetes/operator/internal/controller"
	v1alpha1 "github.com/moonrakeproject/moonrake/state/crd/api/v1alpha1"
)

// Path is where GitHub sends webhooks.
const Path = corewebhook.Path

// Receiver verifies GitHub webhooks and annotates the tracking Instances of
// matching Components by delegating HTTP handling, HMAC verification, and
// idempotent deduplication to packages/core/webhook.
type Receiver struct {
	// Client reads Components and Instances and patches instances.
	Client client.Client
	// APIReader reads webhook Secrets, which are not cached.
	APIReader client.Reader
	Recorder  events.EventRecorder
}

// +kubebuilder:rbac:groups=events.k8s.io,resources=events,verbs=create;patch

func (r *Receiver) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	coreRec := corewebhook.NewReceiver(&kubeStore{
		client:    r.Client,
		apiReader: r.APIReader,
	})
	if r.Recorder != nil {
		coreRec.OnInvalidSignature = func(_ context.Context, comp spec.Component, delivery string) {
			ref := &v1alpha1.Component{
				ObjectMeta: metav1.ObjectMeta{
					Namespace: comp.Project,
					Name:      comp.Name,
				},
			}
			r.Recorder.Eventf(ref, nil, corev1.EventTypeWarning, "InvalidSignature", "VerifyWebhook",
				"rejected webhook delivery %s: missing or invalid X-Hub-Signature-256", delivery)
		}
	}
	coreRec.ServeHTTP(w, req)
}

type kubeStore struct {
	client    client.Client
	apiReader client.Reader
}

var _ corewebhook.Store = (*kubeStore)(nil)

func (s *kubeStore) ListComponents(ctx context.Context) ([]spec.Component, error) {
	var list v1alpha1.ComponentList
	if err := s.client.List(ctx, &list); err != nil {
		return nil, err
	}
	out := make([]spec.Component, 0, len(list.Items))
	for i := range list.Items {
		c := &list.Items[i]
		src := &spec.Source{
			Type: spec.SourceType(c.Spec.Source.Type),
			Config: spec.SourceConfig{
				Repo:  c.Spec.Source.Config.Repo,
				Image: c.Spec.Source.Config.Image,
				Tag:   c.Spec.Source.Config.Tag,
			},
		}
		if t := c.Spec.Source.Trigger; t != nil {
			evs := make([]spec.WebhookEvent, len(t.Config.Events))
			for j, e := range t.Config.Events {
				evs[j] = spec.WebhookEvent(e)
			}
			src.Trigger = &spec.Trigger{
				Type: spec.TriggerType(t.Type),
				Config: spec.TriggerConfig{
					Events: evs,
					SecretRef: spec.SecretKeyRef{
						Name: t.Config.SecretRef.Name,
						Key:  t.Config.SecretRef.Key,
					},
				},
			}
		}
		out = append(out, spec.Component{
			Name:    c.Name,
			Project: c.Namespace,
			Spec: spec.ComponentSpec{
				Source: src,
			},
		})
	}
	return out, nil
}

func (s *kubeStore) GetWebhookSecret(ctx context.Context, project string, ref spec.SecretKeyRef) ([]byte, error) {
	if strings.TrimSpace(ref.Name) == "" || strings.TrimSpace(ref.Key) == "" {
		return nil, driver.ErrInvalid
	}
	var sec corev1.Secret
	if err := s.apiReader.Get(ctx, client.ObjectKey{Namespace: project, Name: ref.Name}, &sec); err != nil {
		switch {
		case apierrors.IsNotFound(err):
			return nil, driver.ErrNotFound
		case apierrors.IsForbidden(err):
			return nil, fmt.Errorf("%w: %w", driver.ErrForbidden, err)
		case apierrors.IsInvalid(err), apierrors.IsBadRequest(err):
			return nil, fmt.Errorf("%w: %w", driver.ErrInvalid, err)
		default:
			return nil, err
		}
	}
	val := sec.Data[ref.Key]
	if len(val) == 0 {
		return nil, driver.ErrNotFound
	}
	return val, nil
}

func (s *kubeStore) ListComponentInstances(ctx context.Context, project, component string) ([]spec.Instance, error) {
	instances, err := controller.InstancesOf(ctx, s.client, project, component)
	if err != nil {
		return nil, err
	}
	out := make([]spec.Instance, 0, len(instances))
	for i := range instances {
		inst := &instances[i]
		env := inst.Labels[v1alpha1.LabelEnvironment]
		if env == "" {
			env = strings.TrimPrefix(inst.Namespace, project+"-")
		}
		rel := &spec.Release{Type: spec.ReleaseType(inst.Spec.Release.Type)}
		if inst.Spec.Release.Config != nil {
			rel.Config = &spec.ReleaseConfig{
				Tag:    inst.Spec.Release.Config.Tag,
				Digest: inst.Spec.Release.Config.Digest,
			}
		}
		out = append(out, spec.Instance{
			Name:        inst.Name,
			Project:     project,
			Environment: env,
			Annotations: maps.Clone(inst.Annotations),
			Spec: spec.InstanceSpec{
				Component: inst.Spec.Component,
				Release:   rel,
			},
		})
	}
	return out, nil
}

func (s *kubeStore) RequestResolve(ctx context.Context, inst spec.Instance, delivery string) error {
	ns := v1alpha1.EnvironmentNamespace(inst.Project, inst.Environment)
	var obj v1alpha1.Instance
	if err := s.client.Get(ctx, client.ObjectKey{Namespace: ns, Name: inst.Name}, &obj); err != nil {
		return fmt.Errorf("%s/%s: %w", ns, inst.Name, err)
	}
	patch := client.MergeFrom(obj.DeepCopy())
	if obj.Annotations == nil {
		obj.Annotations = map[string]string{}
	}
	obj.Annotations[v1alpha1.AnnotationResolveRequested] = delivery
	if err := s.client.Patch(ctx, &obj, patch); err != nil {
		return fmt.Errorf("%s/%s: %w", ns, inst.Name, err)
	}
	return nil
}
