package controller

import (
	"context"
	"errors"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	utilruntime "k8s.io/apimachinery/pkg/util/runtime"
	clientgoscheme "k8s.io/client-go/kubernetes/scheme"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"

	"github.com/moonrakeproject/moonrake/packages/core/oci"
	v1alpha1 "github.com/moonrakeproject/moonrake/state/crd/api/v1alpha1"
)

const testPluginDigest = "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

type recordingPuller struct {
	inspectCalled   bool
	inspectHasDL    bool
	inspectDeadline time.Time
	inspectResult   *oci.InspectResult
	inspectErr      error

	fetchCalled   bool
	fetchHasDL    bool
	fetchDeadline time.Time
	fetchResult   *oci.CachedArtifact
	fetchErr      error
}

func (p *recordingPuller) Inspect(ctx context.Context, _ string, _ []byte) (*oci.InspectResult, error) {
	p.inspectCalled = true
	p.inspectDeadline, p.inspectHasDL = ctx.Deadline()
	return p.inspectResult, p.inspectErr
}

func (p *recordingPuller) Fetch(ctx context.Context, _ string, _ []byte) (*oci.CachedArtifact, error) {
	p.fetchCalled = true
	p.fetchDeadline, p.fetchHasDL = ctx.Deadline()
	return p.fetchResult, p.fetchErr
}

type recordingResolver struct {
	called   bool
	hasDL    bool
	deadline time.Time
	digest   string
	err      error
}

func (r *recordingResolver) Digest(ctx context.Context, _, _ string, _ *corev1.Secret) (string, error) {
	r.called = true
	r.deadline, r.hasDL = ctx.Deadline()
	return r.digest, r.err
}

func TestPluginReconcilerBoundsPullerContexts(t *testing.T) {
	t.Parallel()

	newTestReconciler := func(puller PluginPuller) *PluginReconciler {
		r := newFakePluginReconciler(t)
		r.Puller = puller
		return r
	}
	newTestPlugin := func() *v1alpha1.Plugin {
		return &v1alpha1.Plugin{
			ObjectMeta: metav1.ObjectMeta{Name: "demo", Generation: 1},
			Spec: v1alpha1.PluginSpec{
				Ref:   "ghcr.io/moonrakeproject/plugin-demo:1.0.0",
				Scope: v1alpha1.PluginScope{Type: v1alpha1.PluginScopeCluster},
			},
		}
	}
	newPuller := func() *recordingPuller {
		return &recordingPuller{
			inspectResult: &oci.InspectResult{
				Digest:     testPluginDigest,
				Compatible: true,
				Manifest: &oci.Manifest{
					Name:             "demo",
					Version:          "1.0.0",
					PluginAPIVersion: "1.0",
				},
			},
			fetchErr: errors.New("stop after recording fetch deadline"),
		}
	}

	t.Run("unbounded parent context gets default deadlines", func(t *testing.T) {
		t.Parallel()

		puller := newPuller()
		r := newTestReconciler(puller)
		plugin := newTestPlugin()
		status := &v1alpha1.PluginStatus{}

		before := time.Now()
		_, err := r.reconcile(context.Background(), plugin, status)
		after := time.Now()
		if err != nil {
			t.Fatalf("reconcile() unexpected error: %v", err)
		}

		if !puller.inspectCalled || !puller.inspectHasDL {
			t.Fatalf("Inspect called=%v hasDeadline=%v, want both true", puller.inspectCalled, puller.inspectHasDL)
		}
		if puller.inspectDeadline.Before(before) || puller.inspectDeadline.After(after.Add(pluginInspectTimeout)) {
			t.Fatalf("Inspect deadline = %v, want within [%v, %v]", puller.inspectDeadline, before, after.Add(pluginInspectTimeout))
		}

		if !puller.fetchCalled || !puller.fetchHasDL {
			t.Fatalf("Fetch called=%v hasDeadline=%v, want both true", puller.fetchCalled, puller.fetchHasDL)
		}
		if !puller.fetchDeadline.After(before.Add(pluginInspectTimeout)) || puller.fetchDeadline.After(after.Add(pluginFetchTimeout)) {
			t.Fatalf("Fetch deadline = %v, want within (%v, %v]", puller.fetchDeadline, before.Add(pluginInspectTimeout), after.Add(pluginFetchTimeout))
		}
	})

	t.Run("shorter parent deadline is preserved", func(t *testing.T) {
		t.Parallel()

		puller := newPuller()
		r := newTestReconciler(puller)
		plugin := newTestPlugin()
		status := &v1alpha1.PluginStatus{}

		parentCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		parentDeadline, _ := parentCtx.Deadline()

		if _, err := r.reconcile(parentCtx, plugin, status); err != nil {
			t.Fatalf("reconcile() unexpected error: %v", err)
		}

		if !puller.inspectCalled || !puller.inspectHasDL || !puller.inspectDeadline.Equal(parentDeadline) {
			t.Fatalf("Inspect deadline = (%v, %v), want exact parent deadline %v", puller.inspectDeadline, puller.inspectHasDL, parentDeadline)
		}
		if !puller.fetchCalled || !puller.fetchHasDL || !puller.fetchDeadline.Equal(parentDeadline) {
			t.Fatalf("Fetch deadline = (%v, %v), want exact parent deadline %v", puller.fetchDeadline, puller.fetchHasDL, parentDeadline)
		}
	})
}

