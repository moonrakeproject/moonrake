package api

import (
	"context"
	"fmt"
	"net/http"
	"slices"
	"sort"
	"strings"

	"github.com/google/uuid"
	rbacv1 "k8s.io/api/rbac/v1"
	k8serrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/util/validation"
	"sigs.k8s.io/controller-runtime/pkg/client"

	moonrakev1alpha1 "github.com/moonrakeproject/moonrake/apps/operator/api/v1alpha1"

	"github.com/moonrakeproject/moonrake/apps/backend/internal/platform/apierr"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/platform/httpx"
)

const (
	actionGrantResourcePrefix = "serviceinstances/plugin."

	accessScopeCluster     = "cluster"
	accessScopeProject     = "project"
	accessScopeEnvironment = "environment"
)

// AccessSubject identifies a Kubernetes User or Group in an access binding.
type AccessSubject struct {
	Kind string `json:"kind"`
	Name string `json:"name"`
}

// ActionGrant identifies a single plugin action granted via a namespaced Role.
type ActionGrant struct {
	Plugin string `json:"plugin"`
	Action string `json:"action"`
}

// AccessBinding is the REST representation of a Moonrake ClusterRoleBinding or RoleBinding.
type AccessBinding struct {
	Name           string          `json:"name"`
	Scope          string          `json:"scope"`
	Environment    string          `json:"environment,omitempty"`
	RoleKind       string          `json:"roleKind"`
	RoleName       string          `json:"roleName"`
	Action         *ActionGrant    `json:"action,omitempty"`
	Subjects       []AccessSubject `json:"subjects"`
	Propagated     bool            `json:"propagated"`
	PropagatedFrom string          `json:"propagatedFrom,omitempty"`
}

// ClusterAccessResponse is returned by GET /api/admin/access/cluster.
type ClusterAccessResponse struct {
	Bindings []AccessBinding `json:"bindings"`
}

// ProjectAccessResponse is returned by GET /api/projects/{project}/access.
type ProjectAccessResponse struct {
	ProjectBindings     []AccessBinding            `json:"projectBindings"`
	EnvironmentBindings map[string][]AccessBinding `json:"environmentBindings"`
}

type createClusterAccessRequest struct {
	RoleName string          `json:"roleName"`
	Subjects []AccessSubject `json:"subjects"`
	Name     string          `json:"name,omitempty"`
}

type createNamespacedAccessRequest struct {
	RoleName string          `json:"roleName,omitempty"`
	Action   *ActionGrant    `json:"action,omitempty"`
	Subjects []AccessSubject `json:"subjects"`
	Name     string          `json:"name,omitempty"`
}

func (h *Handler) listClusterAccess(w http.ResponseWriter, r *http.Request) error {
	uc, err := h.userClient(r)
	if err != nil {
		return err
	}
	var list rbacv1.ClusterRoleBindingList
	if err := uc.Client.List(r.Context(), &list); err != nil {
		return apierr.FromUserKube(err)
	}
	bindings := make([]AccessBinding, 0)
	for i := range list.Items {
		crb := &list.Items[i]
		if !isMoonrakeClusterRoleRef(crb.RoleRef) {
			continue
		}
		bindings = append(bindings, AccessBinding{
			Name:       crb.Name,
			Scope:      accessScopeCluster,
			RoleKind:   "ClusterRole",
			RoleName:   crb.RoleRef.Name,
			Subjects:   toAccessSubjects(crb.Subjects),
			Propagated: false,
		})
	}
	sort.Slice(bindings, func(i, j int) bool { return bindings[i].Name < bindings[j].Name })
	httpx.WriteJSON(w, http.StatusOK, ClusterAccessResponse{Bindings: bindings})
	return nil
}

