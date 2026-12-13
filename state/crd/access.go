package crd

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	authorizationv1 "k8s.io/api/authorization/v1"
	rbacv1 "k8s.io/api/rbac/v1"
	k8serrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/util/cache"
	"k8s.io/apimachinery/pkg/util/validation"
	"k8s.io/client-go/kubernetes"
	"sigs.k8s.io/controller-runtime/pkg/client"

	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/packages/core/rbac"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
	v1alpha1 "github.com/moonrakeproject/moonrake/state/crd/api/v1alpha1"
)

const (
	groupMoonrake             = "moonrake.io"
	groupCore                 = ""
	groupRBAC                 = "rbac.authorization.k8s.io"
	settingsConfigMapName     = "moonrake-settings"
	actionGrantResourcePrefix = "instances/plugin."
)

// SARCheck is one Kubernetes SubjectAccessReview resource check.
type SARCheck struct {
	Verb        string
	Group       string
	Resource    string
	Subresource string
	Namespace   string
	Name        string
}

// AuthorizerOptions configures a Kubernetes RBAC-backed driver.Authorizer.
type AuthorizerOptions struct {
	Clientset         kubernetes.Interface
	Discovery         client.Reader
	Users             UserClients
	OperatorNamespace string
	CacheTTL          time.Duration
}

// Authorizer implements driver.Authorizer using Kubernetes SubjectAccessReviews
// (with LRU TTL caching) and standard RoleBindings/ClusterRoleBindings.
type Authorizer struct {
	cs         kubernetes.Interface
	discovery  client.Reader
	users      UserClients
	operatorNS string
	cache      *cache.LRUExpireCache
	ttl        time.Duration
}

var _ driver.Authorizer = (*Authorizer)(nil)

// NewAuthorizer creates a Kubernetes RBAC-backed Authorizer.
func NewAuthorizer(opts AuthorizerOptions) *Authorizer {
	opNS := opts.OperatorNamespace
	if opNS == "" {
		opNS = DefaultOperatorNamespace
	}
	return &Authorizer{
		cs:         opts.Clientset,
		discovery:  opts.Discovery,
		users:      opts.Users,
		operatorNS: opNS,
		cache:      cache.NewLRUExpireCache(4096),
		ttl:        opts.CacheTTL,
	}
}

// Can evaluates whether the authenticated spec.Identity in ctx is permitted to
// perform perm according to Kubernetes RBAC.
func (a *Authorizer) Can(ctx context.Context, perm driver.Permission) (bool, error) {
	id, ok := spec.IdentityFromContext(ctx)
	if !ok {
		return false, fmt.Errorf("%w: no identity in context", driver.ErrUnauthorized)
	}
	return a.canIdentity(ctx, id, perm)
}

// CanBatch evaluates multiple permissions concurrently while preserving input order.
func (a *Authorizer) CanBatch(ctx context.Context, perms []driver.Permission) ([]bool, error) {
	id, ok := spec.IdentityFromContext(ctx)
	if !ok {
		return nil, fmt.Errorf("%w: no identity in context", driver.ErrUnauthorized)
	}
	if len(perms) == 0 {
		return []bool{}, nil
	}
	results := make([]bool, len(perms))
	errs := make([]error, len(perms))
	sem := make(chan struct{}, 16)
	var wg sync.WaitGroup
	for i := range perms {
		sem <- struct{}{}
		wg.Go(func() {
			defer func() { <-sem }()
			results[i], errs[i] = a.canIdentity(ctx, id, perms[i])
		})
	}
	wg.Wait()
	for _, err := range errs {
		if err != nil {
			return nil, err
		}
	}
	return results, nil
}

func (a *Authorizer) canIdentity(ctx context.Context, id spec.Identity, perm driver.Permission) (bool, error) {
	// Project read matches Moonrake's canViewProject invariant: either the user
	// can list Components in the project namespace, or they can list Instances
	// in at least one Environment of the project.
	if perm.Action == rbac.ActionProjectsRead && perm.Scope.Level == driver.ScopeProject && perm.Scope.Project != "" {
		allowed, err := a.allowedSAR(ctx, id, SARCheck{
			Verb:      "list",
			Group:     groupMoonrake,
			Resource:  "components",
			Namespace: perm.Scope.Project,
		})
		if err != nil || allowed {
			return allowed, err
		}
		if a.discovery == nil {
			return false, nil
		}
		var envList v1alpha1.EnvironmentList
		if err := a.discovery.List(ctx, &envList, client.InNamespace(perm.Scope.Project)); err != nil {
			return false, MapError(err)
		}
		for i := range envList.Items {
			envNS := v1alpha1.EnvironmentNamespace(perm.Scope.Project, envList.Items[i].Name)
			ok, err := a.allowedSAR(ctx, id, SARCheck{
				Verb:      "list",
				Group:     groupMoonrake,
				Resource:  "instances",
				Namespace: envNS,
			})
			if err != nil {
				return false, err
			}
			if ok {
				return true, nil
			}
		}
		return false, nil
	}

	check, err := a.permissionToSAR(perm)
	if err != nil {
		return false, err
	}
	return a.allowedSAR(ctx, id, check)
}

