package api

import (
	"context"
	"fmt"
	"net/http"
	"sort"
	"strings"
	"time"

	corev1 "k8s.io/api/core/v1"
	k8serrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/util/wait"
	"sigs.k8s.io/controller-runtime/pkg/client"

	moonrakev1alpha1 "github.com/moonrakeproject/moonrake/apps/operator/api/v1alpha1"

	"github.com/moonrakeproject/moonrake/apps/backend/internal/platform/apierr"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/platform/httpx"
)

// namespaceTimeout is how long creating a project waits for the operator to
// create its namespace before adding the default environment.
var namespaceTimeout = 30 * time.Second

type ProjectResponse struct {
	Name      string                     `json:"name"`
	CreatedAt time.Time                  `json:"createdAt"`
	Spec      moonrakev1alpha1.ProjectSpec   `json:"spec"`
	Status    moonrakev1alpha1.ProjectStatus `json:"status"`
}

func toProjectResponse(p *moonrakev1alpha1.Project) ProjectResponse {
	return ProjectResponse{
		Name:      p.Name,
		CreatedAt: p.CreationTimestamp.Time,
		Spec:      p.Spec,
		Status:    p.Status,
	}
}

// listProjects returns the projects the identity may see.
func (h *Handler) listProjects(w http.ResponseWriter, r *http.Request) error {
	var list moonrakev1alpha1.ProjectList
	if err := h.discovery.List(r.Context(), &list); err != nil {
		return apierr.FromKube(err)
	}
	id := identity(r.Context())
	visible, err := parallelFilter(list.Items, func(p moonrakev1alpha1.Project) (bool, error) {
		return h.canViewProject(r.Context(), id, p.Name)
	})
	if err != nil {
		return err
	}
	out := make([]ProjectResponse, 0, len(visible))
	for i := range visible {
		out = append(out, toProjectResponse(&visible[i]))
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	httpx.WriteJSON(w, http.StatusOK, out)
	return nil
}

type createProjectRequest struct {
	Name                     string                `json:"name"`
	DisplayName              string                `json:"displayName,omitempty"`
	Variables                []moonrakev1alpha1.EnvVar `json:"variables,omitempty"`
	CreateDefaultEnvironment *bool                 `json:"createDefaultEnvironment,omitempty"`
}

func (h *Handler) createProject(w http.ResponseWriter, r *http.Request) error {
	var req createProjectRequest
	if err := httpx.DecodeJSON(r, &req); err != nil {
		return err
	}
	name := strings.TrimSpace(strings.ToLower(req.Name))
	if name == "" {
		return apierr.BadRequest("name is required")
	}
	exists, err := h.namespaceExists(r.Context(), name)
	if err != nil {
		return err
	}
	if exists {
		return apierr.Conflict(fmt.Sprintf("namespace %q already exists; choose another project name", name))
	}

	uc, err := h.userClient(r)
	if err != nil {
		return err
	}

	proj := &moonrakev1alpha1.Project{
		ObjectMeta: metav1.ObjectMeta{Name: name},
		Spec: moonrakev1alpha1.ProjectSpec{
			DisplayName: strings.TrimSpace(req.DisplayName),
			Variables:   req.Variables,
		},
	}
	if err := uc.Client.Create(r.Context(), proj); err != nil {
		return apierr.FromUserKube(err)
	}

	if req.CreateDefaultEnvironment == nil || *req.CreateDefaultEnvironment {
		if err := h.waitForProjectNamespace(r.Context(), name); err != nil {
			return &apierr.APIError{
				Status:  http.StatusGatewayTimeout,
				Code:    apierr.CodeInternal,
				Message: fmt.Sprintf("project %q was created, but its namespace is not ready yet; add the environment later", name),
			}
		}
		env := &moonrakev1alpha1.Environment{
			ObjectMeta: metav1.ObjectMeta{Name: "production", Namespace: name},
			Spec:       moonrakev1alpha1.EnvironmentSpec{DisplayName: "Production"},
		}
		if err := uc.Client.Create(r.Context(), env); err != nil && !k8serrors.IsAlreadyExists(err) {
			return apierr.FromUserKube(err)
		}
	}

	httpx.WriteJSON(w, http.StatusCreated, toProjectResponse(proj))
	return nil
}

// waitForProjectNamespace waits until the operator has created and labelled
// the project's namespace.
func (h *Handler) waitForProjectNamespace(ctx context.Context, project string) error {
	return wait.PollUntilContextTimeout(ctx, 250*time.Millisecond, namespaceTimeout, true, func(ctx context.Context) (bool, error) {
		var ns corev1.Namespace
		err := h.discovery.Get(ctx, client.ObjectKey{Name: project}, &ns)
		if k8serrors.IsNotFound(err) {
			return false, nil
		}
		if err != nil {
			return false, err
		}
		return ns.Labels[moonrakev1alpha1.LabelProject] == project && ns.DeletionTimestamp.IsZero(), nil
	})
}

func (h *Handler) getProject(w http.ResponseWriter, r *http.Request) error {
	proj, err := h.requireProject(r.Context(), r.PathValue("project"))
	if err != nil {
		return err
	}
	httpx.WriteJSON(w, http.StatusOK, toProjectResponse(proj))
	return nil
}

type patchProjectRequest struct {
	DisplayName *string                `json:"displayName,omitempty"`
	Variables   *[]moonrakev1alpha1.EnvVar `json:"variables,omitempty"`
}

func (h *Handler) patchProject(w http.ResponseWriter, r *http.Request) error {
	var req patchProjectRequest
	if err := httpx.DecodeJSON(r, &req); err != nil {
		return err
	}
	proj, err := h.requireProject(r.Context(), r.PathValue("project"))
	if err != nil {
		return err
	}
	base := proj.DeepCopy()
	if req.DisplayName != nil {
		proj.Spec.DisplayName = strings.TrimSpace(*req.DisplayName)
	}
	if req.Variables != nil {
		proj.Spec.Variables = *req.Variables
	}
	uc, err := h.userClient(r)
	if err != nil {
		return err
	}
	if err := uc.Client.Patch(r.Context(), proj, client.MergeFromWithOptions(base, client.MergeFromWithOptimisticLock{})); err != nil {
		return apierr.FromUserKube(err)
	}
	httpx.WriteJSON(w, http.StatusOK, toProjectResponse(proj))
	return nil
}

func (h *Handler) deleteProject(w http.ResponseWriter, r *http.Request) error {
	proj, err := h.requireProject(r.Context(), r.PathValue("project"))
	if err != nil {
		return err
	}
	uc, err := h.userClient(r)
	if err != nil {
		return err
	}
	if err := uc.Client.Delete(r.Context(), proj); err != nil {
		return apierr.FromUserKube(err)
	}
	httpx.NoContent(w)
	return nil
}
