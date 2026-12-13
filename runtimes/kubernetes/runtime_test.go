package kubernetes

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	corev1 "k8s.io/api/core/v1"
	k8serrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/watch"
	k8s "k8s.io/client-go/kubernetes"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/rest"
	k8stesting "k8s.io/client-go/testing"

	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
	"github.com/moonrakeproject/moonrake/runtimes/kubernetes/logs"
	"github.com/moonrakeproject/moonrake/runtimes/kubernetes/settings"
)

func TestRuntimeBasics(t *testing.T) {
	rt := New(Config{})
	if got := rt.Name(); got != "kubernetes" {
		t.Fatalf("Name() = %q, want kubernetes", got)
	}

	target := driver.Target{Project: "shop", Environment: "prod", Component: "api"}
	wantHost := "api.shop-prod.svc.cluster.local"
	if got := rt.ServiceHost(target); got != wantHost {
		t.Fatalf("ServiceHost() = %q, want %q", got, wantHost)
	}
}

func TestRuntimeServiceHost(t *testing.T) {
	target := driver.Target{Project: "shop", Environment: "prod", Component: "api"}

	t.Run("default namespace", func(t *testing.T) {
		rt := New(Config{})
		want := "api.shop-prod.svc.cluster.local"
		if got := rt.ServiceHost(target); got != want {
			t.Fatalf("ServiceHost() = %q, want %q", got, want)
		}
	})

	t.Run("custom NamespaceFor", func(t *testing.T) {
		var seen driver.Target
		rt := New(Config{
			NamespaceFor: func(got driver.Target) string {
				seen = got
				return "custom-" + got.Project + "-" + got.Environment
			},
		})
		want := "api.custom-shop-prod.svc.cluster.local"
		if got := rt.ServiceHost(target); got != want {
			t.Fatalf("ServiceHost() = %q, want %q", got, want)
		}
		if seen.Project != target.Project || seen.Environment != target.Environment || seen.Component != target.Component {
			t.Fatalf("NamespaceFor received %+v, want %+v", seen, target)
		}
	})
}

func TestRuntimeEventsAndLogs(t *testing.T) {
	ctx := context.Background()
	target := driver.Target{Project: "shop", Environment: "prod", Component: "api"}

	cs := fake.NewClientset(
		&corev1.Event{
			ObjectMeta:     metav1.ObjectMeta{Name: "e1", Namespace: "shop-prod", UID: "u1"},
			Reason:         "Started",
			Message:        "Started container",
			InvolvedObject: corev1.ObjectReference{Kind: "Pod", Name: "api-pod-1"},
		},
		&corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{
				Name:      "api-pod-1",
				Namespace: "shop-prod",
				Labels:    map[string]string{logs.LabelComponent: "api"},
			},
			Spec: corev1.PodSpec{
				Containers: []corev1.Container{{Name: "app"}},
			},
		},
	)

	fakeWatcher := watch.NewFake()
	cs.PrependWatchReactor("events", k8stesting.DefaultWatchReactor(fakeWatcher, nil))

	rt := New(Config{
		ClientsetFor: func(context.Context) (k8s.Interface, error) {
			return cs, nil
		},
	})

	evs, err := rt.ListEvents(ctx, target)
	if err != nil {
		t.Fatalf("ListEvents() error = %v", err)
	}
	if len(evs) != 1 || evs[0].Kind != spec.EventReplicaStarted {
		t.Fatalf("ListEvents() = %+v, want 1 replica.started event", evs)
	}

	evCh, err := rt.StreamEvents(ctx, target)
	if err != nil {
		t.Fatalf("StreamEvents() error = %v", err)
	}
	go func() {
		fakeWatcher.Add(&corev1.Event{
			ObjectMeta:     metav1.ObjectMeta{Name: "e2", Namespace: "shop-prod", UID: "u2"},
			Type:           corev1.EventTypeWarning,
			Reason:         "Unhealthy",
			Message:        "Readiness probe failed",
			InvolvedObject: corev1.ObjectReference{Kind: "Pod", Name: "api-pod-1"},
		})
		fakeWatcher.Stop()
	}()
	ev := <-evCh
	if ev.Kind != spec.EventHealthUnhealthy {
		t.Fatalf("StreamEvents() got %+v, want health.unhealthy", ev)
	}

	if _, err := rt.TailLogs(ctx, target, spec.LogOptions{Limit: 10}); err != nil {
		t.Fatalf("TailLogs() error = %v", err)
	}
	logCh, err := rt.StreamLogs(ctx, target, spec.LogOptions{Limit: 10})
	if err != nil {
		t.Fatalf("StreamLogs() error = %v", err)
	}
	for range logCh {
	}
}

