package api

import (
	"context"
	"errors"
	"net/http"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/moonrakeproject/moonrake/apps/server/internal/platform/apierr"
	"github.com/moonrakeproject/moonrake/apps/server/internal/platform/httpx"
	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/packages/core/rbac"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
)

var validAPIKeyRe = regexp.MustCompile(`^[A-Za-z0-9_.-]{1,253}$`)

// SecretKeyResponse represents one write-only secret key entry returned by the
// API (never includes values or ciphertexts).
type SecretKeyResponse struct {
	Key              string    `json:"key"`
	Scope            string    `json:"scope"`
	UpdatedAt        time.Time `json:"updatedAt,omitempty"`
	OverridesProject bool      `json:"overridesProject,omitempty"`
}

// SecretPublicKeyResponse is returned by GET /api/secrets/public-key so browser
// and CLI clients can encrypt secret values end-to-end before submitting them.
type SecretPublicKeyResponse struct {
	Supported bool             `json:"supported"`
	Key       *spec.SealingKey `json:"key,omitempty"`
}

// upsertSecretsRequest accepts client-sealed ciphertexts (preferred) and/or
// plaintext values (fallback for CLI/curl or non-HTTPS local dev, sealed
// immediately on ingress before persistence).
type upsertSecretsRequest struct {
	Sealed map[string]string `json:"sealed,omitempty"`
	Data   map[string]string `json:"data,omitempty"`
}

func (h *Handler) getSecretPublicKey(w http.ResponseWriter, r *http.Request) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	sealedStore, ok := st.Secrets().(driver.SealedSecretStore)
	if !ok {
		httpx.WriteJSON(w, http.StatusOK, SecretPublicKeyResponse{Supported: false})
		return nil
	}

	q := r.URL.Query()
	var scope driver.SecretScope
	if storeName := strings.TrimSpace(q.Get("store")); storeName != "" {
		scope = driver.StoreSecretScope(storeName)
	} else if proj := strings.TrimSpace(q.Get("project")); proj != "" {
		if env := strings.TrimSpace(q.Get("env")); env != "" {
			if inst := strings.TrimSpace(q.Get("instance")); inst != "" {
				scope = driver.InstanceSecretScope(proj, env, inst)
			} else {
				scope = driver.EnvSecretScope(proj, env)
			}
		} else {
			scope = driver.ProjectSecretScope(proj)
		}
	}

	key, err := sealedStore.GetPublicKey(r.Context(), scope)
	if err != nil {
		if errors.Is(err, driver.ErrNotFound) {
			httpx.WriteJSON(w, http.StatusOK, SecretPublicKeyResponse{Supported: false})
			return nil
		}
		return apierr.FromDriver(err)
	}
	httpx.WriteJSON(w, http.StatusOK, SecretPublicKeyResponse{
		Supported: true,
		Key:       &key,
	})
	return nil
}

func toSecretKeyResponses(keys []spec.SecretKeyMeta, scope string, projectKeys map[string]struct{}) []SecretKeyResponse {
	out := make([]SecretKeyResponse, 0, len(keys))
	for _, k := range keys {
		_, overrides := projectKeys[k.Key]
		out = append(out, SecretKeyResponse{
			Key:              k.Key,
			Scope:            scope,
			UpdatedAt:        k.UpdatedAt,
			OverridesProject: overrides,
		})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Key < out[j].Key })
	return out
}

