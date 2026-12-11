package api

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strings"

	authenticationv1 "k8s.io/api/authentication/v1"
	authorizationv1 "k8s.io/api/authorization/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"

	"github.com/moonrakeproject/moonrake/apps/backend/internal/authz"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/kube"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/platform/apierr"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/platform/httpx"
)

// AdminSettingsConfig holds dependencies for the /api/admin/settings endpoints.
type AdminSettingsConfig struct {
	Settings    *kube.SettingsStore
	SAClientset kubernetes.Interface
	// BearerClientset builds a Kubernetes clientset authenticated solely with a
	// raw OIDC Bearer token (no ServiceAccount token and no impersonation). If
	// nil, Handler falls back to kube.BearerClients implemented by users.
	BearerClientset    func(token string) (kubernetes.Interface, error)
	OIDCConfigured     bool
	OIDCUsernamePrefix string
	OIDCGroupsPrefix   string
}

// AdminSettingsResponse is returned by GET /api/admin/settings and PUT
// /api/admin/settings/kube-auth.
type AdminSettingsResponse struct {
	KubeAuthMode           kube.AuthMode `json:"kubeAuthMode"`
	OIDCConfigured         bool          `json:"oidcConfigured"`
	OIDCUsernamePrefix     string        `json:"oidcUsernamePrefix"`
	OIDCGroupsPrefix       string        `json:"oidcGroupsPrefix"`
	ImpersonationAvailable bool          `json:"impersonationAvailable"`
}

// KubeAuthTestResponse is returned by POST /api/admin/settings/kube-auth/test
// and embedded in 400 Bad Request details when a switch to tokenForwarding fails
// pre-switch verification.
type KubeAuthTestResponse struct {
	OK              bool     `json:"ok"`
	ClusterUsername string   `json:"clusterUsername,omitempty"`
	ClusterGroups   []string `json:"clusterGroups,omitempty"`
	PrefixMatch     bool     `json:"prefixMatch"`
	IsAdmin         bool     `json:"isAdmin"`
	Error           string   `json:"error,omitempty"`
}

type updateKubeAuthRequest struct {
	Mode kube.AuthMode `json:"mode"`
}

func (h *Handler) getAdminSettings(w http.ResponseWriter, r *http.Request) error {
	mode := kube.AuthModeImpersonation
	if h.adminSettings.Settings != nil {
		var err error
		mode, err = h.adminSettings.Settings.GetAuthMode(r.Context())
		if err != nil {
			return apierr.FromKube(err)
		}
	}
	httpx.WriteJSON(w, http.StatusOK, h.buildAdminSettingsResponse(r.Context(), mode))
	return nil
}

func (h *Handler) testKubeAuth(w http.ResponseWriter, r *http.Request) error {
	res := h.verifyTokenForwarding(r.Context())
	httpx.WriteJSON(w, http.StatusOK, res)
	return nil
}

func (h *Handler) updateKubeAuth(w http.ResponseWriter, r *http.Request) error {
	var req updateKubeAuthRequest
	if err := httpx.DecodeJSON(r, &req); err != nil {
		return err
	}
	if !req.Mode.Valid() {
		return apierr.BadRequest("mode must be \"impersonation\" or \"tokenForwarding\"")
	}
	if h.adminSettings.Settings == nil {
		return apierr.Internal(errors.New("admin settings store is not configured"))
	}

	if req.Mode == kube.AuthModeTokenForwarding {
		res := h.verifyTokenForwarding(r.Context())
		if !(res.OK && res.PrefixMatch && res.IsAdmin) {
			msg := res.Error
			if msg == "" {
				msg = "pre-switch token forwarding verification failed"
			}
			return apierr.BadRequestWithDetails(msg, res)
		}
	}

	uc, err := h.userClient(r)
	if err != nil {
		return err
	}
	if err := h.adminSettings.Settings.SetAuthMode(r.Context(), uc.Clientset, req.Mode); err != nil {
		return apierr.FromUserKube(err)
	}
	httpx.WriteJSON(w, http.StatusOK, h.buildAdminSettingsResponse(r.Context(), req.Mode))
	return nil
}

func (h *Handler) buildAdminSettingsResponse(ctx context.Context, mode kube.AuthMode) AdminSettingsResponse {
	return AdminSettingsResponse{
		KubeAuthMode:           mode,
		OIDCConfigured:         h.adminSettings.OIDCConfigured,
		OIDCUsernamePrefix:     h.adminSettings.OIDCUsernamePrefix,
		OIDCGroupsPrefix:       h.adminSettings.OIDCGroupsPrefix,
		ImpersonationAvailable: h.checkImpersonationAvailable(ctx),
	}
}

func (h *Handler) checkImpersonationAvailable(ctx context.Context) bool {
	if h.adminSettings.SAClientset == nil {
		return false
	}
	res, err := h.adminSettings.SAClientset.AuthorizationV1().SelfSubjectAccessReviews().Create(ctx, &authorizationv1.SelfSubjectAccessReview{
		Spec: authorizationv1.SelfSubjectAccessReviewSpec{
			ResourceAttributes: &authorizationv1.ResourceAttributes{
				Verb:     "impersonate",
				Group:    "",
				Resource: "users",
			},
		},
	}, metav1.CreateOptions{})
	if err != nil {
		slog.WarnContext(ctx, "check impersonation availability", "error", err)
		return false
	}
	return res.Status.Allowed
}