func TestRuntimeErrorMapping(t *testing.T) {
	ctx := context.Background()
	target := driver.Target{Project: "shop", Environment: "prod", Component: "api"}

	tests := []struct {
		name    string
		k8sErr  error
		wantErr error
	}{
		{
			name:    "forbidden",
			k8sErr:  k8serrors.NewForbidden(schema.GroupResource{Resource: "pods"}, "api", errors.New("denied")),
			wantErr: driver.ErrForbidden,
		},
		{
			name:    "not found",
			k8sErr:  k8serrors.NewNotFound(schema.GroupResource{Resource: "namespaces"}, "shop-prod"),
			wantErr: driver.ErrNotFound,
		},
		{
			name:    "unauthorized",
			k8sErr:  k8serrors.NewUnauthorized("invalid bearer token"),
			wantErr: driver.ErrUnauthorized,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			cs := fake.NewClientset()
			cs.PrependReactor("*", "*", func(k8stesting.Action) (bool, runtime.Object, error) {
				return true, nil, tc.k8sErr
			})
			cs.PrependWatchReactor("*", func(k8stesting.Action) (bool, watch.Interface, error) {
				return true, nil, tc.k8sErr
			})

			rt := New(Config{
				ClientsetFor: func(context.Context) (k8s.Interface, error) {
					return cs, nil
				},
			})

			if _, err := rt.TailLogs(ctx, target, spec.LogOptions{}); !errors.Is(err, tc.wantErr) {
				t.Errorf("TailLogs() err = %v, want %v", err, tc.wantErr)
			}
			if _, err := rt.StreamLogs(ctx, target, spec.LogOptions{}); !errors.Is(err, tc.wantErr) {
				t.Errorf("StreamLogs() err = %v, want %v", err, tc.wantErr)
			}
			if _, err := rt.ListEvents(ctx, target); !errors.Is(err, tc.wantErr) {
				t.Errorf("ListEvents() err = %v, want %v", err, tc.wantErr)
			}
			if _, err := rt.StreamEvents(ctx, target); !errors.Is(err, tc.wantErr) {
				t.Errorf("StreamEvents() err = %v, want %v", err, tc.wantErr)
			}
		})
	}
}

func TestRuntimeTailLogsMapsPodLogAuthErrors(t *testing.T) {
	target := driver.Target{Project: "shop", Environment: "prod", Component: "api"}

	tests := []struct {
		name    string
		status  metav1.Status
		wantErr error
	}{
		{
			name:    "forbidden on pods/log",
			status:  k8serrors.NewForbidden(schema.GroupResource{Resource: "pods/log"}, "api-1", errors.New("denied")).ErrStatus,
			wantErr: driver.ErrForbidden,
		},
		{
			name:    "unauthorized on pods/log",
			status:  k8serrors.NewUnauthorized("invalid bearer token").ErrStatus,
			wantErr: driver.ErrUnauthorized,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				if strings.HasSuffix(r.URL.Path, "/pods") {
					_ = json.NewEncoder(w).Encode(corev1.PodList{
						TypeMeta: metav1.TypeMeta{APIVersion: "v1", Kind: "PodList"},
						Items: []corev1.Pod{{
							ObjectMeta: metav1.ObjectMeta{
								Name:      "api-1",
								Namespace: "shop-prod",
								Labels:    map[string]string{logs.LabelComponent: "api"},
							},
							Spec: corev1.PodSpec{
								Containers: []corev1.Container{{Name: "app"}},
							},
						}},
					})
					return
				}
				if strings.HasSuffix(r.URL.Path, "/log") {
					st := tc.status
					st.TypeMeta = metav1.TypeMeta{APIVersion: "v1", Kind: "Status"}
					st.Status = metav1.StatusFailure
					w.WriteHeader(int(st.Code))
					_ = json.NewEncoder(w).Encode(st)
					return
				}
				http.NotFound(w, r)
			}))
			defer srv.Close()

			cs, err := k8s.NewForConfig(&rest.Config{
				Host: srv.URL,
				ContentConfig: rest.ContentConfig{
					ContentType: "application/json",
				},
			})
			if err != nil {
				t.Fatalf("k8s.NewForConfig: %v", err)
			}

			rt := New(Config{
				ClientsetFor: func(context.Context) (k8s.Interface, error) {
					return cs, nil
				},
			})

			if _, err := rt.TailLogs(context.Background(), target, spec.LogOptions{}); !errors.Is(err, tc.wantErr) {
				t.Fatalf("TailLogs() err = %v, want %v", err, tc.wantErr)
			}
		})
	}
}

func TestRuntimeAuthSettings(t *testing.T) {
	ctx := context.Background()

	t.Run("nil settings returns ErrUnsupported", func(t *testing.T) {
		rt := New(Config{})
		if _, err := rt.GetAuthSettings(ctx); !errors.Is(err, driver.ErrUnsupported) {
			t.Fatalf("GetAuthSettings() err = %v, want ErrUnsupported", err)
		}
		if err := rt.UpdateAuthSettings(ctx, spec.RuntimeAuthSettings{Mode: "impersonation"}); !errors.Is(err, driver.ErrUnsupported) {
			t.Fatalf("UpdateAuthSettings() err = %v, want ErrUnsupported", err)
		}
	})

	t.Run("delegates to settings store using Runtime.ClientsetFor fallback", func(t *testing.T) {
		saCS := fake.NewClientset()
		userCS := fake.NewClientset()
		store := settings.NewStore(settings.Config{
			SAClientset: saCS,
			Namespace:   "moonrake",
			OIDCEnabled: true,
		})
		rt := New(Config{
			ClientsetFor: func(context.Context) (k8s.Interface, error) {
				return userCS, nil
			},
			Settings: store,
		})

		got, err := rt.GetAuthSettings(ctx)
		if err != nil {
			t.Fatalf("GetAuthSettings() error = %v", err)
		}
		if got.Mode != string(settings.AuthModeImpersonation) || !got.OIDCEnabled {
			t.Fatalf("GetAuthSettings() = %+v", got)
		}

		if err := rt.UpdateAuthSettings(ctx, spec.RuntimeAuthSettings{Mode: string(settings.AuthModeTokenForwarding)}); err != nil {
			t.Fatalf("UpdateAuthSettings() error = %v", err)
		}
		cm, err := userCS.CoreV1().ConfigMaps("moonrake").Get(ctx, settings.ConfigMapName, metav1.GetOptions{})
		if err != nil {
			t.Fatalf("ConfigMap get error = %v", err)
		}
		if cm.Data[settings.KeyKubeAuthMode] != string(settings.AuthModeTokenForwarding) {
			t.Fatalf("ConfigMap mode = %q, want %q", cm.Data[settings.KeyKubeAuthMode], settings.AuthModeTokenForwarding)
		}
	})
}
