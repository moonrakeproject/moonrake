package api

import (
	"errors"
	"net/http"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/moonrakeproject/moonrake/apps/server/internal/platform/apierr"
	"github.com/moonrakeproject/moonrake/apps/server/internal/platform/httpx"
	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
)

type EnvSecretResponse struct {
	Name      string    `json:"name"`
	Keys      []string  `json:"keys"`
	CreatedAt time.Time `json:"createdAt"`
}

func toEnvSecretResponse(s spec.Secret) EnvSecretResponse {
	keys := slices.Clone(s.Keys)
	if len(keys) == 0 && len(s.Data) > 0 {
		keys = make([]string, 0, len(s.Data))
		for k := range s.Data {
			keys = append(keys, k)
		}
	}
	if keys == nil {
		keys = []string{}
	}
	sort.Strings(keys)
	return EnvSecretResponse{
		Name:      s.Name,
		Keys:      keys,
		CreatedAt: s.CreatedAt,
	}
}

func (h *Handler) listEnvSecrets(w http.ResponseWriter, r *http.Request) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	project, env := r.PathValue("project"), r.PathValue("env")
	if _, err := h.requireEnvironment(r.Context(), project, env); err != nil {
		return err
	}
	list, err := st.Secrets().List(r.Context(), project, env)
	if err != nil {
		return apierr.FromDriver(err)
	}
	out := make([]EnvSecretResponse, 0, len(list))
	for i := range list {
		out = append(out, toEnvSecretResponse(list[i]))
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	httpx.WriteJSON(w, http.StatusOK, out)
	return nil
}

type upsertEnvSecretRequest struct {
	Data map[string]string `json:"data"`
}

func (h *Handler) upsertEnvSecret(w http.ResponseWriter, r *http.Request) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	project, env := r.PathValue("project"), r.PathValue("env")
	if _, err := h.requireEnvironment(r.Context(), project, env); err != nil {
		return err
	}
	secretName := strings.TrimSpace(strings.ToLower(r.PathValue("name")))
	if secretName == "" || secretName == envVariablesSecretName {
		return apierr.BadRequest("invalid secret name")
	}

	var req upsertEnvSecretRequest
	if err := httpx.DecodeJSON(r, &req); err != nil {
		return err
	}
	if len(req.Data) == 0 {
		return apierr.BadRequest("data must contain at least one key")
	}
	data := make(map[string][]byte, len(req.Data))
	for k, v := range req.Data {
		data[k] = []byte(v)
	}

	existed := false
	if _, err := st.Secrets().Get(r.Context(), project, env, secretName); err == nil {
		existed = true
	} else if !errors.Is(err, driver.ErrNotFound) {
		return apierr.FromDriver(err)
	}

	saved, err := st.Secrets().Upsert(r.Context(), spec.Secret{
		Name:        secretName,
		Project:     project,
		Environment: env,
		Data:        data,
	})
	if err != nil {
		return apierr.FromDriver(err)
	}
	status := http.StatusCreated
	if existed {
		status = http.StatusOK
	}
	httpx.WriteJSON(w, status, toEnvSecretResponse(saved))
	return nil
}

func (h *Handler) deleteEnvSecret(w http.ResponseWriter, r *http.Request) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	project, env := r.PathValue("project"), r.PathValue("env")
	if _, err := h.requireEnvironment(r.Context(), project, env); err != nil {
		return err
	}
	if err := st.Secrets().Delete(r.Context(), project, env, r.PathValue("name")); err != nil {
		return apierr.FromDriver(err)
	}
	httpx.NoContent(w)
	return nil
}
