// Package kube constructs Kubernetes clients with the moonrake.io/v1alpha1 scheme.
package kube

import (
	"fmt"

	"k8s.io/apimachinery/pkg/runtime"
	utilruntime "k8s.io/apimachinery/pkg/util/runtime"
	"k8s.io/client-go/kubernetes"
	clientgoscheme "k8s.io/client-go/kubernetes/scheme"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"
	"sigs.k8s.io/controller-runtime/pkg/client"

	moonrakev1alpha1 "github.com/moonrakeproject/moonrake/apps/operator/api/v1alpha1"
)

// NewScheme returns a runtime.Scheme containing core Kubernetes types and
// moonrake.io/v1alpha1 CRDs.
func NewScheme() *runtime.Scheme {
	s := runtime.NewScheme()
	utilruntime.Must(clientgoscheme.AddToScheme(s))
	utilruntime.Must(moonrakev1alpha1.AddToScheme(s))
	return s
}

// Clients bundles the backend ServiceAccount clients (used for read-only
// discovery, SubjectAccessReviews, and release-namespace auth Secrets) along
// with a per-user client factory for user-scoped writes and sensitive reads.
type Clients struct {
	Client    client.WithWatch
	Clientset kubernetes.Interface
	Users     UserClients
	Settings  *SettingsStore
}

// Connect loads kubeconfig (from path if non-empty, else in-cluster) and
// builds typed clients.
func Connect(kubeconfigPath string) (*Clients, error) {
	restCfg, err := loadRestConfig(kubeconfigPath)
	if err != nil {
		return nil, fmt.Errorf("load kube config: %w", err)
	}
	// Every API request is authorized with SubjectAccessReviews, often
	// several per request, so client-go's default limit of 5 requests per
	// second would queue them. The API server answers them cheaply.
	restCfg.QPS = 100
	restCfg.Burst = 200
	scheme := NewScheme()
	k8sClient, err := client.NewWithWatch(restCfg, client.Options{Scheme: scheme})
	if err != nil {
		return nil, fmt.Errorf("create controller-runtime client: %w", err)
	}
	cs, err := kubernetes.NewForConfig(restCfg)
	if err != nil {
		return nil, fmt.Errorf("create kubernetes clientset: %w", err)
	}
	users, err := NewClientFactory(restCfg, scheme)
	if err != nil {
		return nil, fmt.Errorf("create user client factory: %w", err)
	}
	return &Clients{Client: k8sClient, Clientset: cs, Users: users}, nil
}

func loadRestConfig(path string) (*rest.Config, error) {
	if path != "" {
		return clientcmd.BuildConfigFromFlags("", path)
	}
	return rest.InClusterConfig()
}
