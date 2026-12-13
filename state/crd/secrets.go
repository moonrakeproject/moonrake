package crd

import (
	"context"
	"fmt"
	"maps"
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

const (
	// PluginTokenSecretName is the Secret in moonrake-plugin-<name> holding the
	// shared X-Moonrake-Plugin-Token.
	PluginTokenSecretName = "moonrake-plugin-token"
	// PluginTokenSecretKey is the data key inside PluginTokenSecretName.
	PluginTokenSecretKey = "token"

	managedByUI = "moonrake-ui"
)

type secretStore struct {
	store *Store
}

var _ driver.SecretStore = (*secretStore)(nil)

func (s *secretStore) namespaceFor(project, env string) (string, error) {
	if strings.TrimSpace(project) == "" {
		return "", fmt.Errorf("%w: project is required", driver.ErrInvalid)
	}
	if env != "" {
		return v1alpha1.EnvironmentNamespace(project, env), nil
	}
	return project, nil
}

// isOperatorManagedSecret identifies Secrets users must not view or modify
// through environment/project secret endpoints: the merged variables Secret,
// staged changeset companion Secrets, operator- or UI-managed Secrets (such as
// <instance>-outputs, <instance>-secrets, or UI system secrets), and non-Opaque
// Secrets (such as copied dockerconfigjson pull secrets).
func isOperatorManagedSecret(sec *corev1.Secret) bool {
	if sec.Name == v1alpha1.EnvironmentVariablesSecret || sec.Name == v1alpha1.ChangesetSecretsName {
		return true
	}
	if managedBy := sec.Labels[v1alpha1.LabelManagedBy]; managedBy == v1alpha1.ManagedByValue || managedBy == managedByUI {
		return true
	}
	if sec.Labels[LabelSecretType] == v1alpha1.SecretTypeChangeset {
		return true
	}
	return sec.Type != corev1.SecretTypeOpaque && sec.Type != ""
}

func cloneSecretData(in map[string][]byte) map[string][]byte {
	if len(in) == 0 {
		return nil
	}
	out := make(map[string][]byte, len(in))
	for k, v := range in {
		out[k] = slices.Clone(v)
	}
	return out
}

func secretFromKube(sec *corev1.Secret, project, env string) spec.Secret {
	keys := make([]string, 0, len(sec.Data))
	for k := range sec.Data {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return spec.Secret{
		Name:        sec.Name,
		Project:     project,
		Environment: env,
		Type:        string(sec.Type),
		Keys:        keys,
		Data:        cloneSecretData(sec.Data),
		Annotations: maps.Clone(sec.Annotations),
		CreatedAt:   sec.CreationTimestamp.Time,
	}
}

func (s *secretStore) Get(ctx context.Context, project, env, name string) (spec.Secret, error) {
	ns, err := s.namespaceFor(project, env)
	if err != nil {
		return spec.Secret{}, err
	}
	cl, err := s.store.userClient(ctx)
	if err != nil {
		return spec.Secret{}, err
	}
	var sec corev1.Secret
	if err := cl.Get(ctx, client.ObjectKey{Namespace: ns, Name: name}, &sec); err != nil {
		return spec.Secret{}, MapError(err)
	}
	if isOperatorManagedSecret(&sec) {
		return spec.Secret{}, fmt.Errorf("%w: cannot access operator-managed secret %q", driver.ErrForbidden, name)
	}
	return secretFromKube(&sec, project, env), nil
}

func (s *secretStore) List(ctx context.Context, project, env string) ([]spec.Secret, error) {
	ns, err := s.namespaceFor(project, env)
	if err != nil {
		return nil, err
	}
	cl, err := s.store.userClient(ctx)
	if err != nil {
		return nil, err
	}
	var list corev1.SecretList
	if err := cl.List(ctx, &list, client.InNamespace(ns)); err != nil {
		return nil, MapError(err)
	}
	out := make([]spec.Secret, 0, len(list.Items))
	for i := range list.Items {
		sec := &list.Items[i]
		if isOperatorManagedSecret(sec) {
			continue
		}
		out = append(out, secretFromKube(sec, project, env))
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, nil
}

func (s *secretStore) Upsert(ctx context.Context, secret spec.Secret) (spec.Secret, error) {
	name := strings.TrimSpace(strings.ToLower(secret.Name))
	if name == "" || name == v1alpha1.EnvironmentVariablesSecret || name == v1alpha1.ChangesetSecretsName {
		return spec.Secret{}, fmt.Errorf("%w: invalid secret name %q", driver.ErrInvalid, secret.Name)
	}
	ns, err := s.namespaceFor(secret.Project, secret.Environment)
	if err != nil {
		return spec.Secret{}, err
	}
	cl, err := s.store.userClient(ctx)
	if err != nil {
		return spec.Secret{}, err
	}

	var existing corev1.Secret
	err = cl.Get(ctx, client.ObjectKey{Namespace: ns, Name: name}, &existing)
	if err == nil {
		if isOperatorManagedSecret(&existing) {
			return spec.Secret{}, fmt.Errorf("%w: cannot modify operator-managed secret %q", driver.ErrForbidden, name)
		}
		existing.Data = cloneSecretData(secret.Data)
		if secret.Annotations != nil {
			existing.Annotations = maps.Clone(secret.Annotations)
		}
		if err := cl.Update(ctx, &existing); err != nil {
			return spec.Secret{}, MapError(err)
		}
		return secretFromKube(&existing, secret.Project, secret.Environment), nil
	}
	if !k8serrors.IsNotFound(err) {
		return spec.Secret{}, MapError(err)
	}

	secType := corev1.SecretTypeOpaque
	if secret.Type != "" {
		secType = corev1.SecretType(secret.Type)
	}
	created := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{
			Name:        name,
			Namespace:   ns,
			Annotations: maps.Clone(secret.Annotations),
		},
		Type: secType,
		Data: cloneSecretData(secret.Data),
	}
	if err := cl.Create(ctx, created); err != nil {
		return spec.Secret{}, MapError(err)
	}
	return secretFromKube(created, secret.Project, secret.Environment), nil
}

func (s *secretStore) Delete(ctx context.Context, project, env, name string) error {
	ns, err := s.namespaceFor(project, env)
	if err != nil {
		return err
	}
	cl, err := s.store.userClient(ctx)
	if err != nil {
		return err
	}
	var existing corev1.Secret
	if err := cl.Get(ctx, client.ObjectKey{Namespace: ns, Name: name}, &existing); err != nil {
		return MapError(err)
	}
	if isOperatorManagedSecret(&existing) {
		return fmt.Errorf("%w: cannot delete operator-managed secret %q", driver.ErrForbidden, name)
	}
	return MapError(cl.Delete(ctx, &existing))
}

// GetComponentOutputs reads ONLY the operator-managed <component>-outputs Secret
// in <project>-<env> (verified by app.kubernetes.io/managed-by=moonrake-operator).
// Missing or non-operator-managed Secrets return (nil, nil) so arbitrary user
// Secrets are never exposed.
func (s *secretStore) GetComponentOutputs(ctx context.Context, project, env, component string) (map[string][]byte, error) {
	if project == "" || env == "" || component == "" {
		return nil, nil
	}
	var sec corev1.Secret
	key := client.ObjectKey{
		Namespace: v1alpha1.EnvironmentNamespace(project, env),
		Name:      component + v1alpha1.OutputsSecretSuffix,
	}
	if err := s.store.discovery.Get(ctx, key, &sec); err != nil {
		if k8serrors.IsNotFound(err) {
			return nil, nil
		}
		return nil, MapError(err)
	}
	if sec.Labels[v1alpha1.LabelManagedBy] != v1alpha1.ManagedByValue {
		return nil, nil
	}
	return cloneSecretData(sec.Data), nil
}

// GetPluginToken reads the shared X-Moonrake-Plugin-Token from the
// operator-managed moonrake-plugin-<plugin>/moonrake-plugin-token Secret.
func (s *secretStore) GetPluginToken(ctx context.Context, plugin string) (string, error) {
	if plugin == "" {
		return "", fmt.Errorf("%w: plugin name is required", driver.ErrInvalid)
	}
	var sec corev1.Secret
	key := client.ObjectKey{
		Namespace: v1alpha1.PluginNamespace(plugin),
		Name:      PluginTokenSecretName,
	}
	if err := s.store.discovery.Get(ctx, key, &sec); err != nil {
		return "", MapError(err)
	}
	if sec.Labels[v1alpha1.LabelManagedBy] != v1alpha1.ManagedByValue || sec.Labels[v1alpha1.LabelPlugin] != plugin {
		return "", fmt.Errorf("%w: plugin token secret %s/%s is not operator-managed", driver.ErrNotFound, key.Namespace, key.Name)
	}
	token := strings.TrimSpace(string(sec.Data[PluginTokenSecretKey]))
	if token == "" {
		return "", fmt.Errorf("%w: plugin token secret %s/%s has empty %q key", driver.ErrNotFound, key.Namespace, key.Name, PluginTokenSecretKey)
	}
	return token, nil
}

// LoadOrCreateSystemSecret loads a system Secret in OperatorNamespace, creating
// it with generate() on first startup and safely handling multi-replica races.
func (s *secretStore) LoadOrCreateSystemSecret(ctx context.Context, name string, generate func() (map[string][]byte, error)) (map[string][]byte, error) {
	if name == "" {
		return nil, fmt.Errorf("%w: secret name is required", driver.ErrInvalid)
	}
	if s.store.clientset != nil {
		secrets := s.store.clientset.CoreV1().Secrets(s.store.operatorNS)
		sec, err := secrets.Get(ctx, name, metav1.GetOptions{})
		if k8serrors.IsNotFound(err) {
			data, genErr := generate()
			if genErr != nil {
				return nil, genErr
			}
			sec, err = secrets.Create(ctx, &corev1.Secret{
				ObjectMeta: metav1.ObjectMeta{
					Name:   name,
					Labels: map[string]string{v1alpha1.LabelManagedBy: managedByUI},
				},
				Type: corev1.SecretTypeOpaque,
				Data: cloneSecretData(data),
			}, metav1.CreateOptions{})
			if k8serrors.IsAlreadyExists(err) {
				sec, err = secrets.Get(ctx, name, metav1.GetOptions{})
			}
		}
		if err != nil {
			return nil, MapError(err)
		}
		return cloneSecretData(sec.Data), nil
	}

	// Fallback to controller-runtime discovery client when clientset is nil.
	var sec corev1.Secret
	key := client.ObjectKey{Namespace: s.store.operatorNS, Name: name}
	err := s.store.discovery.Get(ctx, key, &sec)
	if k8serrors.IsNotFound(err) {
		data, genErr := generate()
		if genErr != nil {
			return nil, genErr
		}
		sec = corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{
				Name:      name,
				Namespace: s.store.operatorNS,
				Labels:    map[string]string{v1alpha1.LabelManagedBy: managedByUI},
			},
			Type: corev1.SecretTypeOpaque,
			Data: cloneSecretData(data),
		}
		err = s.store.discovery.Create(ctx, &sec)
		if k8serrors.IsAlreadyExists(err) {
			err = s.store.discovery.Get(ctx, key, &sec)
		}
	}
	if err != nil {
		return nil, MapError(err)
	}
	return cloneSecretData(sec.Data), nil
}