func (h *Handler) createClusterAccess(w http.ResponseWriter, r *http.Request) error {
	var req createClusterAccessRequest
	if err := httpx.DecodeJSON(r, &req); err != nil {
		return err
	}
	roleName := strings.TrimSpace(req.RoleName)
	if !isBuiltInRole(roleName) {
		return apierr.BadRequest(fmt.Sprintf("roleName must be one of %s", strings.Join(moonrakev1alpha1.AccessRoles, ", ")))
	}
	k8sSubjects, outSubjects, err := validateAccessSubjects(req.Subjects)
	if err != nil {
		return err
	}
	name, err := resolveBindingName(req.Name, generateRoleBindingName(roleName))
	if err != nil {
		return err
	}
	uc, err := h.userClient(r)
	if err != nil {
		return err
	}
	crb := &rbacv1.ClusterRoleBinding{
		ObjectMeta: metav1.ObjectMeta{
			Name: name,
		},
		RoleRef: rbacv1.RoleRef{
			APIGroup: rbacv1.GroupName,
			Kind:     "ClusterRole",
			Name:     roleName,
		},
		Subjects: k8sSubjects,
	}
	if err := uc.Client.Create(r.Context(), crb); err != nil {
		return apierr.FromUserKube(err)
	}
	httpx.WriteJSON(w, http.StatusCreated, AccessBinding{
		Name:       crb.Name,
		Scope:      accessScopeCluster,
		RoleKind:   "ClusterRole",
		RoleName:   roleName,
		Subjects:   outSubjects,
		Propagated: false,
	})
	return nil
}

func (h *Handler) deleteClusterAccess(w http.ResponseWriter, r *http.Request) error {
	name := r.PathValue("name")
	uc, err := h.userClient(r)
	if err != nil {
		return err
	}
	var crb rbacv1.ClusterRoleBinding
	if err := uc.Client.Get(r.Context(), client.ObjectKey{Name: name}, &crb); err != nil {
		return apierr.FromUserKube(err)
	}
	if !isMoonrakeClusterRoleRef(crb.RoleRef) {
		return apierr.BadRequest("cluster role binding does not reference a Moonrake role")
	}
	if err := uc.Client.Delete(r.Context(), &crb); err != nil {
		return apierr.FromUserKube(err)
	}
	httpx.NoContent(w)
	return nil
}

func (h *Handler) listProjectAccess(w http.ResponseWriter, r *http.Request) error {
	project := r.PathValue("project")
	if _, err := h.requireProject(r.Context(), project); err != nil {
		return err
	}
	uc, err := h.userClient(r)
	if err != nil {
		return err
	}
	projectBindings, err := listNamespaceAccessBindings(r.Context(), uc.Client, project, accessScopeProject, "")
	if err != nil {
		return apierr.FromUserKube(err)
	}

	var envList moonrakev1alpha1.EnvironmentList
	if err := h.discovery.List(r.Context(), &envList, client.InNamespace(project)); err != nil {
		return apierr.FromKube(err)
	}
	sort.Slice(envList.Items, func(i, j int) bool { return envList.Items[i].Name < envList.Items[j].Name })

	envBindings := make(map[string][]AccessBinding, len(envList.Items))
	for i := range envList.Items {
		envName := envList.Items[i].Name
		envNS := moonrakev1alpha1.EnvironmentNamespace(project, envName)
		bindings, err := listNamespaceAccessBindings(r.Context(), uc.Client, envNS, accessScopeEnvironment, envName)
		if err != nil {
			if k8serrors.IsForbidden(err) {
				continue
			}
			return apierr.FromUserKube(err)
		}
		envBindings[envName] = bindings
	}

	httpx.WriteJSON(w, http.StatusOK, ProjectAccessResponse{
		ProjectBindings:     projectBindings,
		EnvironmentBindings: envBindings,
	})
	return nil
}

func (h *Handler) createProjectAccess(w http.ResponseWriter, r *http.Request) error {
	project := r.PathValue("project")
	if _, err := h.requireProject(r.Context(), project); err != nil {
		return err
	}
	return h.createNamespacedAccess(w, r, project, accessScopeProject, "")
}

func (h *Handler) deleteProjectAccess(w http.ResponseWriter, r *http.Request) error {
	project := r.PathValue("project")
	if _, err := h.requireProject(r.Context(), project); err != nil {
		return err
	}
	return h.deleteNamespacedAccess(w, r, project)
}

func (h *Handler) createEnvAccess(w http.ResponseWriter, r *http.Request) error {
	env := r.PathValue("env")
	ns, err := h.envNamespace(r, env)
	if err != nil {
		return err
	}
	return h.createNamespacedAccess(w, r, ns, accessScopeEnvironment, env)
}

func (h *Handler) deleteEnvAccess(w http.ResponseWriter, r *http.Request) error {
	ns, err := h.envNamespace(r, r.PathValue("env"))
	if err != nil {
		return err
	}
	return h.deleteNamespacedAccess(w, r, ns)
}

