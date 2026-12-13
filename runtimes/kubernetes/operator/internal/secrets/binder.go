// Package secrets manages the operator's sealing key ring and pluggable
// runtime secret binders for Kubernetes workloads.
package secrets

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"slices"
	"sort"
	"strings"
	"time"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	corev1ac "k8s.io/client-go/applyconfigurations/core/v1"
	"sigs.k8s.io/controller-runtime/pkg/client"

	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
	v1alpha1 "github.com/moonrakeproject/moonrake/state/crd/api/v1alpha1"
)

const (
	// ProviderKubernetes is the built-in sealed Kubernetes vault provider.
	ProviderKubernetes = "kubernetes"
)

var (
	// ErrKeyNotFound indicates a referenced secret key does not exist in any allowed scope.
	ErrKeyNotFound = errors.New("secret key not found")
	// ErrAccessDenied indicates a pinned store or scope is not allowed for this target.
	ErrAccessDenied = errors.New("secret access denied")
	// ErrAmbiguousKey indicates multiple matching shared stores define the same unpinned key.
	ErrAmbiguousKey = errors.New("ambiguous secret key across multiple stores")
)

// Binding is one resolved secret key after override precedence has picked the
// winning scope using key presence metadata only.
type Binding struct {
	EnvName   string             // container env var name (empty if file-mounted only)
	MountPath string             // optional: future file/CSI mount path
	Name      string             // optional: external / plugin Kubernetes Secret name or external path
	Key       string             // key within the scope or named Secret
	Scope     driver.SecretScope // winning scope (empty when Name addresses an external/plugin Secret)
}

// Target identifies the workload an InstanceReconciler is binding secrets for.
type Target struct {
	Namespace   string
	Project     string
	Environment string
	Instance    string
	OwnerRef    metav1.OwnerReference
}

// PodAttachment holds native Kubernetes Pod pieces returned by a Binder for
// InstanceReconciler to merge onto the workload without hardcoding provider logic.
type PodAttachment struct {
	Env                       []*corev1ac.EnvVarApplyConfiguration
	CoreEnv                   []corev1.EnvVar
	Volumes                   []*corev1ac.VolumeApplyConfiguration
	VolumeMounts              []*corev1ac.VolumeMountApplyConfiguration
	InitContainers            []*corev1ac.ContainerApplyConfiguration
	PodAnnotations            map[string]string
	ServiceAccountAnnotations map[string]string
	RequeueAfter              time.Duration
}

// Binder wires resolved secret bindings for one secret store provider into a
// Kubernetes Pod using that provider's native mechanism.
type Binder interface {
	Provider() string
	Bind(ctx context.Context, store spec.SecretStoreConfig, target Target, bindings []Binding) (PodAttachment, error)
	Cleanup(ctx context.Context, store spec.SecretStoreConfig, target Target) error
}

// KubernetesBinder implements Binder for the built-in sealed Kubernetes vault.
// It emits plain native env[].valueFrom.secretKeyRef entries pointing directly
// at the winning scope Secret (zero per-instance secret materialization) and
// hashes only the bound keys into moonrake.io/secrets-hash for targeted rollouts.
type KubernetesBinder struct {
	Client client.Reader
}

var _ Binder = (*KubernetesBinder)(nil)

// Provider returns the provider identifier ("kubernetes") for this binder.
func (b *KubernetesBinder) Provider() string { return ProviderKubernetes }

// DefaultStoreConfig returns the SecretStoreConfig for the built-in K8s vault.
func DefaultStoreConfig() spec.SecretStoreConfig {
	return spec.SecretStoreConfig{
		Name:     driver.DefaultSecretStoreName,
		Provider: ProviderKubernetes,
		Writable: true,
	}
}

