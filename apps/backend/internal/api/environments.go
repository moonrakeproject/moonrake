package api

import (
	"fmt"
	"net/http"
	"sort"
	"strings"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"sigs.k8s.io/controller-runtime/pkg/client"

	moonrakev1alpha1 "github.com/moonrakeproject/moonrake/apps/operator/api/v1alpha1"

	"github.com/moonrakeproject/moonrake/apps/backend/internal/platform/apierr"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/platform/httpx"
)

type EnvironmentResponse struct {
	Name      string                         `json:"name"`
	CreatedAt time.Time                      `json:"createdAt"`
	Spec      moonrakev1alpha1.EnvironmentSpec   `json:"spec"`
	Status    moonrakev1alpha1.EnvironmentStatus `json:"status"`
}

func toEnvironmentResponse(e *moonrakev1alpha1.Environment) EnvironmentResponse {
	return EnvironmentResponse{
		Name:      e.Name,
		CreatedAt: e.CreationTimestamp.Time,
		Spec:      e.Spec,
		Status:    e.Status,
	}
}

// listEnvironments returns the project's Environments the identity may see.
func (h *Handler) listEnvironments(w http.ResponseWriter, r *http.Request) error {
	envs, err := h.visibleEnvironments(r.Context(), identity(r.Context()), r.PathValue("project"))
	if err != nil {
		return err
	}
	out := make([]EnvironmentResponse, 0, len(envs))
	for i := range envs {
		out = append(out, toEnvironmentResponse(&envs[i]))
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	httpx.WriteJSON(w, http.StatusOK, out)
	return nil
}

type createEnvironmentRequest struct {
	Name        string                `json:"name"`
	DisplayName string                `json:"displayName,omitempty"`
	Variables   []moonrakev1alpha1.EnvVar `json:"variables,omitempty"`
}

func (h *Handler) createEnvironment(w http.ResponseWriter, r *http.Request) error {
	project := r.PathValue("project")
	if _, err := h.requireProject(r.Context(), project); err != nil {
		return err
	}
	var req createEnvironmentRequest
	if err := httpx.DecodeJSON(r, &req); err != nil {
		return err
	}
	name := strings.TrimSpace(strings.ToLower(req.Name))
	if name == "" {
		return apierr.BadRequest("name is required")
	}
	namespace := moonrakev1alpha1.EnvironmentNamespace(project, name)
	exists, err := h.namespaceExists(r.Context(), namespace)
	if err != nil {
		return err
	}
	if exists {
		return apierr.Conflict(fmt.Sprintf("namespace %q already exists; choose another environment name", namespace))
	}

	env := &moonrakev1alpha1.Environment{
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: project},
		Spec: moonrakev1alpha1.EnvironmentSpec{
			DisplayName: strings.TrimSpace(req.DisplayName),
			Variables:   req.Variables,
		},
	}
	uc, err := h.userClient(r)
	if err != nil {
		return err
	}
	if err := uc.Client.Create(r.Context(), env); err != nil {
		return apierr.FromUserKube(err)
	}
	httpx.WriteJSON(w, http.StatusCreated, toEnvironmentResponse(env))
	return nil
}

func (h *Handler) getEnvironment(w http.ResponseWriter, r *http.Request) error {
	env, err := h.requireEnvironment(r.Context(), r.PathValue("project"), r.PathValue("env"))
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, toEnvironmentResponse(env))
	return nil
}

type patchEnvironmentRequest struct {
	DisplayName *string                `json:"displayName,omitempty"`
	Variables   *[]moonrakev1alpha1.EnvVar `json:"variables,omitempty"`
}

func (h *Handler) patchEnvironment(w http.ResponseWriter, r *http.Request) error {
	var req patchEnvironmentRequest
	if err := httpx.DecodeJSON(r, &req); err != nil {
		return err
	}
	env, err := h.requireEnvironment(r.Context(), r.PathValue("project"), r.PathValue("env"))
	if err != nil {
		return err
	}
	base := env.DeepCopy()
	if req.DisplayName != nil {
		env.Spec.DisplayName = strings.TrimSpace(*req.DisplayName)
	}
	if req.Variables != nil {
		env.Spec.Variables = *req.Variables
	}
	uc, err := h.userClient(r)
	if err != nil {
		return err
	}
	if err := uc.Client.Patch(r.Context(), env, client.MergeFromWithOptions(base, client.MergeFromWithOptimisticLock{})); err != nil {
		return apierr.FromUserKube(err)
	}
	httpx.WriteJSON(w, http.StatusOK, toEnvironmentResponse(env))
	return nil
}

func (h *Handler) deleteEnvironment(w http.ResponseWriter, r *http.Request) error {
	env, err := h.requireEnvironment(r.Context(), r.PathValue("project"), r.PathValue("env"))
	if err != nil {
		return err
	}
	uc, err := h.userClient(r)
	if err != nil {
		return err
	}
	if err := uc.Client.Delete(r.Context(), env); err != nil {
		return apierr.FromUserKube(err)
	}
	httpx.NoContent(w)
	return nil
}