func (h *Handler) upsertScopedSecrets(ctx context.Context, st driver.State, scope driver.SecretScope, req upsertSecretsRequest) error {
	if len(req.Sealed) == 0 && len(req.Data) == 0 {
		return apierr.BadRequest("sealed or data must contain at least one key")
	}
	if len(req.Sealed) > 0 && len(req.Data) > 0 {
		return apierr.BadRequest("provide either sealed or data, not both")
	}
	if len(req.Sealed) > 0 {
		sealedStore, ok := st.Secrets().(driver.SealedSecretStore)
		if !ok {
			return apierr.BadRequest("target secret store does not support client-side sealing")
		}
		for k := range req.Sealed {
			if !validAPIKeyRe.MatchString(k) {
				return apierr.BadRequest("invalid secret key: " + k)
			}
		}
		if err := sealedStore.SetSealedKeys(ctx, scope, req.Sealed); err != nil {
			return apierr.FromDriver(err)
		}
		return nil
	}
	for k := range req.Data {
		if !validAPIKeyRe.MatchString(k) {
			return apierr.BadRequest("invalid secret key: " + k)
		}
	}
	if err := st.Secrets().SetKeys(ctx, scope, req.Data); err != nil {
		return apierr.FromDriver(err)
	}
	return nil
}

// ─── Project-scoped secrets (direct save) ───────────────────────────

func (h *Handler) listProjectSecrets(w http.ResponseWriter, r *http.Request) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	project := r.PathValue("project")
	if _, err := h.requireProject(r.Context(), project); err != nil {
		return err
	}
	keys, err := st.Secrets().ListKeys(r.Context(), driver.ProjectSecretScope(project))
	if err != nil {
		return apierr.FromDriver(err)
	}
	httpx.WriteJSON(w, http.StatusOK, toSecretKeyResponses(keys, string(driver.ScopeProject), nil))
	return nil
}

func (h *Handler) upsertProjectSecrets(w http.ResponseWriter, r *http.Request) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	ctx := r.Context()
	project := r.PathValue("project")
	if _, err := h.requireProject(ctx, project); err != nil {
		return err
	}
	var req upsertSecretsRequest
	if err := httpx.DecodeJSON(r, &req); err != nil {
		return err
	}
	scope := driver.ProjectSecretScope(project)
	if err := h.upsertScopedSecrets(ctx, st, scope, req); err != nil {
		return err
	}
	keys, err := st.Secrets().ListKeys(ctx, scope)
	if err != nil {
		return apierr.FromDriver(err)
	}
	httpx.WriteJSON(w, http.StatusOK, toSecretKeyResponses(keys, string(driver.ScopeProject), nil))
	return nil
}

func (h *Handler) deleteProjectSecretKey(w http.ResponseWriter, r *http.Request) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	ctx := r.Context()
	project, key := r.PathValue("project"), r.PathValue("key")
	if _, err := h.requireProject(ctx, project); err != nil {
		return err
	}
	if !validAPIKeyRe.MatchString(key) {
		return apierr.BadRequest("invalid secret key")
	}
	if err := st.Secrets().DeleteKeys(ctx, driver.ProjectSecretScope(project), []string{key}); err != nil {
		return apierr.FromDriver(err)
	}
	httpx.NoContent(w)
	return nil
}

// ─── Environment-scoped secrets ─────────────────────────────────────

func (h *Handler) listEnvSecrets(w http.ResponseWriter, r *http.Request) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	ctx := r.Context()
	project, env := r.PathValue("project"), r.PathValue("env")
	if _, err := h.requireEnvironment(ctx, project, env); err != nil {
		return err
	}
	keys, err := st.Secrets().ListKeys(ctx, driver.EnvSecretScope(project, env))
	if err != nil {
		return apierr.FromDriver(err)
	}

	// Best-effort check for project key overrides when caller can also list project secrets.
	var projectKeySet map[string]struct{}
	if allowed, err := st.Access().Can(ctx, driver.Permission{
		Action: rbac.ActionSecretsRead,
		Scope:  driver.Scope{Level: driver.ScopeProject, Project: project},
	}); err == nil && allowed {
		if projKeys, err := st.Secrets().ListKeys(ctx, driver.ProjectSecretScope(project)); err == nil && len(projKeys) > 0 {
			projectKeySet = make(map[string]struct{}, len(projKeys))
			for _, pk := range projKeys {
				projectKeySet[pk.Key] = struct{}{}
			}
		}
	}

	httpx.WriteJSON(w, http.StatusOK, toSecretKeyResponses(keys, string(driver.ScopeEnvironment), projectKeySet))
	return nil
}