// permissionToSAR translates a semantic driver.Permission into its Kubernetes
// SubjectAccessReview ResourceAttributes check. Namespaced resources require a
// non-empty namespace so incomplete scopes fail closed rather than evaluating
// cluster-wide permissions.
func (a *Authorizer) permissionToSAR(perm driver.Permission) (SARCheck, error) {
	check, err := a.buildSARCheck(perm)
	if err != nil {
		return SARCheck{}, err
	}
	if !isClusterScopedSAR(check) && check.Namespace == "" {
		return SARCheck{}, fmt.Errorf("%w: incomplete scope for action %q", driver.ErrInvalid, perm.Action)
	}
	return check, nil
}

func isClusterScopedSAR(c SARCheck) bool {
	return (c.Group == groupMoonrake && (c.Resource == "projects" || c.Resource == "plugins" || c.Resource == "secretstores")) ||
		(c.Group == groupRBAC && c.Resource == "clusterrolebindings")
}

func (a *Authorizer) buildSARCheck(perm driver.Permission) (SARCheck, error) {
	scopeNS := a.scopeNamespace(perm.Scope)
	projNS := projectScopeNamespace(perm.Scope)

	if rbac.IsPluginAction(perm.Action) {
		return SARCheck{
			Verb:        "execute",
			Group:       groupMoonrake,
			Resource:    "instances",
			Subresource: perm.Action,
			Namespace:   scopeNS,
			Name:        perm.Resource,
		}, nil
	}

	switch perm.Action {
	case rbac.ActionProjectsRead:
		switch perm.Scope.Level {
		case driver.ScopeCluster:
			return SARCheck{Verb: "list", Group: groupMoonrake, Resource: "projects", Name: perm.Resource}, nil
		case driver.ScopeProject:
			return SARCheck{Verb: "list", Group: groupMoonrake, Resource: "components", Namespace: projNS}, nil
		default:
			return SARCheck{}, fmt.Errorf("%w: unsupported scope level %q for action %q", driver.ErrInvalid, perm.Scope.Level, perm.Action)
		}
	case rbac.ActionProjectsCreate:
		return SARCheck{Verb: "create", Group: groupMoonrake, Resource: "projects"}, nil
	case rbac.ActionProjectsUpdate:
		name := perm.Resource
		if name == "" {
			name = perm.Scope.Project
		}
		return SARCheck{Verb: "update", Group: groupMoonrake, Resource: "projects", Name: name}, nil
	case rbac.ActionProjectsDelete:
		name := perm.Resource
		if name == "" {
			name = perm.Scope.Project
		}
		return SARCheck{Verb: "delete", Group: groupMoonrake, Resource: "projects", Name: name}, nil

	case rbac.ActionEnvironmentsRead:
		if perm.Scope.Level == driver.ScopeEnvironment {
			return SARCheck{Verb: "list", Group: groupMoonrake, Resource: "instances", Namespace: scopeNS}, nil
		}
		return SARCheck{Verb: "list", Group: groupMoonrake, Resource: "environments", Namespace: projNS, Name: perm.Resource}, nil
	case rbac.ActionEnvironmentsCreate:
		return SARCheck{Verb: "create", Group: groupMoonrake, Resource: "environments", Namespace: projNS}, nil
	case rbac.ActionEnvironmentsUpdate:
		return SARCheck{Verb: "update", Group: groupMoonrake, Resource: "environments", Namespace: scopeNS, Name: perm.Resource}, nil
	case rbac.ActionEnvironmentsDelete:
		return SARCheck{Verb: "delete", Group: groupMoonrake, Resource: "environments", Namespace: projNS, Name: perm.Resource}, nil
	case rbac.ActionEnvironmentsWrite:
		if perm.Scope.Level == driver.ScopeEnvironment {
			return SARCheck{Verb: "update", Group: groupMoonrake, Resource: "environments", Namespace: scopeNS, Name: perm.Resource}, nil
		}
		verb := "create"
		if perm.Resource != "" {
			verb = "delete"
		}
		return SARCheck{Verb: verb, Group: groupMoonrake, Resource: "environments", Namespace: projNS, Name: perm.Resource}, nil

	case rbac.ActionComponentsRead:
		return SARCheck{Verb: "list", Group: groupMoonrake, Resource: "components", Namespace: projNS, Name: perm.Resource}, nil
	case rbac.ActionComponentsCreate:
		return SARCheck{Verb: "create", Group: groupMoonrake, Resource: "components", Namespace: projNS}, nil
	case rbac.ActionComponentsUpdate:
		return SARCheck{Verb: "patch", Group: groupMoonrake, Resource: "components", Namespace: projNS, Name: perm.Resource}, nil
	case rbac.ActionComponentsDelete:
		return SARCheck{Verb: "delete", Group: groupMoonrake, Resource: "components", Namespace: projNS, Name: perm.Resource}, nil
	case rbac.ActionComponentsWrite:
		verb := "create"
		if perm.Resource != "" {
			verb = "patch"
		}
		return SARCheck{Verb: verb, Group: groupMoonrake, Resource: "components", Namespace: projNS, Name: perm.Resource}, nil

	case rbac.ActionInstancesRead:
		verb := "list"
		if perm.Resource != "" {
			verb = "get"
		}
		return SARCheck{Verb: verb, Group: groupMoonrake, Resource: "instances", Namespace: scopeNS, Name: perm.Resource}, nil
	case rbac.ActionInstancesWatch:
		return SARCheck{Verb: "watch", Group: groupMoonrake, Resource: "instances", Namespace: scopeNS}, nil
	case rbac.ActionInstancesDeploy:
		return SARCheck{Verb: "update", Group: groupMoonrake, Resource: "instances", Subresource: "deploy", Namespace: scopeNS, Name: perm.Resource}, nil
	case rbac.ActionInstancesScale:
		return SARCheck{Verb: "update", Group: groupMoonrake, Resource: "instances", Subresource: "scale", Namespace: scopeNS, Name: perm.Resource}, nil
	case rbac.ActionInstancesWrite:
		return SARCheck{Verb: "update", Group: groupMoonrake, Resource: "instances", Namespace: scopeNS, Name: perm.Resource}, nil

	case rbac.ActionPluginsRead:
		verb := "list"
		if perm.Resource != "" {
			verb = "get"
		}
		return SARCheck{Verb: verb, Group: groupMoonrake, Resource: "plugins", Name: perm.Resource}, nil
	case rbac.ActionPluginsCreate:
		return SARCheck{Verb: "create", Group: groupMoonrake, Resource: "plugins"}, nil
	case rbac.ActionPluginsUpdate:
		return SARCheck{Verb: "patch", Group: groupMoonrake, Resource: "plugins", Name: perm.Resource}, nil
	case rbac.ActionPluginsDelete:
		return SARCheck{Verb: "delete", Group: groupMoonrake, Resource: "plugins", Name: perm.Resource}, nil
	case rbac.ActionPluginsManage:
		verb := "create"
		if perm.Resource != "" {
			verb = "patch"
		}
		return SARCheck{Verb: verb, Group: groupMoonrake, Resource: "plugins", Name: perm.Resource}, nil

	case rbac.ActionTasksRead:
		verb := "list"
		if perm.Resource != "" {
			verb = "get"
		}
		return SARCheck{Verb: verb, Group: groupMoonrake, Resource: "tasks", Namespace: scopeNS, Name: perm.Resource}, nil
	case rbac.ActionTasksWrite:
		return SARCheck{Verb: "create", Group: groupMoonrake, Resource: "tasks", Namespace: scopeNS, Name: perm.Resource}, nil

	case rbac.ActionChangesetsRead:
		verb := "list"
		if perm.Resource != "" {
			verb = "get"
		}
		return SARCheck{Verb: verb, Group: groupMoonrake, Resource: "changesets", Namespace: scopeNS, Name: perm.Resource}, nil
	case rbac.ActionChangesetsWatch:
		return SARCheck{Verb: "watch", Group: groupMoonrake, Resource: "changesets", Namespace: scopeNS}, nil
	case rbac.ActionChangesetsWrite:
		return SARCheck{Verb: "update", Group: groupMoonrake, Resource: "changesets", Namespace: scopeNS, Name: perm.Resource}, nil

	case rbac.ActionLogsRead:
		return SARCheck{Verb: "get", Group: groupCore, Resource: "pods", Subresource: "log", Namespace: scopeNS, Name: perm.Resource}, nil
	case rbac.ActionEventsRead:
		return SARCheck{Verb: "list", Group: groupCore, Resource: "events", Namespace: scopeNS}, nil
	case rbac.ActionEventsWatch:
		return SARCheck{Verb: "watch", Group: groupCore, Resource: "events", Namespace: scopeNS}, nil

	case rbac.ActionSecretsRead:
		return SARCheck{Verb: "list", Group: groupCore, Resource: "secrets", Namespace: scopeNS, Name: perm.Resource}, nil
	case rbac.ActionSecretsCreate:
		return SARCheck{Verb: "create", Group: groupCore, Resource: "secrets", Namespace: scopeNS}, nil
	case rbac.ActionSecretsUpdate:
		return SARCheck{Verb: "update", Group: groupCore, Resource: "secrets", Namespace: scopeNS, Name: perm.Resource}, nil
	case rbac.ActionSecretsDelete:
		return SARCheck{Verb: "delete", Group: groupCore, Resource: "secrets", Namespace: scopeNS, Name: perm.Resource}, nil
	case rbac.ActionSecretsWrite:
		verb := "create"
		if perm.Resource != "" {
			verb = "update"
		}
		return SARCheck{Verb: verb, Group: groupCore, Resource: "secrets", Namespace: scopeNS, Name: perm.Resource}, nil

	case rbac.ActionRegistriesRead:
		ns, err := a.registryNamespace(perm.Scope)
		if err != nil {
			return SARCheck{}, err
		}
		return SARCheck{Verb: "list", Group: groupCore, Resource: "secrets", Namespace: ns, Name: perm.Resource}, nil
	case rbac.ActionRegistriesCreate:
		ns, err := a.registryNamespace(perm.Scope)
		if err != nil {
			return SARCheck{}, err
		}
		return SARCheck{Verb: "create", Group: groupCore, Resource: "secrets", Namespace: ns}, nil
	case rbac.ActionRegistriesUpdate:
		ns, err := a.registryNamespace(perm.Scope)
		if err != nil {
			return SARCheck{}, err
		}
		return SARCheck{Verb: "update", Group: groupCore, Resource: "secrets", Namespace: ns, Name: perm.Resource}, nil
	case rbac.ActionRegistriesDelete:
		ns, err := a.registryNamespace(perm.Scope)
		if err != nil {
			return SARCheck{}, err
		}
		return SARCheck{Verb: "delete", Group: groupCore, Resource: "secrets", Namespace: ns, Name: perm.Resource}, nil
	case rbac.ActionRegistriesWrite:
		ns, err := a.registryNamespace(perm.Scope)
		if err != nil {
			return SARCheck{}, err
		}
		verb := "create"
		if perm.Resource != "" {
			verb = "update"
		}
		return SARCheck{Verb: verb, Group: groupCore, Resource: "secrets", Namespace: ns, Name: perm.Resource}, nil

	case rbac.ActionAccessRead:
		if perm.Scope.Level == driver.ScopeCluster {
			return SARCheck{Verb: "list", Group: groupRBAC, Resource: "clusterrolebindings"}, nil
		}
		return SARCheck{Verb: "list", Group: groupRBAC, Resource: "rolebindings", Namespace: scopeNS}, nil
	case rbac.ActionAccessCreate:
		if perm.Scope.Level == driver.ScopeCluster {
			return SARCheck{Verb: "create", Group: groupRBAC, Resource: "clusterrolebindings"}, nil
		}
		return SARCheck{Verb: "create", Group: groupRBAC, Resource: "rolebindings", Namespace: scopeNS}, nil
	case rbac.ActionAccessDelete:
		if perm.Scope.Level == driver.ScopeCluster {
			return SARCheck{Verb: "delete", Group: groupRBAC, Resource: "clusterrolebindings", Name: perm.Resource}, nil
		}
		return SARCheck{Verb: "delete", Group: groupRBAC, Resource: "rolebindings", Namespace: scopeNS, Name: perm.Resource}, nil
	case rbac.ActionAccessManage:
		verb := "create"
		if perm.Resource != "" {
			verb = "delete"
		}
		if perm.Scope.Level == driver.ScopeCluster {
			return SARCheck{Verb: verb, Group: groupRBAC, Resource: "clusterrolebindings", Name: perm.Resource}, nil
		}
		return SARCheck{Verb: verb, Group: groupRBAC, Resource: "rolebindings", Namespace: scopeNS, Name: perm.Resource}, nil

	case rbac.ActionSettingsRead:
		return SARCheck{Verb: "get", Group: groupCore, Resource: "configmaps", Namespace: a.operatorNS, Name: settingsConfigMapName}, nil
	case rbac.ActionSettingsManage:
		return SARCheck{Verb: "update", Group: groupCore, Resource: "configmaps", Namespace: a.operatorNS, Name: settingsConfigMapName}, nil

	case rbac.ActionSecretStoresRead:
		verb := "list"
		if perm.Resource != "" {
			verb = "get"
		}
		return SARCheck{Verb: verb, Group: groupMoonrake, Resource: "secretstores", Name: perm.Resource}, nil
	case rbac.ActionSecretStoresCreate:
		return SARCheck{Verb: "create", Group: groupMoonrake, Resource: "secretstores"}, nil
	case rbac.ActionSecretStoresUpdate:
		return SARCheck{Verb: "patch", Group: groupMoonrake, Resource: "secretstores", Name: perm.Resource}, nil
	case rbac.ActionSecretStoresDelete:
		return SARCheck{Verb: "delete", Group: groupMoonrake, Resource: "secretstores", Name: perm.Resource}, nil
	case rbac.ActionSecretStoresManage:
		verb := "create"
		if perm.Resource != "" {
			verb = "patch"
		}
		return SARCheck{Verb: verb, Group: groupMoonrake, Resource: "secretstores", Name: perm.Resource}, nil

	default:
		return SARCheck{}, fmt.Errorf("%w: unknown permission action %q", driver.ErrInvalid, perm.Action)
	}
}