func (h *Handler) createNamespacedAccess(w http.ResponseWriter, r *http.Request, ns, accessScope, envName string) error {
	var req createNamespacedAccessRequest
	if err := httpx.DecodeJSON(r, &req); err != nil {
		return err
	}
	roleName := strings.TrimSpace(req.RoleName)
	hasRole := roleName != ""
	hasAction := req.Action != nil
	if hasRole == hasAction {
		return apierr.BadRequest("exactly one of roleName or action must be specified")
	}

	k8sSubjects, outSubjects, err := validateAccessSubjects(req.Subjects)
	if err != nil {
		return err
	}

	if hasRole {
		if !isBuiltInRole(roleName) {
			return apierr.BadRequest(fmt.Sprintf("roleName must be one of %s", strings.Join(moonrakev1alpha1.AccessRoles, ", ")))
		}
		name, err := resolveBindingName(req.Name, generateRoleBindingName(roleName))
		if err != nil {
			return err
		}
		uc, err := h.userClient(r)
		if err != nil {
			return err
		}
		rb := &rbacv1.RoleBinding{
			ObjectMeta: metav1.ObjectMeta{
				Name:      name,
				Namespace: ns,
			},
			RoleRef: rbacv1.RoleRef{
				APIGroup: rbacv1.GroupName,
				Kind:     "ClusterRole",
				Name:     roleName,
			},
			Subjects: k8sSubjects,
		}
		if err := uc.Client.Create(r.Context(), rb); err != nil {
			return apierr.FromUserKube(err)
		}
		httpx.WriteJSON(w, http.StatusCreated, AccessBinding{
			Name:        rb.Name,
			Scope:       accessScope,
			Environment: envName,
			RoleKind:    "ClusterRole",
			RoleName:    roleName,
			Subjects:    outSubjects,
			Propagated:  false,
		})
		return nil
	}

	plugin := strings.TrimSpace(req.Action.Plugin)
	action := strings.TrimSpace(req.Action.Action)
	if errs := validation.IsDNS1035Label(plugin); len(errs) > 0 {
		return apierr.BadRequest("invalid action plugin name: " + strings.Join(errs, "; "))
	}
	if errs := validation.IsDNS1035Label(action); len(errs) > 0 {
		return apierr.BadRequest("invalid action name: " + strings.Join(errs, "; "))
	}
	name, err := resolveBindingName(req.Name, generateActionGrantName(plugin, action))
	if err != nil {
		return err
	}
	uc, err := h.userClient(r)
	if err != nil {
		return err
	}

	role := &rbacv1.Role{
		ObjectMeta: metav1.ObjectMeta{
			Name:      name,
			Namespace: ns,
			Labels: map[string]string{
				moonrakev1alpha1.LabelActionGrant: "true",
			},
		},
		Rules: []rbacv1.PolicyRule{
			{
				APIGroups: []string{moonrakev1alpha1.GroupVersion.Group},
				Resources: []string{fmt.Sprintf("%s%s.%s", actionGrantResourcePrefix, plugin, action)},
				Verbs:     []string{"execute"},
			},
		},
	}
	if err := uc.Client.Create(r.Context(), role); err != nil {
		return apierr.FromUserKube(err)
	}

	rb := &rbacv1.RoleBinding{
		ObjectMeta: metav1.ObjectMeta{
			Name:      name,
			Namespace: ns,
			Labels: map[string]string{
				moonrakev1alpha1.LabelActionGrant: "true",
			},
		},
		RoleRef: rbacv1.RoleRef{
			APIGroup: rbacv1.GroupName,
			Kind:     "Role",
			Name:     role.Name,
		},
		Subjects: k8sSubjects,
	}
	if err := uc.Client.Create(r.Context(), rb); err != nil {
		// Best-effort cleanup of the just-created backing Role.
		_ = uc.Client.Delete(r.Context(), role)
		return apierr.FromUserKube(err)
	}

	httpx.WriteJSON(w, http.StatusCreated, AccessBinding{
		Name:        rb.Name,
		Scope:       accessScope,
		Environment: envName,
		RoleKind:    "Role",
		RoleName:    role.Name,
		Action:      &ActionGrant{Plugin: plugin, Action: action},
		Subjects:    outSubjects,
		Propagated:  false,
	})
	return nil
}

