package api

import (
	"net/http"
	"sort"
	"strings"
	"time"

	corev1 "k8s.io/api/core/v1"
	k8serrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"sigs.k8s.io/controller-runtime/pkg/client"

	moonrakev1alpha1 "github.com/moonrakeproject/moonrake/apps/operator/api/v1alpha1"

	"github.com/moonrakeproject/moonrake/apps/backend/internal/platform/apierr"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/platform/httpx"
)

type EnvSecretResponse struct {
	Name      string    `json:"name"`
	Keys      []string  `json:"keys"`
	CreatedAt time.Time `json:"createdAt"`
}

func toEnvSecretResponse(s *corev1.Secret) EnvSecretResponse {
	keys := make([]string, 0, len(s.Data))
	for k := range s.Data {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return EnvSecretResponse{
		Name:      s.Name,
		Keys:      keys,
		CreatedAt: s.CreationTimestamp.Time,
	}
}

// isOperatorManagedSecret reports Secrets users must not see or change
// through the UI: the variables Secret, anything the operator manages, and
// non-Opaque Secrets such as copied pull secrets.
func isOperatorManagedSecret(s *corev1.Secret) bool {
	if s.Name == moonrakev1alpha1.EnvironmentVariablesSecret {
		return true
	}
	if s.Labels[moonrakev1alpha1.LabelManagedBy] == moonrakev1alpha1.ManagedByValue {
		return true
	}
	return s.Type != corev1.SecretTypeOpaque && s.Type != ""
}

func (h *Handler) listEnvSecrets(w http.ResponseWriter, r *http.Request) error {
	ns, err := h.envNamespace(r, r.PathValue("env"))
	if err != nil {
		return err
	}
	uc, err := h.userClient(r)
	if err != nil {
		return err
	}
	var list corev1.SecretList
	if err := uc.Client.List(r.Context(), &list, client.InNamespace(ns)); err != nil {
		return apierr.FromUserKube(err)
	}
	out := make([]EnvSecretResponse, 0)
	for i := range list.Items {
		s := &list.Items[i]
		if isOperatorManagedSecret(s) {
			continue
		}
		out = append(out, toEnvSecretResponse(s))
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	httpx.WriteJSON(w, http.StatusOK, out)
	return nil
}

type upsertEnvSecretRequest struct {
	Data map[string]string `json:"data"`
}

func (h *Handler) upsertEnvSecret(w http.ResponseWriter, r *http.Request) error {
	ns, err := h.envNamespace(r, r.PathValue("env"))
	if err != nil {
		return err
	}
	secretName := strings.TrimSpace(strings.ToLower(r.PathValue("name")))
	if secretName == "" || secretName == moonrakev1alpha1.EnvironmentVariablesSecret {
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

	uc, err := h.userClient(r)
	if err != nil {
		return err
	}

	var existing corev1.Secret
	err = uc.Client.Get(r.Context(), client.ObjectKey{Namespace: ns, Name: secretName}, &existing)
	if err == nil {
		if isOperatorManagedSecret(&existing) {
			return apierr.Forbidden("cannot modify operator-managed secret")
		}
		existing.Data = data
		if err := uc.Client.Update(r.Context(), &existing); err != nil {
			return apierr.FromUserKube(err)
		}
		httpx.WriteJSON(w, http.StatusOK, toEnvSecretResponse(&existing))
		return nil
	}
	if !k8serrors.IsNotFound(err) {
		return apierr.FromUserKube(err)
	}

	secret := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{Name: secretName, Namespace: ns},
		Type:       corev1.SecretTypeOpaque,
		Data:       data,
	}
	if err := uc.Client.Create(r.Context(), secret); err != nil {
		return apierr.FromUserKube(err)
	}
	httpx.WriteJSON(w, http.StatusCreated, toEnvSecretResponse(secret))
	return nil
}

func (h *Handler) deleteEnvSecret(w http.ResponseWriter, r *http.Request) error {
	ns, err := h.envNamespace(r, r.PathValue("env"))
	if err != nil {
		return err
	}
	uc, err := h.userClient(r)
	if err != nil {
		return err
	}
	var existing corev1.Secret
	if err := uc.Client.Get(r.Context(), client.ObjectKey{Namespace: ns, Name: r.PathValue("name")}, &existing); err != nil {
		return apierr.FromUserKube(err)
	}
	if isOperatorManagedSecret(&existing) {
		return apierr.Forbidden("cannot delete operator-managed secret")
	}
	if err := uc.Client.Delete(r.Context(), &existing); err != nil {
		return apierr.FromUserKube(err)
	}
	httpx.NoContent(w)
	return nil
}