func (a *Authorizer) registryNamespace(scope driver.Scope) (string, error) {
	switch scope.Level {
	case driver.ScopeCluster:
		if a.operatorNS == "" {
			return "", fmt.Errorf("%w: operator namespace is required for cluster registry scope", driver.ErrInvalid)
		}
		return a.operatorNS, nil
	case driver.ScopeProject:
		if scope.Project == "" {
			return "", fmt.Errorf("%w: project is required for project registry scope", driver.ErrInvalid)
		}
		return scope.Project, nil
	default:
		return "", fmt.Errorf("%w: unsupported scope level %q for registry action", driver.ErrInvalid, scope.Level)
	}
}

func projectScopeNamespace(scope driver.Scope) string {
	if scope.Level == driver.ScopeProject {
		return scope.Project
	}
	return ""
}

func (a *Authorizer) scopeNamespace(scope driver.Scope) string {
	switch scope.Level {
	case driver.ScopeProject:
		return scope.Project
	case driver.ScopeEnvironment:
		if scope.Project == "" || scope.Environment == "" {
			return ""
		}
		return v1alpha1.EnvironmentNamespace(scope.Project, scope.Environment)
	default:
		return ""
	}
}

func (a *Authorizer) allowedSAR(ctx context.Context, id spec.Identity, c SARCheck) (bool, error) {
	if a.cs == nil {
		return false, fmt.Errorf("crd: kubernetes clientset is not configured for SubjectAccessReviews")
	}
	key := sarCacheKey(id, c)
	if a.ttl > 0 {
		if v, ok := a.cache.Get(key); ok {
			allowed, _ := v.(bool)
			return allowed, nil
		}
	}
	review := &authorizationv1.SubjectAccessReview{
		Spec: authorizationv1.SubjectAccessReviewSpec{
			User:   id.User,
			Groups: id.Groups,
			ResourceAttributes: &authorizationv1.ResourceAttributes{
				Verb:        c.Verb,
				Group:       c.Group,
				Resource:    c.Resource,
				Subresource: c.Subresource,
				Namespace:   c.Namespace,
				Name:        c.Name,
			},
		},
	}
	res, err := a.cs.AuthorizationV1().SubjectAccessReviews().Create(ctx, review, metav1.CreateOptions{})
	if err != nil {
		return false, fmt.Errorf("subject access review: %w", MapError(err))
	}
	if a.ttl > 0 {
		a.cache.Add(key, res.Status.Allowed, a.ttl)
	}
	return res.Status.Allowed, nil
}