func (h *Handler) deleteNamespacedAccess(w http.ResponseWriter, r *http.Request, ns string) error {
	name := r.PathValue("name")
	uc, err := h.userClient(r)
	if err != nil {
		return err
	}
	var rb rbacv1.RoleBinding
	if err := uc.Client.Get(r.Context(), client.ObjectKey{Namespace: ns, Name: name}, &rb); err != nil {
		return apierr.FromUserKube(err)
	}
	if rb.Labels[moonrakev1alpha1.LabelPropagated] == "true" {
		return apierr.BadRequest("Inherited bindings must be removed from the project")
	}

	isClusterRoleBinding := isMoonrakeClusterRoleRef(rb.RoleRef)
	isRoleRef := isRBACRoleRef(rb.RoleRef)
	isActionGrantBinding := isRoleRef && rb.Labels[moonrakev1alpha1.LabelActionGrant] == "true"

	var backingRole *rbacv1.Role
	if isRoleRef {
		var role rbacv1.Role
		err := uc.Client.Get(r.Context(), client.ObjectKey{Namespace: ns, Name: rb.RoleRef.Name}, &role)
		if err == nil {
			if role.Labels[moonrakev1alpha1.LabelActionGrant] == "true" {
				isActionGrantBinding = true
				backingRole = &role
			}
		} else if !k8serrors.IsNotFound(err) {
			return apierr.FromUserKube(err)
		}
	}

	if !isClusterRoleBinding && !isActionGrantBinding {
		return apierr.BadRequest("role binding does not reference a Moonrake role or action grant")
	}

	if err := uc.Client.Delete(r.Context(), &rb); err != nil {
		return apierr.FromUserKube(err)
	}

	if rb.Labels[moonrakev1alpha1.LabelActionGrant] == "true" && backingRole != nil &&
		backingRole.Labels[moonrakev1alpha1.LabelActionGrant] == "true" &&
		backingRole.Labels[moonrakev1alpha1.LabelPropagated] != "true" {
		if err := uc.Client.Delete(r.Context(), backingRole); err != nil && !k8serrors.IsNotFound(err) {
			return apierr.FromUserKube(err)
		}
	}

	httpx.NoContent(w)
	return nil
}

func listNamespaceAccessBindings(ctx context.Context, cl client.Reader, ns, accessScope, envName string) ([]AccessBinding, error) {
	var rbList rbacv1.RoleBindingList
	if err := cl.List(ctx, &rbList, client.InNamespace(ns)); err != nil {
		return nil, err
	}

	needsRoles := false
	for i := range rbList.Items {
		if isRBACRoleRef(rbList.Items[i].RoleRef) {
			needsRoles = true
			break
		}
	}

	actionRoles := make(map[string]*rbacv1.Role)
	if needsRoles {
		var roleList rbacv1.RoleList
		err := cl.List(ctx, &roleList, client.InNamespace(ns), client.MatchingLabels{
			moonrakev1alpha1.LabelActionGrant: "true",
		})
		if err != nil {
			if !k8serrors.IsForbidden(err) {
				return nil, err
			}
		} else {
			for i := range roleList.Items {
				role := &roleList.Items[i]
				actionRoles[role.Name] = role
			}
		}
	}

	out := make([]AccessBinding, 0)
	for i := range rbList.Items {
		rb := &rbList.Items[i]
		propagated := rb.Labels[moonrakev1alpha1.LabelPropagated] == "true"
		propagatedFrom := rb.Annotations[moonrakev1alpha1.AnnotationPropagatedFrom]

		if isMoonrakeClusterRoleRef(rb.RoleRef) {
			out = append(out, AccessBinding{
				Name:           rb.Name,
				Scope:          accessScope,
				Environment:    envName,
				RoleKind:       "ClusterRole",
				RoleName:       rb.RoleRef.Name,
				Subjects:       toAccessSubjects(rb.Subjects),
				Propagated:     propagated,
				PropagatedFrom: propagatedFrom,
			})
			continue
		}

		if isRBACRoleRef(rb.RoleRef) {
			role, ok := actionRoles[rb.RoleRef.Name]
			if !ok {
				continue
			}
			out = append(out, AccessBinding{
				Name:           rb.Name,
				Scope:          accessScope,
				Environment:    envName,
				RoleKind:       "Role",
				RoleName:       rb.RoleRef.Name,
				Action:         parseActionGrantFromRole(role),
				Subjects:       toAccessSubjects(rb.Subjects),
				Propagated:     propagated,
				PropagatedFrom: propagatedFrom,
			})
		}
	}

	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, nil
}

