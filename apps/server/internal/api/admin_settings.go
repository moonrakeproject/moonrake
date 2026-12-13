package api

import (
	"net/http"

	"github.com/moonrakeproject/moonrake/apps/server/internal/platform/apierr"
	"github.com/moonrakeproject/moonrake/apps/server/internal/platform/httpx"
	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
)

const (
	authModeImpersonation   = "impersonation"
	authModeTokenForwarding = "tokenForwarding"
)

// AdminSettingsConfig holds runtime-agnostic metadata for the /api/admin/settings endpoints.
type AdminSettingsConfig struct {
	OIDCConfigured     bool
	OIDCUsernamePrefix string
	OIDCGroupsPrefix   string
}

// AdminSettingsResponse is returned by GET /api/admin/settings and PUT
// /api/admin/settings/kube-auth.
type AdminSettingsResponse struct {
	KubeAuthMode           string `json:"kubeAuthMode"`
	OIDCConfigured         bool   `json:"oidcConfigured"`
	OIDCUsernamePrefix     string `json:"oidcUsernamePrefix"`
	OIDCGroupsPrefix       string `json:"oidcGroupsPrefix"`
	ImpersonationAvailable bool   `json:"impersonationAvailable"`
}

// KubeAuthTestResponse is returned by POST /api/admin/settings/kube-auth/test
// and embedded in 400 Bad Request details when a switch to tokenForwarding fails
// pre-switch verification.
type KubeAuthTestResponse = spec.RuntimeAuthTestResult

type updateKubeAuthRequest struct {
	Mode string `json:"mode"`
}

func (h *Handler) requireRuntimeSettings() (driver.RuntimeSettings, error) {
	if h.runtimeSettings == nil {
		return nil, apierr.FromDriver(driver.ErrUnsupported)
	}
	return h.runtimeSettings, nil
}

func (h *Handler) getAdminSettings(w http.ResponseWriter, r *http.Request) error {
	rs, err := h.requireRuntimeSettings()
	if err != nil {
		return err
	}
	settings, err := rs.GetAuthSettings(r.Context())
	if err != nil {
		return apierr.FromDriver(err)
	}
	httpx.WriteJSON(w, http.StatusOK, h.buildAdminSettingsResponse(settings))
	return nil
}

func (h *Handler) testKubeAuth(w http.ResponseWriter, r *http.Request) error {
	rs, err := h.requireRuntimeSettings()
	if err != nil {
		return err
	}
	res, err := rs.TestAuthSettings(r.Context(), spec.RuntimeAuthTestOptions{
		OIDCUsernamePrefix: h.adminSettings.OIDCUsernamePrefix,
		OIDCGroupsPrefix:   h.adminSettings.OIDCGroupsPrefix,
	})
	if err != nil {
		return apierr.FromDriver(err)
	}
	httpx.WriteJSON(w, http.StatusOK, res)
	return nil
}

func (h *Handler) updateKubeAuth(w http.ResponseWriter, r *http.Request) error {
	var req updateKubeAuthRequest
	if err := httpx.DecodeJSON(r, &req); err != nil {
		return err
	}
	if req.Mode != authModeImpersonation && req.Mode != authModeTokenForwarding {
		return apierr.BadRequest("mode must be \"impersonation\" or \"tokenForwarding\"")
	}
	rs, err := h.requireRuntimeSettings()
	if err != nil {
		return err
	}

	if req.Mode == authModeTokenForwarding {
		res, err := rs.TestAuthSettings(r.Context(), spec.RuntimeAuthTestOptions{
			OIDCUsernamePrefix: h.adminSettings.OIDCUsernamePrefix,
			OIDCGroupsPrefix:   h.adminSettings.OIDCGroupsPrefix,
		})
		if err != nil {
			return apierr.FromDriver(err)
		}
		if !(res.OK && res.PrefixMatch && res.IsAdmin) {
			msg := res.Error
			if msg == "" {
				msg = "pre-switch token forwarding verification failed"
			}
			return apierr.BadRequestWithDetails(msg, res)
		}
	}

	if err := rs.UpdateAuthSettings(r.Context(), spec.RuntimeAuthSettings{Mode: req.Mode}); err != nil {
		return apierr.FromDriver(err)
	}
	settings, err := rs.GetAuthSettings(r.Context())
	if err != nil {
		return apierr.FromDriver(err)
	}
	settings.Mode = req.Mode
	httpx.WriteJSON(w, http.StatusOK, h.buildAdminSettingsResponse(settings))
	return nil
}

func (h *Handler) buildAdminSettingsResponse(settings spec.RuntimeAuthSettings) AdminSettingsResponse {
	mode := settings.Mode
	if mode == "" {
		mode = authModeImpersonation
	}
	return AdminSettingsResponse{
		KubeAuthMode:           mode,
		OIDCConfigured:         h.adminSettings.OIDCConfigured || settings.OIDCEnabled,
		OIDCUsernamePrefix:     h.adminSettings.OIDCUsernamePrefix,
		OIDCGroupsPrefix:       h.adminSettings.OIDCGroupsPrefix,
		ImpersonationAvailable: settings.ImpersonationAvailable,
	}
}