// SecretNameForScope returns the in-namespace Kubernetes Secret name holding
// unsealed keys for scope in an environment namespace.
func SecretNameForScope(scope driver.SecretScope) (string, error) {
	switch scope.Level {
	case driver.ScopeInstance:
		return v1alpha1.InstanceSecretsSecret(scope.Instance), nil
	case driver.ScopeEnvironment:
		return v1alpha1.EnvironmentSecretsSecret, nil
	case driver.ScopeProject:
		return v1alpha1.ProjectSecretsSecret, nil
	case driver.ScopeStore:
		return v1alpha1.StoreSecretsSecret(scope.Store), nil
	default:
		return "", fmt.Errorf("unsupported secret scope level %q", scope.Level)
	}
}

// ResolveBindings resolves every secretRef in envVars plus auto-injected
// Instance-scoped private secrets using key presence only
// (Instance > Env > Project > Matching Shared Stores).
// External/plugin refs with ref.Name != "" are passed through unchanged.
func ResolveBindings(
	ctx context.Context,
	reader client.Reader,
	target Target,
	envVars []v1alpha1.EnvVar,
	sharedStores ...string,
) ([]Binding, error) {
	instSecretName := v1alpha1.InstanceSecretsSecret(target.Instance)
	instKeys, err := listSecretKeys(ctx, reader, target.Namespace, instSecretName)
	if err != nil {
		return nil, err
	}
	envKeys, err := listSecretKeys(ctx, reader, target.Namespace, v1alpha1.EnvironmentSecretsSecret)
	if err != nil {
		return nil, err
	}
	projKeys, err := listSecretKeys(ctx, reader, target.Namespace, v1alpha1.ProjectSecretsSecret)
	if err != nil {
		return nil, err
	}

	sortedStores := slices.Clone(sharedStores)
	sort.Strings(sortedStores)
	sortedStores = slices.Compact(sortedStores)
	storeKeys := make(map[string]map[string]struct{}, len(sortedStores))
	for _, storeName := range sortedStores {
		if storeName == "" || storeName == driver.DefaultSecretStoreName {
			continue
		}
		keys, err := listSecretKeys(ctx, reader, target.Namespace, v1alpha1.StoreSecretsSecret(storeName))
		if err != nil {
			return nil, err
		}
		storeKeys[storeName] = keys
	}

	instScope := driver.InstanceSecretScope(target.Project, target.Environment, target.Instance)
	envScope := driver.EnvSecretScope(target.Project, target.Environment)
	projScope := driver.ProjectSecretScope(target.Project)

	declaredEnvNames := make(map[string]struct{}, len(envVars))
	bindings := make([]Binding, 0, len(envVars)+len(instKeys))

	for _, ev := range envVars {
		declaredEnvNames[ev.Name] = struct{}{}
		if ev.ValueFrom == nil || ev.ValueFrom.SecretRef == nil {
			continue
		}
		ref := ev.ValueFrom.SecretRef
		// External / plugin-managed K8s Secret (e.g. <component>-outputs) passes through directly.
		if ref.Name != "" {
			bindings = append(bindings, Binding{
				EnvName: ev.Name,
				Name:    ref.Name,
				Key:     ref.Key,
			})
			continue
		}

		var winner driver.SecretScope
		var found bool

		// Explicit shared store pin.
		if ref.Store != "" && ref.Store != driver.DefaultSecretStoreName {
			keys, allowed := storeKeys[ref.Store]
			if !allowed {
				return nil, fmt.Errorf("%w: secret store %q is not accessible to %s/%s for %s", ErrAccessDenied, ref.Store, target.Project, target.Environment, ev.Name)
			}
			if ref.Scope != "" && driver.ScopeLevel(ref.Scope) != driver.ScopeStore {
				return nil, fmt.Errorf("%w: secret store %q cannot be combined with scope %q for %s", ErrAccessDenied, ref.Store, ref.Scope, ev.Name)
			}
			if hasKey(keys, ref.Key) {
				winner, found = driver.StoreSecretScope(ref.Store), true
			}
		} else {
			switch driver.ScopeLevel(ref.Scope) {
			case "":
				// Cascade: Instance -> Environment -> Project -> Matching Shared Stores.
				switch {
				case hasKey(instKeys, ref.Key):
					winner, found = instScope, true
				case hasKey(envKeys, ref.Key):
					winner, found = envScope, true
				case hasKey(projKeys, ref.Key):
					winner, found = projScope, true
				default:
					var matched []string
					for _, storeName := range sortedStores {
						if hasKey(storeKeys[storeName], ref.Key) {
							matched = append(matched, storeName)
						}
					}
					switch len(matched) {
					case 1:
						winner, found = driver.StoreSecretScope(matched[0]), true
					case 0:
					default:
						return nil, fmt.Errorf("%w: key %q is defined in multiple shared secret stores (%s) for %s; override it or pin store",
							ErrAmbiguousKey, ref.Key, strings.Join(matched, ", "), ev.Name)
					}
				}
			case driver.ScopeInstance:
				if hasKey(instKeys, ref.Key) {
					winner, found = instScope, true
				}
			case driver.ScopeEnvironment:
				if hasKey(envKeys, ref.Key) {
					winner, found = envScope, true
				}
			case driver.ScopeProject:
				if hasKey(projKeys, ref.Key) {
					winner, found = projScope, true
				}
			case driver.ScopeStore:
				var matched []string
				for _, storeName := range sortedStores {
					if hasKey(storeKeys[storeName], ref.Key) {
						matched = append(matched, storeName)
					}
				}
				switch len(matched) {
				case 1:
					winner, found = driver.StoreSecretScope(matched[0]), true
				case 0:
					if len(sortedStores) == 0 {
						return nil, fmt.Errorf("%w: no shared secret store is accessible for %s", ErrAccessDenied, ev.Name)
					}
				default:
					return nil, fmt.Errorf("%w: key %q is defined in multiple shared secret stores (%s) for %s; pin store",
						ErrAmbiguousKey, ref.Key, strings.Join(matched, ", "), ev.Name)
				}
			default:
				return nil, fmt.Errorf("%w: unsupported secret scope %q for %s", ErrKeyNotFound, ref.Scope, ev.Name)
			}
		}

		if !found {
			return nil, fmt.Errorf("%w: secret key %q for %s", ErrKeyNotFound, ref.Key, ev.Name)
		}
		bindings = append(bindings, Binding{
			EnvName: ev.Name,
			Key:     ref.Key,
			Scope:   winner,
		})
	}

	// Auto-inject Instance-scoped secrets into this instance only (sorted for determinism).
	// If an env var of the same name was already declared explicitly (e.g. overriding an
	// env/project binding), skip duplicate injection since the explicit entry already exists.
	sortedInstKeys := make([]string, 0, len(instKeys))
	for k := range instKeys {
		sortedInstKeys = append(sortedInstKeys, k)
	}
	sort.Strings(sortedInstKeys)
	for _, k := range sortedInstKeys {
		if _, exists := declaredEnvNames[k]; exists {
			continue
		}
		bindings = append(bindings, Binding{
			EnvName: k,
			Key:     k,
			Scope:   instScope,
		})
	}

	return bindings, nil
}

