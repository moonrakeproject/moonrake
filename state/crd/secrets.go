package crd

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"regexp"
	"slices"
	"sort"
	"strings"
	"time"

	corev1 "k8s.io/api/core/v1"
	k8serrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"sigs.k8s.io/controller-runtime/pkg/client"

	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/packages/core/seal"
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

var validSecretKeyRe = regexp.MustCompile(`^[A-Za-z0-9_.-]{1,253}$`)

type secretStore struct {
	store *Store
}

var (
	_ driver.SecretStore       = (*secretStore)(nil)
	_ driver.SealedSecretStore = (*secretStore)(nil)
)

type systemSecretStore struct {
	store *Store
}

var _ driver.SystemSecretStore = (*systemSecretStore)(nil)

func (s *secretStore) bucketObjectKey(scope driver.SecretScope) (client.ObjectKey, map[string]string, error) {
	if err := scope.Validate(); err != nil {
		return client.ObjectKey{}, nil, err
	}
	labels := map[string]string{
		v1alpha1.LabelSecretBucket: "true",
		v1alpha1.LabelSecretScope:  string(scope.Level),
		v1alpha1.LabelSecretStore:  scope.EffectiveStore(),
	}
	switch scope.Level {
	case driver.ScopeProject:
		labels[v1alpha1.LabelProject] = scope.Project
		return client.ObjectKey{
			Namespace: scope.Project,
			Name:      v1alpha1.ProjectSealedSecretsConfigMap,
		}, labels, nil
	case driver.ScopeEnvironment:
		labels[v1alpha1.LabelProject] = scope.Project
		labels[v1alpha1.LabelEnvironment] = scope.Environment
		return client.ObjectKey{
			Namespace: v1alpha1.EnvironmentNamespace(scope.Project, scope.Environment),
			Name:      v1alpha1.EnvironmentSealedSecretsConfigMap,
		}, labels, nil
	case driver.ScopeInstance:
		labels[v1alpha1.LabelProject] = scope.Project
		labels[v1alpha1.LabelEnvironment] = scope.Environment
		labels[v1alpha1.LabelInstance] = scope.Instance
		return client.ObjectKey{
			Namespace: v1alpha1.EnvironmentNamespace(scope.Project, scope.Environment),
			Name:      v1alpha1.InstanceSealedSecretsConfigMap(scope.Instance),
		}, labels, nil
	case driver.ScopeStore:
		return client.ObjectKey{
			Namespace: s.store.operatorNS,
			Name:      v1alpha1.StoreSealedSecretsConfigMap(scope.Store),
		}, labels, nil
	default:
		return client.ObjectKey{}, nil, fmt.Errorf("%w: unsupported secret scope %q", driver.ErrInvalid, scope.Level)
	}
}

func validateSecretKeyName(key string) error {
	if !validSecretKeyRe.MatchString(key) {
		return fmt.Errorf("%w: invalid secret key %q", driver.ErrInvalid, key)
	}
	return nil
}

func readKeyMeta(annotations map[string]string) map[string]time.Time {
	out := map[string]time.Time{}
	raw := annotations[v1alpha1.AnnotationSecretKeyMeta]
	if raw == "" {
		return out
	}
	var encoded map[string]string
	if err := json.Unmarshal([]byte(raw), &encoded); err != nil {
		return out
	}
	for k, ts := range encoded {
		if t, err := time.Parse(time.RFC3339, ts); err == nil {
			out[k] = t
		}
	}
	return out
}

func writeKeyMeta(meta map[string]time.Time) string {
	encoded := make(map[string]string, len(meta))
	for k, t := range meta {
		if !t.IsZero() {
			encoded[k] = t.UTC().Format(time.RFC3339)
		}
	}
	b, _ := json.Marshal(encoded)
	return string(b)
}

func (s *secretStore) Capabilities(_ context.Context, scope driver.SecretScope) (driver.SecretStoreCapabilities, error) {
	if err := scope.Validate(); err != nil {
		return driver.SecretStoreCapabilities{}, err
	}
	return driver.SecretStoreCapabilities{
		Writable:      true,
		ClientSealing: true,
		ExternalPaths: false,
	}, nil
}

