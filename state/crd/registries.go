package crd

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"slices"
	"sort"
	"strings"

	corev1 "k8s.io/api/core/v1"
	k8serrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"sigs.k8s.io/controller-runtime/pkg/client"

	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
	v1alpha1 "github.com/moonrakeproject/moonrake/state/crd/api/v1alpha1"
)

type registryStore struct {
	store *Store
}

var _ driver.RegistryStore = (*registryStore)(nil)

type dockerConfig struct {
	Auths map[string]dockerAuthEntry `json:"auths"`
}

type dockerAuthEntry struct {
	Username string `json:"username,omitempty"`
	Password string `json:"password,omitempty"`
	Auth     string `json:"auth,omitempty"`
}

func (r *registryStore) GetCluster(ctx context.Context, name string) (spec.Registry, error) {
	return r.get(ctx, r.store.operatorNS, spec.RegistryScopeCluster, "", name)
}

func (r *registryStore) ListCluster(ctx context.Context) ([]spec.Registry, error) {
	return r.list(ctx, r.store.operatorNS, spec.RegistryScopeCluster, "")
}

func (r *registryStore) UpsertCluster(ctx context.Context, reg spec.Registry) (spec.Registry, error) {
	return r.upsert(ctx, r.store.operatorNS, spec.RegistryScopeCluster, "", reg)
}

func (r *registryStore) DeleteCluster(ctx context.Context, name string) error {
	return r.del(ctx, r.store.operatorNS, name)
}

func (r *registryStore) requireProject(project string) error {
	if strings.TrimSpace(project) == "" {
		return fmt.Errorf("%w: project is required", driver.ErrInvalid)
	}
	return nil
}

func isOperatorManagedRegistrySecret(sec *corev1.Secret) bool {
	return sec.Labels[v1alpha1.LabelManagedBy] == v1alpha1.ManagedByValue
}

func (r *registryStore) GetProject(ctx context.Context, project, name string) (spec.Registry, error) {
	if err := r.requireProject(project); err != nil {
		return spec.Registry{}, err
	}
	return r.get(ctx, project, spec.RegistryScopeProject, project, name)
}

func (r *registryStore) ListProject(ctx context.Context, project string) ([]spec.Registry, error) {
	if err := r.requireProject(project); err != nil {
		return nil, err
	}
	return r.list(ctx, project, spec.RegistryScopeProject, project)
}

func (r *registryStore) UpsertProject(ctx context.Context, project string, reg spec.Registry) (spec.Registry, error) {
	if err := r.requireProject(project); err != nil {
		return spec.Registry{}, err
	}
	return r.upsert(ctx, project, spec.RegistryScopeProject, project, reg)
}

func (r *registryStore) DeleteProject(ctx context.Context, project, name string) error {
	if err := r.requireProject(project); err != nil {
		return err
	}
	return r.del(ctx, project, name)
}

func (r *registryStore) get(ctx context.Context, namespace string, scope spec.RegistryScope, project, name string) (spec.Registry, error) {
	cl, err := r.store.userClient(ctx)
	if err != nil {
		return spec.Registry{}, err
	}
	var sec corev1.Secret
	if err := cl.Get(ctx, client.ObjectKey{Namespace: namespace, Name: name}, &sec); err != nil {
		return spec.Registry{}, MapError(err)
	}
	if sec.Type != corev1.SecretTypeDockerConfigJson || isOperatorManagedRegistrySecret(&sec) {
		return spec.Registry{}, fmt.Errorf("%w: registry secret %q not found", driver.ErrNotFound, name)
	}
	return registryFromSecret(&sec, scope, project), nil
}

