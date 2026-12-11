// Package authz decides what an identity may do by asking Kubernetes RBAC
// with SubjectAccessReviews. Moonrake has no permission model of its own: access
// is granted with ordinary RoleBindings and ClusterRoleBindings.
package authz

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"slices"
	"strings"
	"time"

	authorizationv1 "k8s.io/api/authorization/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/util/cache"
	"k8s.io/client-go/kubernetes"
)

// Groups every Moonrake identity can be bound with.
const (
	// GroupAuthenticated is added to every logged-in identity.
	GroupAuthenticated = "moonrake:authenticated"
	// GroupAdmins is the group of the built-in admin. The chart binds it to
	// the moonrake-admin ClusterRole.
	GroupAdmins = "moonrake:admins"
	// AdminUser is the username of the built-in admin.
	AdminUser = "moonrake:admin"
)

// Identity is who a request acts for.
type Identity struct {
	User   string
	Groups []string
	Name   string
	Email  string
	// Method is how the identity logged in: "admin" or "oidc".
	Method string
}

type identityKey struct{}
type bearerTokenKey struct{}

// WithIdentity returns ctx carrying id.
func WithIdentity(ctx context.Context, id Identity) context.Context {
	return context.WithValue(ctx, identityKey{}, id)
}

// FromContext returns the identity of the request, if any.
func FromContext(ctx context.Context) (Identity, bool) {
	id, ok := ctx.Value(identityKey{}).(Identity)
	return id, ok
}

// WithBearerToken returns ctx carrying a raw OIDC ID token for Kubernetes
// token forwarding. Tokens are kept off Identity so Identity remains safe to
// log and hash in authorization caches.
func WithBearerToken(ctx context.Context, token string) context.Context {
	return context.WithValue(ctx, bearerTokenKey{}, token)
}

// BearerTokenFromContext returns the request's raw OIDC bearer token, if any.
func BearerTokenFromContext(ctx context.Context) (string, bool) {
	tok, ok := ctx.Value(bearerTokenKey{}).(string)
	if !ok || tok == "" {
		return "", false
	}
	return tok, true
}

// Check is one Kubernetes RBAC question: may the identity do Verb on
// Group/Resource[/Subresource] named Name in Namespace? An empty Namespace
// asks about the cluster scope.
type Check struct {
	Verb        string
	Group       string
	Resource    string
	Subresource string
	Namespace   string
	Name        string
}

func (c Check) String() string {
	res := c.Resource
	if c.Subresource != "" {
		res += "/" + c.Subresource
	}
	if c.Group != "" {
		res += "." + c.Group
	}
	where := "cluster-wide"
	if c.Namespace != "" {
		where = "in namespace " + c.Namespace
	}
	return fmt.Sprintf("%s %s %s", c.Verb, res, where)
}

// Authorizer answers Checks for an identity.
type Authorizer interface {
	Allowed(ctx context.Context, id Identity, c Check) (bool, error)
}

// SAR is an Authorizer backed by SubjectAccessReviews. Answers are cached for
// ttl, so access changes take up to ttl to apply.
type SAR struct {
	cs    kubernetes.Interface
	cache *cache.LRUExpireCache
	ttl   time.Duration
}

// NewSAR returns an Authorizer that asks the API server through cs.
func NewSAR(cs kubernetes.Interface, ttl time.Duration) *SAR {
	return &SAR{cs: cs, cache: cache.NewLRUExpireCache(4096), ttl: ttl}
}

// Allowed reports whether id may perform c. An error means the question could
// not be answered and must be treated as a denial.
func (a *SAR) Allowed(ctx context.Context, id Identity, c Check) (bool, error) {
	key := cacheKey(id, c)
	if v, ok := a.cache.Get(key); ok {
		allowed, _ := v.(bool)
		return allowed, nil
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
		return false, fmt.Errorf("subject access review for %s: %w", c, err)
	}
	if a.ttl > 0 {
		a.cache.Add(key, res.Status.Allowed, a.ttl)
	}
	return res.Status.Allowed, nil
}

func cacheKey(id Identity, c Check) string {
	groups := slices.Clone(id.Groups)
	slices.Sort(groups)
	h := sha256.New()
	for _, part := range []string{id.User, strings.Join(groups, "\x00"), c.Verb, c.Group, c.Resource, c.Subresource, c.Namespace, c.Name} {
		h.Write([]byte(part))
		h.Write([]byte{0})
	}
	return hex.EncodeToString(h.Sum(nil))
}