// GetPublicKey loads the active sealing public key published by the operator in
// OperatorNamespace/moonrake-secret-sealing-pub.
func (s *secretStore) GetPublicKey(ctx context.Context, scope driver.SecretScope) (spec.SealingKey, error) {
	if scope.Level != "" {
		if err := scope.Validate(); err != nil {
			return spec.SealingKey{}, err
		}
	}
	var cm corev1.ConfigMap
	key := client.ObjectKey{Namespace: s.store.operatorNS, Name: v1alpha1.SealingPublicKeyConfigMap}
	if err := s.store.discovery.Get(ctx, key, &cm); err != nil {
		return spec.SealingKey{}, MapError(err)
	}
	pub, err := seal.ParsePublicKey(cm.Data["keyId"], cm.Data["algorithm"], cm.Data["publicKey"])
	if err != nil {
		return spec.SealingKey{}, fmt.Errorf("invalid sealing public key configmap: %w", err)
	}
	return spec.SealingKey{
		KeyID:     pub.KeyID,
		Algorithm: pub.Algorithm,
		PublicKey: pub.EncodeBase64(),
	}, nil
}

// ListKeys lists secret key names and updated timestamps for scope without ever
// reading plaintext values or Kubernetes v1/Secrets.
func (s *secretStore) ListKeys(ctx context.Context, scope driver.SecretScope) ([]spec.SecretKeyMeta, error) {
	objKey, _, err := s.bucketObjectKey(scope)
	if err != nil {
		return nil, err
	}
	cl, err := s.store.userClient(ctx)
	if err != nil {
		return nil, err
	}
	var cm corev1.ConfigMap
	if err := cl.Get(ctx, objKey, &cm); err != nil {
		if k8serrors.IsNotFound(err) {
			return []spec.SecretKeyMeta{}, nil
		}
		return nil, MapError(err)
	}
	meta := readKeyMeta(cm.Annotations)
	out := make([]spec.SecretKeyMeta, 0, len(cm.Data))
	for k := range cm.Data {
		updated := meta[k]
		if updated.IsZero() {
			updated = cm.CreationTimestamp.Time
		}
		out = append(out, spec.SecretKeyMeta{
			Key:       k,
			UpdatedAt: updated,
		})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Key < out[j].Key })
	return out, nil
}

// SetSealedKeys stores pre-sealed v1 ciphertexts directly into the scope's
// sealed ConfigMap without ever handling plaintext values.
func (s *secretStore) SetSealedKeys(ctx context.Context, scope driver.SecretScope, sealed map[string]string) error {
	if len(sealed) == 0 {
		return fmt.Errorf("%w: at least one secret key is required", driver.ErrInvalid)
	}
	objKey, labels, err := s.bucketObjectKey(scope)
	if err != nil {
		return err
	}
	pub, err := s.GetPublicKey(ctx, scope)
	if err != nil {
		return err
	}
	for k, ct := range sealed {
		if err := validateSecretKeyName(k); err != nil {
			return err
		}
		env, err := seal.ParseEnvelope(ct)
		if err != nil {
			return fmt.Errorf("%w: key %q: %v", driver.ErrInvalid, k, err)
		}
		if env.KeyID != pub.KeyID {
			return fmt.Errorf("%w: key %q sealed with stale keyId %q (active %q)", driver.ErrConflict, k, env.KeyID, pub.KeyID)
		}
	}

	cl, err := s.store.userClient(ctx)
	if err != nil {
		return err
	}
	now := time.Now().UTC()

	var existing corev1.ConfigMap
	err = cl.Get(ctx, objKey, &existing)
	switch {
	case err == nil:
		if existing.Data == nil {
			existing.Data = map[string]string{}
		}
		if existing.Labels == nil {
			existing.Labels = map[string]string{}
		}
		maps.Copy(existing.Labels, labels)
		meta := readKeyMeta(existing.Annotations)
		for k, ct := range sealed {
			existing.Data[k] = ct
			meta[k] = now
		}
		if existing.Annotations == nil {
			existing.Annotations = map[string]string{}
		}
		existing.Annotations[v1alpha1.AnnotationSecretKeyMeta] = writeKeyMeta(meta)
		if err := cl.Update(ctx, &existing); err != nil {
			return MapError(err)
		}
		return nil

	case k8serrors.IsNotFound(err):
		data := make(map[string]string, len(sealed))
		meta := make(map[string]time.Time, len(sealed))
		for k, ct := range sealed {
			data[k] = ct
			meta[k] = now
		}
		cm := &corev1.ConfigMap{
			ObjectMeta: metav1.ObjectMeta{
				Name:      objKey.Name,
				Namespace: objKey.Namespace,
				Labels:    labels,
				Annotations: map[string]string{
					v1alpha1.AnnotationSecretKeyMeta: writeKeyMeta(meta),
				},
			},
			Data: data,
		}
		if err := cl.Create(ctx, cm); err != nil {
			return MapError(err)
		}
		return nil

	default:
		return MapError(err)
	}
}