func (r *registryStore) list(ctx context.Context, namespace string, scope spec.RegistryScope, project string) ([]spec.Registry, error) {
	cl, err := r.store.userClient(ctx)
	if err != nil {
		return nil, err
	}
	var list corev1.SecretList
	if err := cl.List(ctx, &list, client.InNamespace(namespace)); err != nil {
		return nil, MapError(err)
	}
	out := make([]spec.Registry, 0, len(list.Items))
	for i := range list.Items {
		sec := &list.Items[i]
		if sec.Type != corev1.SecretTypeDockerConfigJson || isOperatorManagedRegistrySecret(sec) {
			continue
		}
		out = append(out, registryFromSecret(sec, scope, project))
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, nil
}

func (r *registryStore) upsert(ctx context.Context, namespace string, scope spec.RegistryScope, project string, reg spec.Registry) (spec.Registry, error) {
	name := strings.TrimSpace(strings.ToLower(reg.Name))
	if name == "" {
		return spec.Registry{}, fmt.Errorf("%w: registry name is required", driver.ErrInvalid)
	}
	if scope == spec.RegistryScopeProject && len(reg.AllowedProjects) > 0 {
		return spec.Registry{}, fmt.Errorf("%w: allowedProjects applies to cluster registries only", driver.ErrInvalid)
	}

	rawCfg := slices.Clone(reg.DockerConfigJSON)
	if len(rawCfg) == 0 {
		server := strings.TrimSpace(reg.Server)
		username := strings.TrimSpace(reg.Username)
		if server == "" || username == "" || reg.Password == "" {
			return spec.Registry{}, fmt.Errorf("%w: server, username, and password are required", driver.ErrInvalid)
		}
		var err error
		rawCfg, err = json.Marshal(dockerConfig{
			Auths: map[string]dockerAuthEntry{
				server: {
					Username: username,
					Password: reg.Password,
					Auth:     base64.StdEncoding.EncodeToString([]byte(username + ":" + reg.Password)),
				},
			},
		})
		if err != nil {
			return spec.Registry{}, err
		}
	}

	annotations := map[string]string{}
	if scope == spec.RegistryScopeCluster && len(reg.AllowedProjects) > 0 {
		annotations[v1alpha1.AnnotationAllowedProjects] = strings.Join(reg.AllowedProjects, ",")
	}

	cl, err := r.store.userClient(ctx)
	if err != nil {
		return spec.Registry{}, err
	}

	var existing corev1.Secret
	err = cl.Get(ctx, client.ObjectKey{Namespace: namespace, Name: name}, &existing)
	if err == nil {
		if existing.Type != corev1.SecretTypeDockerConfigJson {
			return spec.Registry{}, fmt.Errorf("%w: secret %q already exists with a different type", driver.ErrConflict, name)
		}
		if isOperatorManagedRegistrySecret(&existing) {
			return spec.Registry{}, fmt.Errorf("%w: cannot modify operator-managed registry secret %q", driver.ErrForbidden, name)
		}
		if existing.Labels == nil {
			existing.Labels = map[string]string{}
		}
		existing.Labels[LabelSecretType] = SecretTypeRegistry
		if existing.Annotations == nil {
			existing.Annotations = map[string]string{}
		}
		delete(existing.Annotations, v1alpha1.AnnotationAllowedProjects)
		for k, v := range annotations {
			existing.Annotations[k] = v
		}
		existing.Data = map[string][]byte{corev1.DockerConfigJsonKey: rawCfg}
		if err := cl.Update(ctx, &existing); err != nil {
			return spec.Registry{}, MapError(err)
		}
		return registryFromSecret(&existing, scope, project), nil
	}
	if !k8serrors.IsNotFound(err) {
		return spec.Registry{}, MapError(err)
	}

	sec := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{
			Name:        name,
			Namespace:   namespace,
			Labels:      map[string]string{LabelSecretType: SecretTypeRegistry},
			Annotations: annotations,
		},
		Type: corev1.SecretTypeDockerConfigJson,
		Data: map[string][]byte{corev1.DockerConfigJsonKey: rawCfg},
	}
	if err := cl.Create(ctx, sec); err != nil {
		return spec.Registry{}, MapError(err)
	}
	return registryFromSecret(sec, scope, project), nil
}

func (r *registryStore) del(ctx context.Context, namespace, name string) error {
	cl, err := r.store.userClient(ctx)
	if err != nil {
		return err
	}
	var existing corev1.Secret
	if err := cl.Get(ctx, client.ObjectKey{Namespace: namespace, Name: name}, &existing); err != nil {
		return MapError(err)
	}
	if existing.Type != corev1.SecretTypeDockerConfigJson {
		return fmt.Errorf("%w: registry secret %q not found", driver.ErrNotFound, name)
	}
	if isOperatorManagedRegistrySecret(&existing) {
		return fmt.Errorf("%w: cannot delete operator-managed registry secret %q", driver.ErrForbidden, name)
	}
	return MapError(cl.Delete(ctx, &existing))
}

func registryFromSecret(sec *corev1.Secret, scope spec.RegistryScope, project string) spec.Registry {
	raw := sec.Data[corev1.DockerConfigJsonKey]
	server, username := parseDockerConfig(raw)
	reg := spec.Registry{
		Name:             sec.Name,
		Scope:            scope,
		Project:          project,
		Server:           server,
		Username:         username,
		DockerConfigJSON: slices.Clone(raw),
		CreatedAt:        sec.CreationTimestamp.Time,
	}
	if allowed := sec.Annotations[v1alpha1.AnnotationAllowedProjects]; allowed != "" && strings.TrimSpace(allowed) != "*" {
		for p := range strings.SplitSeq(allowed, ",") {
			if p = strings.TrimSpace(p); p != "" {
				reg.AllowedProjects = append(reg.AllowedProjects, p)
			}
		}
	}
	return reg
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