func sarCacheKey(id spec.Identity, c SARCheck) string {
	groups := slices.Clone(id.Groups)
	slices.Sort(groups)
	groups = slices.Compact(groups)
	h := sha256.New()
	var lenBuf [8]byte
	writeLenPrefixed := func(s string) {
		binary.BigEndian.PutUint64(lenBuf[:], uint64(len(s)))
		h.Write(lenBuf[:])
		h.Write([]byte(s))
	}
	writeLenPrefixed(id.User)
	binary.BigEndian.PutUint64(lenBuf[:], uint64(len(groups)))
	h.Write(lenBuf[:])
	for _, g := range groups {
		writeLenPrefixed(g)
	}
	for _, part := range []string{c.Verb, c.Group, c.Resource, c.Subresource, c.Namespace, c.Name} {
		writeLenPrefixed(part)
	}
	return hex.EncodeToString(h.Sum(nil))
}

func (a *Authorizer) bindingClient(ctx context.Context) (client.Client, error) {
	if a.users != nil {
		if id, ok := spec.IdentityFromContext(ctx); ok {
			uc, err := a.users.ForIdentity(ctx, id)
			if err != nil {
				return nil, MapError(err)
			}
			return uc.Client, nil
		}
	}
	if cl, ok := a.discovery.(client.Client); ok {
		return cl, nil
	}
	return nil, fmt.Errorf("crd: write-capable client is not configured for role bindings")
}