func TestResolvePluginForComponentBoundsFetchContext(t *testing.T) {
	t.Parallel()

	scheme := runtime.NewScheme()
	utilruntime.Must(clientgoscheme.AddToScheme(scheme))
	utilruntime.Must(v1alpha1.AddToScheme(scheme))

	plugin := &v1alpha1.Plugin{
		ObjectMeta: metav1.ObjectMeta{Name: "demo"},
		Spec: v1alpha1.PluginSpec{
			Ref:   "ghcr.io/moonrakeproject/plugin-demo:1.0.0",
			Scope: v1alpha1.PluginScope{Type: v1alpha1.PluginScopeCluster},
		},
		Status: v1alpha1.PluginStatus{
			Phase:          v1alpha1.PluginPhaseReady,
			ResolvedDigest: testPluginDigest,
			Conditions: []metav1.Condition{{
				Type:   v1alpha1.ConditionReady,
				Status: metav1.ConditionTrue,
				Reason: v1alpha1.ReasonReconciled,
			}},
		},
	}
	comp := &v1alpha1.Component{
		ObjectMeta: metav1.ObjectMeta{Name: "db", Namespace: "proj"},
		Spec: v1alpha1.ComponentSpec{
			Plugin:        "demo",
			ComponentType: "postgres",
		},
	}
	c := fake.NewClientBuilder().WithScheme(scheme).WithObjects(plugin).Build()

	t.Run("unbounded parent context gets fetch deadline", func(t *testing.T) {
		t.Parallel()

		puller := &recordingPuller{
			fetchErr: errors.New("stop after recording fetch deadline"),
		}
		before := time.Now()
		_, reason, _, transient, err := resolvePluginForComponent(
			context.Background(), c, c, puller, "moonrake", "proj", comp,
		)
		after := time.Now()

		if err != nil || reason != v1alpha1.ReasonFetchFailed || !transient {
			t.Fatalf("resolvePluginForComponent() = (reason=%q, transient=%v, err=%v), want (FetchFailed, true, nil)", reason, transient, err)
		}
		if !puller.fetchCalled || !puller.fetchHasDL {
			t.Fatalf("Fetch called=%v hasDeadline=%v, want both true", puller.fetchCalled, puller.fetchHasDL)
		}
		if !puller.fetchDeadline.After(before.Add(pluginInspectTimeout)) || puller.fetchDeadline.After(after.Add(pluginFetchTimeout)) {
			t.Fatalf("Fetch deadline = %v, want within (%v, %v]", puller.fetchDeadline, before.Add(pluginInspectTimeout), after.Add(pluginFetchTimeout))
		}
	})

	t.Run("shorter parent deadline is preserved", func(t *testing.T) {
		t.Parallel()

		puller := &recordingPuller{
			fetchErr: errors.New("stop after recording fetch deadline"),
		}
		parentCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		parentDeadline, _ := parentCtx.Deadline()

		_, _, _, _, err := resolvePluginForComponent(
			parentCtx, c, c, puller, "moonrake", "proj", comp,
		)
		if err != nil {
			t.Fatalf("resolvePluginForComponent() unexpected error: %v", err)
		}
		if !puller.fetchCalled || !puller.fetchHasDL || !puller.fetchDeadline.Equal(parentDeadline) {
			t.Fatalf("Fetch deadline = (%v, %v), want exact parent deadline %v", puller.fetchDeadline, puller.fetchHasDL, parentDeadline)
		}
	})
}

func TestInstanceReconcilerResolveBoundsDigestContext(t *testing.T) {
	t.Parallel()

	newFixture := func() (*v1alpha1.Instance, *v1alpha1.Component, *instanceStatus) {
		inst := &v1alpha1.Instance{
			ObjectMeta: metav1.ObjectMeta{Name: "api", Namespace: "proj-dev", Generation: 1},
			Spec: v1alpha1.InstanceSpec{
				Component: "api",
				Release:   v1alpha1.Release{Type: v1alpha1.ReleaseTrack},
			},
		}
		comp := &v1alpha1.Component{
			ObjectMeta: metav1.ObjectMeta{Name: "api", Namespace: "proj"},
			Spec: v1alpha1.ComponentSpec{
				Source: v1alpha1.Source{
					Type:   v1alpha1.SourceGitHub,
					Config: v1alpha1.SourceConfig{Image: "ghcr.io/acme/api", Tag: "1.0"},
				},
			},
		}
		st := &instanceStatus{InstanceStatus: &v1alpha1.InstanceStatus{}, generation: 1}
		return inst, comp, st
	}

	t.Run("unbounded parent context gets resolve deadline", func(t *testing.T) {
		t.Parallel()

		res := &recordingResolver{digest: testPluginDigest}
		r := &InstanceReconciler{Resolver: res}
		inst, comp, st := newFixture()

		before := time.Now()
		r.resolve(context.Background(), inst, comp, nil, st)
		after := time.Now()

		if !res.called || !res.hasDL {
			t.Fatalf("Digest called=%v hasDeadline=%v, want both true", res.called, res.hasDL)
		}
		if res.deadline.Before(before) || res.deadline.After(after.Add(resolveDigestTimeout)) {
			t.Fatalf("Digest deadline = %v, want within [%v, %v]", res.deadline, before, after.Add(resolveDigestTimeout))
		}
	})

	t.Run("shorter parent deadline is preserved", func(t *testing.T) {
		t.Parallel()

		res := &recordingResolver{digest: testPluginDigest}
		r := &InstanceReconciler{Resolver: res}
		inst, comp, st := newFixture()

		parentCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		parentDeadline, _ := parentCtx.Deadline()

		r.resolve(parentCtx, inst, comp, nil, st)

		if !res.called || !res.hasDL || !res.deadline.Equal(parentDeadline) {
			t.Fatalf("Digest deadline = (%v, %v), want exact parent deadline %v", res.deadline, res.hasDL, parentDeadline)
		}
	})
}