// SetKeys seals plaintext values using the operator's active public key with
// canonical scope+key AAD and writes the resulting ciphertexts via SetSealedKeys.
func (s *secretStore) SetKeys(ctx context.Context, scope driver.SecretScope, values map[string]string) error {
	if len(values) == 0 {
		return fmt.Errorf("%w: at least one secret key is required", driver.ErrInvalid)
	}
	if err := scope.Validate(); err != nil {
		return err
	}
	sealingKey, err := s.GetPublicKey(ctx, scope)
	if err != nil {
		return err
	}
	pub, err := seal.ParsePublicKey(sealingKey.KeyID, sealingKey.Algorithm, sealingKey.PublicKey)
	if err != nil {
		return fmt.Errorf("parse sealing public key: %w", err)
	}
	sealed := make(map[string]string, len(values))
	for k, v := range values {
		if err := validateSecretKeyName(k); err != nil {
			return err
		}
		ct, err := seal.Seal(pub, scope.AAD(k), []byte(v))
		if err != nil {
			return fmt.Errorf("seal key %q: %w", k, err)
		}
		sealed[k] = ct
	}
	return s.SetSealedKeys(ctx, scope, sealed)
}

// DeleteKeys removes keys from the scope's sealed ConfigMap (and deletes the
// ConfigMap once empty so the operator cleans up the unsealed Secret).
func (s *secretStore) DeleteKeys(ctx context.Context, scope driver.SecretScope, keys []string) error {
	if len(keys) == 0 {
		return nil
	}
	objKey, _, err := s.bucketObjectKey(scope)
	if err != nil {
		return err
	}
	for _, k := range keys {
		if err := validateSecretKeyName(k); err != nil {
			return err
		}
	}
	cl, err := s.store.userClient(ctx)
	if err != nil {
		return err
	}
	var existing corev1.ConfigMap
	if err := cl.Get(ctx, objKey, &existing); err != nil {
		if k8serrors.IsNotFound(err) {
			return nil
		}
		return MapError(err)
	}
	meta := readKeyMeta(existing.Annotations)
	changed := false
	for _, k := range keys {
		if _, ok := existing.Data[k]; ok {
			delete(existing.Data, k)
			changed = true
		}
		delete(meta, k)
	}
	if !changed {
		return nil
	}
	if len(existing.Data) == 0 {
		if err := cl.Delete(ctx, &existing); err != nil && !k8serrors.IsNotFound(err) {
			return MapError(err)
		}
		return nil
	}
	if existing.Annotations == nil {
		existing.Annotations = map[string]string{}
	}
	existing.Annotations[v1alpha1.AnnotationSecretKeyMeta] = writeKeyMeta(meta)
	return MapError(cl.Update(ctx, &existing))
}

// ─── SystemSecretStore (internal platform secrets only) ─────────────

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

// GetComponentOutputs reads ONLY the operator-managed <component>-outputs Secret
// in <project>-<env> (verified by app.kubernetes.io/managed-by=moonrake-operator).
// Missing or non-operator-managed Secrets return (nil, nil) so arbitrary user
// Secrets are never exposed.
func (s *systemSecretStore) GetComponentOutputs(ctx context.Context, project, env, component string) (map[string][]byte, error) {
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
func (s *systemSecretStore) GetPluginToken(ctx context.Context, plugin string) (string, error) {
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

// GetWebhookSecret reads ref.Key from the project-scoped webhook Secret (either
// explicit ref.Name or the project's unsealed moonrake-project-secrets Secret).
func (s *systemSecretStore) GetWebhookSecret(ctx context.Context, project string, ref spec.SecretKeyRef) ([]byte, error) {
	if project == "" || ref.Key == "" {
		return nil, fmt.Errorf("%w: project and key are required", driver.ErrInvalid)
	}
	secretName := ref.Name
	if secretName == "" {
		secretName = v1alpha1.ProjectSecretsSecret
	}
	var sec corev1.Secret
	key := client.ObjectKey{Namespace: project, Name: secretName}
	if err := s.store.discovery.Get(ctx, key, &sec); err != nil {
		return nil, MapError(err)
	}
	val, ok := sec.Data[ref.Key]
	if !ok || len(val) == 0 {
		return nil, driver.ErrNotFound
	}
	return slices.Clone(val), nil
}

// LoadOrCreateSystemSecret loads a system Secret in OperatorNamespace, creating
// it with generate() on first startup and safely handling multi-replica races.
func (s *systemSecretStore) LoadOrCreateSystemSecret(ctx context.Context, name string, generate func() (map[string][]byte, error)) (map[string][]byte, error) {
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