// ListBindings returns Moonrake role bindings and action-grant bindings at scope.
func (a *Authorizer) ListBindings(ctx context.Context, scope driver.Scope) ([]spec.RoleBinding, error) {
	cl, err := a.bindingClient(ctx)
	if err != nil {
		return nil, err
	}
	switch scope.Level {
	case driver.ScopeCluster:
		var list rbacv1.ClusterRoleBindingList
		if err := cl.List(ctx, &list); err != nil {
			return nil, MapError(err)
		}
		out := make([]spec.RoleBinding, 0)
		for i := range list.Items {
			crb := &list.Items[i]
			if !isMoonrakeClusterRoleRef(crb.RoleRef) {
				continue
			}
			out = append(out, spec.RoleBinding{
				Name:       crb.Name,
				Scope:      string(driver.ScopeCluster),
				RoleKind:   "ClusterRole",
				RoleName:   crb.RoleRef.Name,
				Subjects:   toSpecSubjects(crb.Subjects),
				Propagated: false,
			})
		}
		sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
		return out, nil

	case driver.ScopeProject:
		if scope.Project == "" {
			return nil, fmt.Errorf("%w: project is required for project scope", driver.ErrInvalid)
		}
		return listNamespaceBindings(ctx, cl, scope.Project, scope)

	case driver.ScopeEnvironment:
		if scope.Project == "" || scope.Environment == "" {
			return nil, fmt.Errorf("%w: project and environment are required for environment scope", driver.ErrInvalid)
		}
		ns := v1alpha1.EnvironmentNamespace(scope.Project, scope.Environment)
		return listNamespaceBindings(ctx, cl, ns, scope)

	default:
		return nil, fmt.Errorf("%w: unsupported scope level %q", driver.ErrInvalid, scope.Level)
	}
}