// Bind builds native secretKeyRef env vars and a targeted SHA-256 secrets hash
// over ONLY the keys referenced by bindings.
func (b *KubernetesBinder) Bind(
	ctx context.Context,
	_ spec.SecretStoreConfig,
	target Target,
	bindings []Binding,
) (PodAttachment, error) {
	if len(bindings) == 0 {
		return PodAttachment{}, nil
	}

	loadedSecrets := map[string]*corev1.Secret{}
	getSecret := func(name string) (*corev1.Secret, error) {
		if s, ok := loadedSecrets[name]; ok {
			return s, nil
		}
		var sec corev1.Secret
		err := b.Client.Get(ctx, client.ObjectKey{Namespace: target.Namespace, Name: name}, &sec)
		if apierrors.IsNotFound(err) {
			loadedSecrets[name] = nil
			return nil, nil
		}
		if err != nil {
			return nil, err
		}
		loadedSecrets[name] = &sec
		return &sec, nil
	}

	att := PodAttachment{
		Env:     make([]*corev1ac.EnvVarApplyConfiguration, 0, len(bindings)),
		CoreEnv: make([]corev1.EnvVar, 0, len(bindings)),
	}

	type hashEntry struct {
		envName    string
		secretName string
		key        string
		value      []byte
	}
	hashEntries := make([]hashEntry, 0, len(bindings))

	for _, bind := range bindings {
		secretName := bind.Name
		if secretName == "" {
			var err error
			secretName, err = SecretNameForScope(bind.Scope)
			if err != nil {
				return PodAttachment{}, err
			}
		}

		att.Env = append(att.Env, corev1ac.EnvVar().
			WithName(bind.EnvName).
			WithValueFrom(corev1ac.EnvVarSource().WithSecretKeyRef(
				corev1ac.SecretKeySelector().WithName(secretName).WithKey(bind.Key))))

		att.CoreEnv = append(att.CoreEnv, corev1.EnvVar{
			Name: bind.EnvName,
			ValueFrom: &corev1.EnvVarSource{
				SecretKeyRef: &corev1.SecretKeySelector{
					LocalObjectReference: corev1.LocalObjectReference{Name: secretName},
					Key:                  bind.Key,
				},
			},
		})

		// Hash scoped vault keys (operator-managed) for targeted rollouts on rotation.
		if bind.Name == "" {
			sec, err := getSecret(secretName)
			if err != nil {
				return PodAttachment{}, err
			}
			var val []byte
			if sec != nil {
				val = sec.Data[bind.Key]
			}
			hashEntries = append(hashEntries, hashEntry{
				envName:    bind.EnvName,
				secretName: secretName,
				key:        bind.Key,
				value:      val,
			})
		}
	}

	if len(hashEntries) > 0 {
		slices.SortFunc(hashEntries, func(a, b hashEntry) int {
			if a.envName != b.envName {
				if a.envName < b.envName {
					return -1
				}
				return 1
			}
			if a.secretName != b.secretName {
				if a.secretName < b.secretName {
					return -1
				}
				return 1
			}
			if a.key < b.key {
				return -1
			}
			if a.key > b.key {
				return 1
			}
			return 0
		})
		h := sha256.New()
		for _, e := range hashEntries {
			h.Write([]byte(e.envName))
			h.Write([]byte{0})
			h.Write([]byte(e.secretName))
			h.Write([]byte{0})
			h.Write([]byte(e.key))
			h.Write([]byte{0})
			h.Write(e.value)
			h.Write([]byte{0})
		}
		att.PodAnnotations = map[string]string{
			v1alpha1.AnnotationSecretsHash: hex.EncodeToString(h.Sum(nil))[:16],
		}
	}

	return att, nil
}

// Cleanup is a no-op for the built-in K8s binder because native secretKeyRef
// creates zero per-instance helper resources.
func (b *KubernetesBinder) Cleanup(_ context.Context, _ spec.SecretStoreConfig, _ Target) error {
	return nil
}

func listSecretKeys(ctx context.Context, reader client.Reader, ns, name string) (map[string]struct{}, error) {
	var sec corev1.Secret
	err := reader.Get(ctx, client.ObjectKey{Namespace: ns, Name: name}, &sec)
	if apierrors.IsNotFound(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	keys := make(map[string]struct{}, len(sec.Data))
	for k := range sec.Data {
		keys[k] = struct{}{}
	}
	return keys, nil
}

func hasKey(m map[string]struct{}, key string) bool {
	if len(m) == 0 {
		return false
	}
	_, ok := m[key]
	return ok
}