func (h *Handler) upsertEnvSecrets(w http.ResponseWriter, r *http.Request) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	ctx := r.Context()
	project, env := r.PathValue("project"), r.PathValue("env")
	if _, err := h.requireEnvironment(ctx, project, env); err != nil {
		return err
	}
	var req upsertSecretsRequest
	if err := httpx.DecodeJSON(r, &req); err != nil {
		return err
	}
	scope := driver.EnvSecretScope(project, env)
	if err := h.upsertScopedSecrets(ctx, st, scope, req); err != nil {
		return err
	}
	keys, err := st.Secrets().ListKeys(ctx, scope)
	if err != nil {
		return apierr.FromDriver(err)
	}
	httpx.WriteJSON(w, http.StatusOK, toSecretKeyResponses(keys, string(driver.ScopeEnvironment), nil))
	return nil
}

func (h *Handler) deleteEnvSecretKey(w http.ResponseWriter, r *http.Request) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	ctx := r.Context()
	project, env, key := r.PathValue("project"), r.PathValue("env"), r.PathValue("key")
	if _, err := h.requireEnvironment(ctx, project, env); err != nil {
		return err
	}
	if !validAPIKeyRe.MatchString(key) {
		return apierr.BadRequest("invalid secret key")
	}
	if err := st.Secrets().DeleteKeys(ctx, driver.EnvSecretScope(project, env), []string{key}); err != nil {
		return apierr.FromDriver(err)
	}
	httpx.NoContent(w)
	return nil
}

// ─── Instance-scoped secrets ────────────────────────────────────────

func (h *Handler) listInstanceSecrets(w http.ResponseWriter, r *http.Request) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	ctx := r.Context()
	project, env, instance := r.PathValue("project"), r.PathValue("env"), r.PathValue("instance")
	if _, err := h.requireEnvironment(ctx, project, env); err != nil {
		return err
	}
	keys, err := st.Secrets().ListKeys(ctx, driver.InstanceSecretScope(project, env, instance))
	if err != nil {
		return apierr.FromDriver(err)
	}
	httpx.WriteJSON(w, http.StatusOK, toSecretKeyResponses(keys, string(driver.ScopeInstance), nil))
	return nil
}

func (h *Handler) upsertInstanceSecrets(w http.ResponseWriter, r *http.Request) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	ctx := r.Context()
	project, env, instance := r.PathValue("project"), r.PathValue("env"), r.PathValue("instance")
	if _, err := h.requireEnvironment(ctx, project, env); err != nil {
		return err
	}
	var req upsertSecretsRequest
	if err := httpx.DecodeJSON(r, &req); err != nil {
		return err
	}
	scope := driver.InstanceSecretScope(project, env, instance)
	if err := h.upsertScopedSecrets(ctx, st, scope, req); err != nil {
		return err
	}
	keys, err := st.Secrets().ListKeys(ctx, scope)
	if err != nil {
		return apierr.FromDriver(err)
	}
	httpx.WriteJSON(w, http.StatusOK, toSecretKeyResponses(keys, string(driver.ScopeInstance), nil))
	return nil
}

func (h *Handler) deleteInstanceSecretKey(w http.ResponseWriter, r *http.Request) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	ctx := r.Context()
	project, env, instance, key := r.PathValue("project"), r.PathValue("env"), r.PathValue("instance"), r.PathValue("key")
	if _, err := h.requireEnvironment(ctx, project, env); err != nil {
		return err
	}
	if !validAPIKeyRe.MatchString(key) {
		return apierr.BadRequest("invalid secret key")
	}
	if err := st.Secrets().DeleteKeys(ctx, driver.InstanceSecretScope(project, env, instance), []string{key}); err != nil {
		return apierr.FromDriver(err)
	}
	httpx.NoContent(w)
	return nil
}