// CreateBinding creates a Moonrake ClusterRoleBinding (cluster scope) or
// RoleBinding (project/environment scope, including optional single-action Role).
func (a *Authorizer) CreateBinding(ctx context.Context, scope driver.Scope, b spec.RoleBinding) (spec.RoleBinding, error) {
	cl, err := a.bindingClient(ctx)
	if err != nil {
		return spec.RoleBinding{}, err
	}
	k8sSubjects, outSubjects, err := validateSubjects(b.Subjects)
	if err != nil {
		return spec.RoleBinding{}, err
	}

	switch scope.Level {
	case driver.ScopeCluster:
		if b.Action != nil {
			return spec.RoleBinding{}, fmt.Errorf("%w: action grants are not supported at cluster scope", driver.ErrInvalid)
		}
		roleName, ok := normalizeBuiltInRole(b.RoleName)
		if !ok {
			return spec.RoleBinding{}, fmt.Errorf("%w: roleName must be one of %s", driver.ErrInvalid, strings.Join(v1alpha1.AccessRoles, ", "))
		}
		name, err := resolveBindingName(b.Name, generateRoleBindingName(roleName))
		if err != nil {
			return spec.RoleBinding{}, err
		}
		crb := &rbacv1.ClusterRoleBinding{
			ObjectMeta: metav1.ObjectMeta{Name: name},
			RoleRef: rbacv1.RoleRef{
				APIGroup: rbacv1.GroupName,
				Kind:     "ClusterRole",
				Name:     roleName,
			},
			Subjects: k8sSubjects,
		}
		if err := cl.Create(ctx, crb); err != nil {
			return spec.RoleBinding{}, MapError(err)
		}
		return spec.RoleBinding{
			Name:       crb.Name,
			Scope:      string(driver.ScopeCluster),
			RoleKind:   "ClusterRole",
			RoleName:   roleName,
			Subjects:   outSubjects,
			Propagated: false,
		}, nil

	case driver.ScopeProject, driver.ScopeEnvironment:
		ns := a.scopeNamespace(scope)
		if ns == "" {
			return spec.RoleBinding{}, fmt.Errorf("%w: incomplete scope", driver.ErrInvalid)
		}
		return createNamespacedBinding(ctx, cl, ns, scope, b, k8sSubjects, outSubjects)

	default:
		return spec.RoleBinding{}, fmt.Errorf("%w: unsupported scope level %q", driver.ErrInvalid, scope.Level)
	}
}

// DeleteBinding removes a Moonrake binding at scope, rejecting non-Moonrake or
// operator-propagated bindings and cleaning up any backing action-grant Role.
func (a *Authorizer) DeleteBinding(ctx context.Context, scope driver.Scope, name string) error {
	cl, err := a.bindingClient(ctx)
	if err != nil {
		return err
	}
	switch scope.Level {
	case driver.ScopeCluster:
		var crb rbacv1.ClusterRoleBinding
		if err := cl.Get(ctx, client.ObjectKey{Name: name}, &crb); err != nil {
			return MapError(err)
		}
		if !isMoonrakeClusterRoleRef(crb.RoleRef) {
			return fmt.Errorf("%w: cluster role binding does not reference a Moonrake role", driver.ErrInvalid)
		}
		return MapError(cl.Delete(ctx, &crb))

	case driver.ScopeProject, driver.ScopeEnvironment:
		ns := a.scopeNamespace(scope)
		if ns == "" {
			return fmt.Errorf("%w: incomplete scope", driver.ErrInvalid)
		}
		return deleteNamespacedBinding(ctx, cl, ns, name)

	default:
		return fmt.Errorf("%w: unsupported scope level %q", driver.ErrInvalid, scope.Level)
	}
}

func createNamespacedBinding(
	ctx context.Context,
	cl client.Client,
	ns string,
	scope driver.Scope,
	b spec.RoleBinding,
	k8sSubjects []rbacv1.Subject,
	outSubjects []spec.Subject,
) (spec.RoleBinding, error) {
	rawRole := strings.TrimSpace(b.RoleName)
	hasRole := rawRole != ""
	hasAction := b.Action != nil
	if hasRole == hasAction {
		return spec.RoleBinding{}, fmt.Errorf("%w: exactly one of roleName or action must be specified", driver.ErrInvalid)
	}

	if hasRole {
		roleName, ok := normalizeBuiltInRole(rawRole)
		if !ok {
			return spec.RoleBinding{}, fmt.Errorf("%w: roleName must be one of %s", driver.ErrInvalid, strings.Join(v1alpha1.AccessRoles, ", "))
		}
		name, err := resolveBindingName(b.Name, generateRoleBindingName(roleName))
		if err != nil {
			return spec.RoleBinding{}, err
		}
		rb := &rbacv1.RoleBinding{
			ObjectMeta: metav1.ObjectMeta{
				Name:      name,
				Namespace: ns,
			},
			RoleRef: rbacv1.RoleRef{
				APIGroup: rbacv1.GroupName,
				Kind:     "ClusterRole",
				Name:     roleName,
			},
			Subjects: k8sSubjects,
		}
		if err := cl.Create(ctx, rb); err != nil {
			return spec.RoleBinding{}, MapError(err)
		}
		return spec.RoleBinding{
			Name:        rb.Name,
			Scope:       string(scope.Level),
			Project:     scope.Project,
			Environment: scope.Environment,
			RoleKind:    "ClusterRole",
			RoleName:    roleName,
			Subjects:    outSubjects,
			Propagated:  false,
		}, nil
	}

	plugin := strings.TrimSpace(b.Action.Plugin)
	action := strings.TrimSpace(b.Action.Action)
	if errs := validation.IsDNS1035Label(plugin); len(errs) > 0 {
		return spec.RoleBinding{}, fmt.Errorf("%w: invalid action plugin name: %s", driver.ErrInvalid, strings.Join(errs, "; "))
	}
	if errs := validation.IsDNS1035Label(action); len(errs) > 0 {
		return spec.RoleBinding{}, fmt.Errorf("%w: invalid action name: %s", driver.ErrInvalid, strings.Join(errs, "; "))
	}
	name, err := resolveBindingName(b.Name, generateActionGrantName(plugin, action))
	if err != nil {
		return spec.RoleBinding{}, err
	}

	role := &rbacv1.Role{
		ObjectMeta: metav1.ObjectMeta{
			Name:      name,
			Namespace: ns,
			Labels: map[string]string{
				v1alpha1.LabelActionGrant: "true",
			},
		},
		Rules: []rbacv1.PolicyRule{
			{
				APIGroups: []string{v1alpha1.GroupVersion.Group},
				Resources: []string{fmt.Sprintf("%s%s.%s", actionGrantResourcePrefix, plugin, action)},
				Verbs:     []string{"execute"},
			},
		},
	}
	if err := cl.Create(ctx, role); err != nil {
		return spec.RoleBinding{}, MapError(err)
	}

	rb := &rbacv1.RoleBinding{
		ObjectMeta: metav1.ObjectMeta{
			Name:      name,
			Namespace: ns,
			Labels: map[string]string{
				v1alpha1.LabelActionGrant: "true",
			},
		},
		RoleRef: rbacv1.RoleRef{
			APIGroup: rbacv1.GroupName,
			Kind:     "Role",
			Name:     role.Name,
		},
		Subjects: k8sSubjects,
	}
	if err := cl.Create(ctx, rb); err != nil {
		_ = cl.Delete(ctx, role)
		return spec.RoleBinding{}, MapError(err)
	}

	return spec.RoleBinding{
		Name:        rb.Name,
		Scope:       string(scope.Level),
		Project:     scope.Project,
		Environment: scope.Environment,
		RoleKind:    "Role",
		RoleName:    role.Name,
		Action:      &spec.ActionGrant{Plugin: plugin, Action: action},
		Subjects:    outSubjects,
		Propagated:  false,
	}, nil
}

