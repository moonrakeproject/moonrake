// Package crd implements Moonrake's driver.State and driver.Authorizer contracts
// backed by Kubernetes CRDs (moonrake.io/v1alpha1), Secrets, SubjectAccessReviews,
// and RoleBindings/ClusterRoleBindings.
package crd

import (
	"context"
	"time"

	"k8s.io/apimachinery/pkg/watch"
	"k8s.io/client-go/kubernetes"
	"sigs.k8s.io/controller-runtime/pkg/client"

	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
)

const (
	// DefaultOperatorNamespace is used when Options.OperatorNamespace is empty.
	DefaultOperatorNamespace = "moonrake"
	// DefaultSARCachesTTL is the default SubjectAccessReview cache TTL.
	DefaultSARCacheTTL = 5 * time.Second
)

// Options configures a CRD-backed Store.
type Options struct {
	// Discovery is the service-account controller-runtime client used for
	// read-only discovery, operator-managed outputs, plugin tokens, and
	// non-user system operations.
	Discovery client.WithWatch
	// Clientset is the service-account Kubernetes clientset used for
	// SubjectAccessReviews and system Secrets.
	Clientset kubernetes.Interface
	// Users constructs per-identity Kubernetes clients (impersonation or OIDC
	// token forwarding). When non-nil and ctx carries a spec.Identity, all
	// mutations and sensitive reads execute through Users.ForIdentity.
	Users UserClients
	// OperatorNamespace is the namespace hosting shared registry Secrets,
	// system Secrets, and moonrake-settings (defaults to "moonrake").
	OperatorNamespace string
	// SARCacheTTL configures how long SubjectAccessReview answers are cached.
	// Zero disables caching; negative values use DefaultSARCacheTTL.
	SARCacheTTL time.Duration
	// NamespaceReadyTimeout caps how long Environments().Create waits for the
	// operator to create and label a newly created Project's namespace when the
	// namespace does not yet exist. Zero defaults to 30s.
	NamespaceReadyTimeout time.Duration
}

// Store implements driver.State backed by Kubernetes CRDs and core resources.
type Store struct {
	discovery             client.WithWatch
	clientset             kubernetes.Interface
	users                 UserClients
	operatorNS            string
	namespaceReadyTimeout time.Duration
	authorizer            *Authorizer
}

var _ driver.State = (*Store)(nil)

// NewStore creates a CRD-backed driver.State from opts.
func NewStore(opts Options) *Store {
	opNS := opts.OperatorNamespace
	if opNS == "" {
		opNS = DefaultOperatorNamespace
	}
	sarTTL := opts.SARCacheTTL
	if sarTTL < 0 {
		sarTTL = DefaultSARCacheTTL
	}
	nsTimeout := opts.NamespaceReadyTimeout
	if nsTimeout <= 0 {
		nsTimeout = 30 * time.Second
	}
	s := &Store{
		discovery:             opts.Discovery,
		clientset:             opts.Clientset,
		users:                 opts.Users,
		operatorNS:            opNS,
		namespaceReadyTimeout: nsTimeout,
	}
	s.authorizer = NewAuthorizer(AuthorizerOptions{
		Clientset:         opts.Clientset,
		Discovery:         opts.Discovery,
		Users:             opts.Users,
		OperatorNamespace: opNS,
		CacheTTL:          sarTTL,
	})
	return s
}

func (s *Store) Projects() driver.ProjectStore         { return &projectStore{store: s} }
func (s *Store) Environments() driver.EnvironmentStore { return &environmentStore{store: s} }
func (s *Store) Components() driver.ComponentStore     { return &componentStore{store: s} }
func (s *Store) Instances() driver.InstanceStore       { return &instanceStore{store: s} }
func (s *Store) Plugins() driver.PluginStore           { return &pluginStore{store: s} }
func (s *Store) Tasks() driver.TaskStore               { return &taskStore{store: s} }
func (s *Store) Changesets() driver.ChangesetStore     { return &changesetStore{store: s} }
func (s *Store) Secrets() driver.SecretStore                   { return &secretStore{store: s} }
func (s *Store) SecretStores() driver.SecretStoreConfigStore   { return &secretStoreConfigStore{store: s} }
func (s *Store) SystemSecrets() driver.SystemSecretStore       { return &systemSecretStore{store: s} }
func (s *Store) Registries() driver.RegistryStore      { return &registryStore{store: s} }
func (s *Store) Access() driver.Authorizer             { return s.authorizer }

// userClient returns the per-user client when ctx carries an authenticated
// spec.Identity and a UserClients factory is configured. If ForIdentity fails,
// the error is returned immediately (never falling back to the SA client).
// When no identity is present in ctx (system/operator operations), the SA
// discovery client is returned.
func (s *Store) userClient(ctx context.Context) (client.WithWatch, error) {
	if s.users != nil {
		if id, ok := spec.IdentityFromContext(ctx); ok {
			uc, err := s.users.ForIdentity(ctx, id)
			if err != nil {
				return nil, MapError(err)
			}
			return uc.Client, nil
		}
	}
	return s.discovery, nil
}

// watchResource adapts a controller-runtime Watch stream into a typed driver.WatchEvent channel.
func watchResource[T any, O client.Object](
	ctx context.Context,
	cl client.WithWatch,
	list client.ObjectList,
	convert func(O) T,
	opts ...client.ListOption,
) (<-chan driver.WatchEvent[T], error) {
	w, err := cl.Watch(ctx, list, opts...)
	if err != nil {
		return nil, MapError(err)
	}
	ch := make(chan driver.WatchEvent[T], 16)
	go func() {
		defer close(ch)
		defer w.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case ev, ok := <-w.ResultChan():
				if !ok {
					return
				}
				var evType driver.WatchEventType
				switch ev.Type {
				case watch.Added:
					evType = driver.WatchAdded
				case watch.Modified:
					evType = driver.WatchModified
				case watch.Deleted:
					evType = driver.WatchDeleted
				default:
					continue
				}
				obj, ok := ev.Object.(O)
				if !ok {
					continue
				}
				select {
				case ch <- driver.WatchEvent[T]{Type: evType, Object: convert(obj)}:
				case <-ctx.Done():
					return
				}
			}
		}
	}()
	return ch, nil
}