func (h *Handler) bearerClientset(token string) (kubernetes.Interface, error) {
	if h.adminSettings.BearerClientset != nil {
		return h.adminSettings.BearerClientset(token)
	}
	if bc, ok := h.users.(kube.BearerClients); ok {
		uc, err := bc.ForBearerToken(token)
		if err != nil {
			return nil, err
		}
		return uc.Clientset, nil
	}
	return nil, errors.New("token forwarding client factory is not configured")
}

// verifyTokenForwarding runs the pre-switch verification checklist using a raw
// BearerToken Kubernetes client (no SA token, no impersonation).
func (h *Handler) verifyTokenForwarding(ctx context.Context) KubeAuthTestResponse {
	id := identity(ctx)
	rawToken, hasToken := authz.BearerTokenFromContext(ctx)
	if id.Method != "oidc" || !hasToken || rawToken == "" {
		return KubeAuthTestResponse{
			OK:    false,
			Error: "Sign in with SSO before testing token forwarding.",
		}
	}

	bearerCS, err := h.bearerClientset(rawToken)
	if err != nil {
		return KubeAuthTestResponse{
			OK:    false,
			Error: fmt.Sprintf("Failed to create token-authenticated Kubernetes client: %v", err),
		}
	}

	// Step 3: SelfSubjectReview confirms the API server accepts the OIDC token
	// and returns the username and groups Kubernetes derives from it.
	ssr, err := bearerCS.AuthenticationV1().SelfSubjectReviews().Create(ctx, &authenticationv1.SelfSubjectReview{}, metav1.CreateOptions{})
	if err != nil {
		msg := fmt.Sprintf("Cluster API server rejected the OIDC token: %v", err)
		if apierrors.IsUnauthorized(err) {
			msg = "Cluster API server rejected the OIDC token (Unauthorized). Verify the cluster OIDC/AuthenticationConfiguration settings."
		}
		return KubeAuthTestResponse{OK: false, Error: msg}
	}

	clusterUser := ssr.Status.UserInfo.Username
	clusterGroups := ssr.Status.UserInfo.Groups
	if clusterUser == "" {
		return KubeAuthTestResponse{
			OK:            false,
			ClusterGroups: clusterGroups,
			Error:         "Cluster API server returned an empty username for the OIDC token.",
		}
	}

	// Step 4: Confirm cluster username and groups match Moonrake's configured
	// OIDC prefixes and identity mapping.
	prefixMatch, prefixErr := checkOIDCPrefixMatch(id, clusterUser, clusterGroups, h.adminSettings.OIDCUsernamePrefix, h.adminSettings.OIDCGroupsPrefix)

	// Step 5: SelfSubjectAccessReview confirms the forwarded OIDC identity can
	// still update ConfigMap/moonrake-settings in operatorNS (no admin lockout).
	ssar, err := bearerCS.AuthorizationV1().SelfSubjectAccessReviews().Create(ctx, &authorizationv1.SelfSubjectAccessReview{
		Spec: authorizationv1.SelfSubjectAccessReviewSpec{
			ResourceAttributes: &authorizationv1.ResourceAttributes{
				Verb:      "update",
				Group:     "",
				Resource:  "configmaps",
				Name:      kube.SettingsConfigMapName,
				Namespace: h.operatorNS,
			},
		},
	}, metav1.CreateOptions{})
	if err != nil {
		return KubeAuthTestResponse{
			OK:              false,
			ClusterUsername: clusterUser,
			ClusterGroups:   clusterGroups,
			PrefixMatch:     prefixMatch,
			IsAdmin:         false,
			Error:           fmt.Sprintf("Failed to verify admin permissions via SelfSubjectAccessReview: %v", err),
		}
	}

	isAdmin := ssar.Status.Allowed
	ok := prefixMatch && isAdmin

	var errMsg string
	switch {
	case !prefixMatch:
		errMsg = prefixErr
	case !isAdmin:
		errMsg = fmt.Sprintf("Cluster identity %q does not have permission to update configmaps/%s in namespace %s; switching would lock you out.",
			clusterUser, kube.SettingsConfigMapName, h.operatorNS)
	}

	return KubeAuthTestResponse{
		OK:              ok,
		ClusterUsername: clusterUser,
		ClusterGroups:   clusterGroups,
		PrefixMatch:     prefixMatch,
		IsAdmin:         isAdmin,
		Error:           errMsg,
	}
}

func checkOIDCPrefixMatch(id authz.Identity, clusterUser string, clusterGroups []string, usernamePrefix, groupsPrefix string) (bool, string) {
	if usernamePrefix != "" && !strings.HasPrefix(clusterUser, usernamePrefix) {
		return false, fmt.Sprintf("Cluster username %q does not start with configured OIDC_USERNAME_PREFIX %q.", clusterUser, usernamePrefix)
	}
	if clusterUser != id.User {
		return false, fmt.Sprintf("Cluster username %q does not match Moonrake identity %q.", clusterUser, id.User)
	}
	clusterGroupSet := make(map[string]struct{}, len(clusterGroups))
	for _, g := range clusterGroups {
		clusterGroupSet[g] = struct{}{}
		if strings.HasPrefix(g, "system:") {
			continue
		}
		if groupsPrefix != "" && !strings.HasPrefix(g, groupsPrefix) {
			return false, fmt.Sprintf("Cluster group %q does not start with configured OIDC_GROUPS_PREFIX %q.", g, groupsPrefix)
		}
	}
	for _, g := range id.Groups {
		if g == authz.GroupAuthenticated {
			continue
		}
		if _, ok := clusterGroupSet[g]; !ok {
			return false, fmt.Sprintf("Moonrake group %q was not returned by the cluster API server; check cluster OIDC groups claim and prefix configuration.", g)
		}
	}
	return true, ""
}