func deleteNamespacedBinding(ctx context.Context, cl client.Client, ns, name string) error {
	var rb rbacv1.RoleBinding
	if err := cl.Get(ctx, client.ObjectKey{Namespace: ns, Name: name}, &rb); err != nil {
		return MapError(err)
	}
	if rb.Labels[v1alpha1.LabelPropagated] == "true" {
		return fmt.Errorf("%w: Inherited bindings must be removed from the project", driver.ErrInvalid)
	}

	isClusterRole := isMoonrakeClusterRoleRef(rb.RoleRef)
	isRoleRef := isRBACRoleRef(rb.RoleRef)
	isActionGrant := isRoleRef && rb.Labels[v1alpha1.LabelActionGrant] == "true"

	var backingRole *rbacv1.Role
	if isRoleRef {
		var role rbacv1.Role
		err := cl.Get(ctx, client.ObjectKey{Namespace: ns, Name: rb.RoleRef.Name}, &role)
		if err == nil {
			if role.Labels[v1alpha1.LabelActionGrant] == "true" {
				isActionGrant = true
				backingRole = &role
			}
		} else if !k8serrors.IsNotFound(err) {
			return MapError(err)
		}
	}

	if !isClusterRole && !isActionGrant {
		return fmt.Errorf("%w: role binding does not reference a Moonrake role or action grant", driver.ErrInvalid)
	}

	if err := cl.Delete(ctx, &rb); err != nil {
		return MapError(err)
	}

	if rb.Labels[v1alpha1.LabelActionGrant] == "true" && backingRole != nil &&
		backingRole.Labels[v1alpha1.LabelActionGrant] == "true" &&
		backingRole.Labels[v1alpha1.LabelPropagated] != "true" {
		if err := cl.Delete(ctx, backingRole); err != nil && !k8serrors.IsNotFound(err) {
			return MapError(err)
		}
	}
	return nil
}

func listNamespaceBindings(ctx context.Context, cl client.Reader, ns string, scope driver.Scope) ([]spec.RoleBinding, error) {
	var rbList rbacv1.RoleBindingList
	if err := cl.List(ctx, &rbList, client.InNamespace(ns)); err != nil {
		return nil, MapError(err)
	}

	needsRoles := false
	for i := range rbList.Items {
		if isRBACRoleRef(rbList.Items[i].RoleRef) {
			needsRoles = true
			break
		}
	}

	actionRoles := make(map[string]*rbacv1.Role)
	if needsRoles {
		var roleList rbacv1.RoleList
		err := cl.List(ctx, &roleList, client.InNamespace(ns), client.MatchingLabels{
			v1alpha1.LabelActionGrant: "true",
		})
		if err != nil {
			if !k8serrors.IsForbidden(err) {
				return nil, MapError(err)
			}
		} else {
			for i := range roleList.Items {
				role := &roleList.Items[i]
				actionRoles[role.Name] = role
			}
		}
	}

	out := make([]spec.RoleBinding, 0)
	for i := range rbList.Items {
		rb := &rbList.Items[i]
		propagated := rb.Labels[v1alpha1.LabelPropagated] == "true"
		propagatedFrom := rb.Annotations[v1alpha1.AnnotationPropagatedFrom]

		if isMoonrakeClusterRoleRef(rb.RoleRef) {
			out = append(out, spec.RoleBinding{
				Name:           rb.Name,
				Scope:          string(scope.Level),
				Project:        scope.Project,
				Environment:    scope.Environment,
				RoleKind:       "ClusterRole",
				RoleName:       rb.RoleRef.Name,
				Subjects:       toSpecSubjects(rb.Subjects),
				Propagated:     propagated,
				PropagatedFrom: propagatedFrom,
			})
			continue
		}

		if isRBACRoleRef(rb.RoleRef) {
			role, ok := actionRoles[rb.RoleRef.Name]
			if !ok {
				continue
			}
			out = append(out, spec.RoleBinding{
				Name:           rb.Name,
				Scope:          string(scope.Level),
				Project:        scope.Project,
				Environment:    scope.Environment,
				RoleKind:       "Role",
				RoleName:       rb.RoleRef.Name,
				Action:         parseActionGrantFromRole(role),
				Subjects:       toSpecSubjects(rb.Subjects),
				Propagated:     propagated,
				PropagatedFrom: propagatedFrom,
			})
		}
	}

	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, nil
}

