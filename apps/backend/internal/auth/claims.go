package auth

import (
	"errors"
	"fmt"
	"regexp"
	"strings"

	"github.com/moonrakeproject/moonrake/apps/backend/internal/authz"
)

// ClaimMapping turns ID token claims into an identity.
type ClaimMapping struct {
	// UsernameClaim names the claim used as the username, e.g. email or sub.
	UsernameClaim string
	// GroupsClaim names the claim holding groups; dots walk nested objects,
	// e.g. realm_access.roles. Empty means no groups.
	GroupsClaim string
	// GroupsFilter, if set, keeps only matching groups.
	GroupsFilter *regexp.Regexp
	// UsernamePrefix and GroupsPrefix are prepended so SSO identities can
	// never collide with Kubernetes identities such as system:masters.
	UsernamePrefix string
	GroupsPrefix   string
}

// Validate rejects prefixes that would let SSO identities match built-in
// Kubernetes users or groups.
func (m ClaimMapping) Validate() error {
	for _, p := range []string{m.UsernamePrefix, m.GroupsPrefix} {
		if p == "" {
			return errors.New("auth: OIDC username and groups prefixes must not be empty")
		}
		if strings.HasPrefix(p, "system:") {
			return fmt.Errorf("auth: OIDC prefix %q must not start with system:", p)
		}
	}
	if m.UsernameClaim == "" {
		return errors.New("auth: OIDC username claim must not be empty")
	}
	return nil
}

// Identity maps claims to an identity.
func (m ClaimMapping) Identity(claims map[string]any) (authz.Identity, error) {
	username, _ := claims[m.UsernameClaim].(string)
	if username == "" {
		return authz.Identity{}, fmt.Errorf("auth: id token has no %q claim", m.UsernameClaim)
	}
	if m.UsernameClaim == "email" {
		if verified, ok := claims["email_verified"].(bool); ok && !verified {
			return authz.Identity{}, errors.New("auth: email is not verified")
		}
	}

	var groups []string
	if m.GroupsClaim != "" {
		for _, g := range stringsAt(claims, m.GroupsClaim) {
			if m.GroupsFilter != nil && !m.GroupsFilter.MatchString(g) {
				continue
			}
			groups = append(groups, m.GroupsPrefix+g)
		}
	}
	groups = append(groups, authz.GroupAuthenticated)

	name, _ := claims["name"].(string)
	email, _ := claims["email"].(string)
	return authz.Identity{
		User:   m.UsernamePrefix + username,
		Groups: groups,
		Name:   name,
		Email:  email,
		Method: "oidc",
	}, nil
}

// stringsAt reads a string or list of strings at a dotted path.
func stringsAt(claims map[string]any, path string) []string {
	var v any = claims
	for part := range strings.SplitSeq(path, ".") {
		m, ok := v.(map[string]any)
		if !ok {
			return nil
		}
		v = m[part]
	}
	switch v := v.(type) {
	case string:
		return []string{v}
	case []any:
		out := make([]string, 0, len(v))
		for _, item := range v {
			if s, ok := item.(string); ok {
				out = append(out, s)
			}
		}
		return out
	}
	return nil
}
