package api

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"slices"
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

// Registries are kubernetes.io/dockerconfigjson Secrets: shared ones in the
// operator's namespace, available to the projects their moonrake.io/projects
// annotation allows, and project ones in a project's namespace.

type RegistryResponse struct {
	Name     string `json:"name"`
	Server   string `json:"server"`
	Username string `json:"username"`
	// Projects that may use a shared registry; empty means all.
	Projects  []string  `json:"projects,omitempty"`
	CreatedAt time.Time `json:"createdAt"`
}

// AvailableRegistry is a registry a project's Components can pull with.
type AvailableRegistry struct {
	Name   string                     `json:"name"`
	Scope  moonrakev1alpha1.RegistryScope `json:"scope"`
	Server string                     `json:"server"`
}

type dockerConfig struct {
	Auths map[string]dockerAuthEntry `json:"auths"`
}

type dockerAuthEntry struct {
	Username string `json:"username,omitempty"`
	Password string `json:"password,omitempty"`
	Auth     string `json:"auth,omitempty"`
}

type upsertRegistryRequest struct {
	Name     string   `json:"name"`
	Server   string   `json:"server"`
	Username string   `json:"username"`
	Password string   `json:"password"`
	Projects []string `json:"projects,omitempty"`
}

func (h *Handler) listSharedRegistries(w http.ResponseWriter, r *http.Request) error {
	return h.listRegistries(w, r, h.operatorNS)
}

func (h *Handler) upsertSharedRegistry(w http.ResponseWriter, r *http.Request) error {
	return h.upsertRegistry(w, r, h.operatorNS, true)
}

func (h *Handler) deleteSharedRegistry(w http.ResponseWriter, r *http.Request) error {
	return h.deleteRegistry(w, r, h.operatorNS)
}

func (h *Handler) listProjectRegistries(w http.ResponseWriter, r *http.Request) error {
	return h.listRegistries(w, r, r.PathValue("project"))
}

func (h *Handler) upsertProjectRegistry(w http.ResponseWriter, r *http.Request) error {
	if _, err := h.requireProject(r.Context(), r.PathValue("project")); err != nil {
		return err
	}
	return h.upsertRegistry(w, r, r.PathValue("project"), false)
}

func (h *Handler) deleteProjectRegistry(w http.ResponseWriter, r *http.Request) error {
	return h.deleteRegistry(w, r, r.PathValue("project"))
}

func (h *Handler) registrySecrets(ctx context.Context, cl client.Reader, namespace string, userClient bool) ([]corev1.Secret, error) {
	var list corev1.SecretList
	if err := cl.List(ctx, &list, client.InNamespace(namespace)); err != nil {
		if userClient {
			return nil, apierr.FromUserKube(err)
		}
		return nil, apierr.FromKube(err)
	}
	return slices.DeleteFunc(list.Items, func(s corev1.Secret) bool {
		return s.Type != corev1.SecretTypeDockerConfigJson || s.Labels[moonrakev1alpha1.LabelManagedBy] == moonrakev1alpha1.ManagedByValue
	}), nil
}