func normalizeBuiltInRole(raw string) (string, bool) {
	name := strings.TrimSpace(strings.ToLower(raw))
	if slices.Contains(v1alpha1.AccessRoles, name) {
		return name, true
	}
	if r, ok := rbac.ParseRole(name); ok {
		return "moonrake-" + string(r), true
	}
	return "", false
}

func isMoonrakeClusterRoleRef(ref rbacv1.RoleRef) bool {
	return ref.Kind == "ClusterRole" &&
		(ref.APIGroup == rbacv1.GroupName || ref.APIGroup == "") &&
		slices.Contains(v1alpha1.AccessRoles, ref.Name)
}

func isRBACRoleRef(ref rbacv1.RoleRef) bool {
	return ref.Kind == "Role" && (ref.APIGroup == rbacv1.GroupName || ref.APIGroup == "")
}

func parseActionGrantFromRole(role *rbacv1.Role) *spec.ActionGrant {
	if role == nil {
		return nil
	}
	for _, rl := range role.Rules {
		if len(rl.NonResourceURLs) > 0 ||
			len(rl.APIGroups) != 1 || rl.APIGroups[0] != v1alpha1.GroupVersion.Group ||
			len(rl.Verbs) != 1 || rl.Verbs[0] != "execute" {
			continue
		}
		for _, res := range rl.Resources {
			suffix, ok := strings.CutPrefix(res, actionGrantResourcePrefix)
			if !ok || suffix == "" || strings.Contains(suffix, "*") {
				continue
			}
			plugin, action, found := strings.Cut(suffix, ".")
			if found && plugin != "" && action != "" && !strings.Contains(action, ".") {
				return &spec.ActionGrant{Plugin: plugin, Action: action}
			}
		}
	}
	return nil
}

func validateSubjects(subjects []spec.Subject) ([]rbacv1.Subject, []spec.Subject, error) {
	if len(subjects) == 0 {
		return nil, nil, fmt.Errorf("%w: subjects must contain at least one entry", driver.ErrInvalid)
	}
	k8sSubjects := make([]rbacv1.Subject, 0, len(subjects))
	outSubjects := make([]spec.Subject, 0, len(subjects))
	for _, s := range subjects {
		if s.Kind != "User" && s.Kind != "Group" {
			return nil, nil, fmt.Errorf("%w: subject kind must be \"User\" or \"Group\", got %q", driver.ErrInvalid, s.Kind)
		}
		name := strings.TrimSpace(s.Name)
		if name == "" {
			return nil, nil, fmt.Errorf("%w: subject name must not be empty", driver.ErrInvalid)
		}
		if hasSystemPrefix(name) {
			return nil, nil, fmt.Errorf("%w: subject name %q cannot use reserved system: prefix", driver.ErrInvalid, name)
		}
		k8sSubjects = append(k8sSubjects, rbacv1.Subject{
			Kind:     s.Kind,
			Name:     name,
			APIGroup: rbacv1.GroupName,
		})
		outSubjects = append(outSubjects, spec.Subject{
			Kind: s.Kind,
			Name: name,
		})
	}
	return k8sSubjects, outSubjects, nil
}

func toSpecSubjects(subjects []rbacv1.Subject) []spec.Subject {
	out := make([]spec.Subject, 0, len(subjects))
	for _, s := range subjects {
		out = append(out, spec.Subject{Kind: s.Kind, Name: s.Name})
	}
	return out
}

func resolveBindingName(requested, fallback string) (string, error) {
	name := strings.TrimSpace(requested)
	if name == "" {
		return fallback, nil
	}
	if errs := validation.IsDNS1123Subdomain(name); len(errs) > 0 {
		return "", fmt.Errorf("%w: invalid binding name: %s", driver.ErrInvalid, strings.Join(errs, "; "))
	}
	return name, nil
}

func generateRoleBindingName(roleName string) string {
	short := strings.TrimPrefix(roleName, "moonrake-")
	return fmt.Sprintf("moonrake-%s-%s", short, uuid.NewString()[:8])
}

func generateActionGrantName(plugin, action string) string {
	return fmt.Sprintf("moonrake-action-%s-%s-%s", plugin, action, uuid.NewString()[:8])
}