func isBuiltInRole(name string) bool {
	return slices.Contains(moonrakev1alpha1.AccessRoles, name)
}

func isMoonrakeClusterRoleRef(ref rbacv1.RoleRef) bool {
	return ref.Kind == "ClusterRole" &&
		(ref.APIGroup == rbacv1.GroupName || ref.APIGroup == "") &&
		isBuiltInRole(ref.Name)
}

func isRBACRoleRef(ref rbacv1.RoleRef) bool {
	return ref.Kind == "Role" && (ref.APIGroup == rbacv1.GroupName || ref.APIGroup == "")
}

func parseActionGrantFromRole(role *rbacv1.Role) *ActionGrant {
	if role == nil {
		return nil
	}
	for _, rl := range role.Rules {
		if len(rl.NonResourceURLs) > 0 ||
			len(rl.APIGroups) != 1 || rl.APIGroups[0] != moonrakev1alpha1.GroupVersion.Group ||
			len(rl.Verbs) != 1 || rl.Verbs[0] != "execute" {
			continue
		}
		for _, res := range rl.Resources {
			suffix, ok := strings.CutPrefix(res, actionGrantResourcePrefix)
			if !ok || suffix == "" || strings.Contains(suffix, "*") {
				continue
			}
			plugin, action, found := strings.Cut(suffix, ".")
			if found && plugin != "" && action != "" && !strings.Contains(action, ".") {
				return &ActionGrant{Plugin: plugin, Action: action}
			}
		}
	}
	return nil
}

func validateAccessSubjects(subjects []AccessSubject) ([]rbacv1.Subject, []AccessSubject, error) {
	if len(subjects) == 0 {
		return nil, nil, apierr.BadRequest("subjects must contain at least one entry")
	}
	k8sSubjects := make([]rbacv1.Subject, 0, len(subjects))
	outSubjects := make([]AccessSubject, 0, len(subjects))
	for _, s := range subjects {
		if s.Kind != "User" && s.Kind != "Group" {
			return nil, nil, apierr.BadRequest(fmt.Sprintf("subject kind must be \"User\" or \"Group\", got %q", s.Kind))
		}
		name := strings.TrimSpace(s.Name)
		if name == "" {
			return nil, nil, apierr.BadRequest("subject name must not be empty")
		}
		if strings.HasPrefix(strings.ToLower(name), "system:") {
			return nil, nil, apierr.BadRequest(fmt.Sprintf("subject name %q cannot use reserved system: prefix", name))
		}
		k8sSubjects = append(k8sSubjects, rbacv1.Subject{
			Kind:     s.Kind,
			Name:     name,
			APIGroup: rbacv1.GroupName,
		})
		outSubjects = append(outSubjects, AccessSubject{
			Kind: s.Kind,
			Name: name,
		})
	}
	return k8sSubjects, outSubjects, nil
}

func toAccessSubjects(subjects []rbacv1.Subject) []AccessSubject {
	out := make([]AccessSubject, 0, len(subjects))
	for _, s := range subjects {
		out = append(out, AccessSubject{
			Kind: s.Kind,
			Name: s.Name,
		})
	}
	return out
}

func resolveBindingName(requested, fallback string) (string, error) {
	name := strings.TrimSpace(requested)
	if name == "" {
		return fallback, nil
	}
	if errs := validation.IsDNS1123Subdomain(name); len(errs) > 0 {
		return "", apierr.BadRequest("invalid binding name: " + strings.Join(errs, "; "))
	}
	return name, nil
}

func generateRoleBindingName(roleName string) string {
	short := strings.TrimPrefix(roleName, "moonrake-")
	return fmt.Sprintf("moonrake-%s-%s", short, uuid.NewString()[:8])
}

func generateActionGrantName(plugin, action string) string {
	return fmt.Sprintf("moonrake-action-%s-%s-%s", plugin, action, uuid.NewString()[:8])
}