func (h *Handler) listRegistries(w http.ResponseWriter, r *http.Request, namespace string) error {
	uc, err := h.userClient(r)
	if err != nil {
		return err
	}
	secrets, err := h.registrySecrets(r.Context(), uc.Client, namespace, true)
	if err != nil {
		return err
	}
	out := make([]RegistryResponse, 0, len(secrets))
	for i := range secrets {
		out = append(out, toRegistryResponse(&secrets[i]))
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	httpx.WriteJSON(w, http.StatusOK, out)
	return nil
}

// availableRegistries lists the registries a project's Components may use,
// without credentials: the project's own (when the user may list project
// Secrets) and the shared ones it is allowed.
func (h *Handler) availableRegistries(w http.ResponseWriter, r *http.Request) error {
	project := r.PathValue("project")
	id := identity(r.Context())
	out := []AvailableRegistry{}

	canListOwn, err := h.az.Allowed(r.Context(), id, listProjectSecrets.check(r, h.operatorNS))
	if err != nil {
		return wrapAuthz(err)
	}
	if canListOwn {
		uc, err := h.userClient(r)
		if err != nil {
			return err
		}
		own, err := h.registrySecrets(r.Context(), uc.Client, project, true)
		if err != nil {
			return err
		}
		for i := range own {
			server, _ := parseDockerConfig(own[i].Data[corev1.DockerConfigJsonKey])
			out = append(out, AvailableRegistry{Name: own[i].Name, Scope: moonrakev1alpha1.RegistryProject, Server: server})
		}
	}

	// Shared registry names/servers are read from the release namespace via
	// the backend's release-namespace Role so project viewers and editors can
	// see allowed shared registries without needing release-namespace Secret RBAC.
	shared, err := h.registrySecrets(r.Context(), h.discovery, h.operatorNS, false)
	if err != nil {
		return err
	}
	for i := range shared {
		if !allowsProject(&shared[i], project) {
			continue
		}
		server, _ := parseDockerConfig(shared[i].Data[corev1.DockerConfigJsonKey])
		out = append(out, AvailableRegistry{Name: shared[i].Name, Scope: moonrakev1alpha1.RegistryCluster, Server: server})
	}
	httpx.WriteJSON(w, http.StatusOK, out)
	return nil
}

func (h *Handler) upsertRegistry(w http.ResponseWriter, r *http.Request, namespace string, shared bool) error {
	var req upsertRegistryRequest
	if err := httpx.DecodeJSON(r, &req); err != nil {
		return err
	}
	name := strings.TrimSpace(strings.ToLower(req.Name))
	server := strings.TrimSpace(req.Server)
	username := strings.TrimSpace(req.Username)
	if name == "" || server == "" || username == "" || req.Password == "" {
		return apierr.BadRequest("name, server, username, and password are required")
	}
	if !shared && len(req.Projects) > 0 {
		return apierr.BadRequest("projects applies to shared registries only")
	}

	rawCfg, err := json.Marshal(dockerConfig{
		Auths: map[string]dockerAuthEntry{
			server: {
				Username: username,
				Password: req.Password,
				Auth:     base64.StdEncoding.EncodeToString([]byte(username + ":" + req.Password)),
			},
		},
	})
	if err != nil {
		return apierr.Internal(err)
	}
	annotations := map[string]string{}
	if len(req.Projects) > 0 {
		annotations[moonrakev1alpha1.AnnotationAllowedProjects] = strings.Join(req.Projects, ",")
	}

	uc, err := h.userClient(r)
	if err != nil {
		return err
	}

	var existing corev1.Secret
	err = uc.Client.Get(r.Context(), client.ObjectKey{Namespace: namespace, Name: name}, &existing)
	if err == nil {
		if existing.Type != corev1.SecretTypeDockerConfigJson {
			return apierr.Conflict("secret with that name already exists with a different type")
		}
		if existing.Labels == nil {
			existing.Labels = map[string]string{}
		}
		existing.Labels[labelSecretType] = secretTypeRegistry
		if existing.Annotations == nil {
			existing.Annotations = map[string]string{}
		}
		delete(existing.Annotations, moonrakev1alpha1.AnnotationAllowedProjects)
		for k, v := range annotations {
			existing.Annotations[k] = v
		}
		existing.Data = map[string][]byte{corev1.DockerConfigJsonKey: rawCfg}
		if err := uc.Client.Update(r.Context(), &existing); err != nil {
			return apierr.FromUserKube(err)
		}
		httpx.WriteJSON(w, http.StatusOK, toRegistryResponse(&existing))
		return nil
	}
	if !k8serrors.IsNotFound(err) {
		return apierr.FromUserKube(err)
	}

	secret := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{
			Name:        name,
			Namespace:   namespace,
			Labels:      map[string]string{labelSecretType: secretTypeRegistry},
			Annotations: annotations,
		},
		Type: corev1.SecretTypeDockerConfigJson,
		Data: map[string][]byte{corev1.DockerConfigJsonKey: rawCfg},
	}
	if err := uc.Client.Create(r.Context(), secret); err != nil {
		return apierr.FromUserKube(err)
	}
	httpx.WriteJSON(w, http.StatusCreated, toRegistryResponse(secret))
	return nil
}

func (h *Handler) deleteRegistry(w http.ResponseWriter, r *http.Request, namespace string) error {
	uc, err := h.userClient(r)
	if err != nil {
		return err
	}
	var existing corev1.Secret
	if err := uc.Client.Get(r.Context(), client.ObjectKey{Namespace: namespace, Name: r.PathValue("name")}, &existing); err != nil {
		return apierr.FromUserKube(err)
	}
	if existing.Type != corev1.SecretTypeDockerConfigJson {
		return apierr.NotFound("registry secret not found")
	}
	if err := uc.Client.Delete(r.Context(), &existing); err != nil {
		return apierr.FromUserKube(err)
	}
	httpx.NoContent(w)
	return nil
}

func toRegistryResponse(s *corev1.Secret) RegistryResponse {
	server, username := parseDockerConfig(s.Data[corev1.DockerConfigJsonKey])
	resp := RegistryResponse{Name: s.Name, Server: server, Username: username, CreatedAt: s.CreationTimestamp.Time}
	if allowed := s.Annotations[moonrakev1alpha1.AnnotationAllowedProjects]; allowed != "" && strings.TrimSpace(allowed) != "*" {
		for p := range strings.SplitSeq(allowed, ",") {
			if p = strings.TrimSpace(p); p != "" {
				resp.Projects = append(resp.Projects, p)
			}
		}
	}
	return resp
}

// allowsProject mirrors the operator: a shared registry without the
// annotation, or with "*", is available to every project.
func allowsProject(s *corev1.Secret, project string) bool {
	allowed, ok := s.Annotations[moonrakev1alpha1.AnnotationAllowedProjects]
	if !ok || strings.TrimSpace(allowed) == "*" {
		return true
	}
	for p := range strings.SplitSeq(allowed, ",") {
		if strings.TrimSpace(p) == project {
			return true
		}
	}
	return false
}

func parseDockerConfig(raw []byte) (server, username string) {
	if len(raw) == 0 {
		return "", ""
	}
	var cfg dockerConfig
	if err := json.Unmarshal(raw, &cfg); err != nil || len(cfg.Auths) == 0 {
		return "", ""
	}
	servers := make([]string, 0, len(cfg.Auths))
	for s := range cfg.Auths {
		servers = append(servers, s)
	}
	sort.Strings(servers)
	first := servers[0]
	entry := cfg.Auths[first]
	user := entry.Username
	if user == "" && entry.Auth != "" {
		if decoded, err := base64.StdEncoding.DecodeString(entry.Auth); err == nil {
			if u, _, ok := strings.Cut(string(decoded), ":"); ok {
				user = u
			}
		}
	}
	return first, user
}
