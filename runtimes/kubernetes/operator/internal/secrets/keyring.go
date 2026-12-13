package secrets

import (
	"context"
	"fmt"
	"strings"
	"sync"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	corev1ac "k8s.io/client-go/applyconfigurations/core/v1"
	"sigs.k8s.io/controller-runtime/pkg/client"

	"github.com/moonrakeproject/moonrake/packages/core/seal"
	v1alpha1 "github.com/moonrakeproject/moonrake/state/crd/api/v1alpha1"
)

const (
	sealingActiveKeyField = "active"
	sealingKeyPrefix      = "key-"
	defaultSealingKeyID   = "k1"
)

// KeyManager loads or bootstraps the operator-owned sealing KeyRing from
// OperatorNamespace/moonrake-secret-sealing-key and publishes the active public
// key to OperatorNamespace/moonrake-secret-sealing-pub.
type KeyManager struct {
	Client            client.Client
	APIReader         client.Reader
	OperatorNamespace string

	mu       sync.Mutex
	cached   *seal.KeyRing
	cachedRV string
}

// Ensure ensures the private key Secret and public key ConfigMap exist in
// OperatorNamespace and returns the active seal.Unsealer. Reloads automatically
// if the sealing key Secret's ResourceVersion changes (supporting live rotation).
func (km *KeyManager) Ensure(ctx context.Context) (seal.Unsealer, error) {
	if km.OperatorNamespace == "" {
		return nil, fmt.Errorf("operator namespace is required for sealing key manager")
	}
	reader := km.APIReader
	if reader == nil {
		reader = km.Client
	}

	var sec corev1.Secret
	secKey := client.ObjectKey{Namespace: km.OperatorNamespace, Name: v1alpha1.SealingKeySecret}
	err := reader.Get(ctx, secKey, &sec)
	if apierrors.IsNotFound(err) {
		kp, genErr := seal.GenerateKeyPair(defaultSealingKeyID)
		if genErr != nil {
			return nil, fmt.Errorf("generate sealing keypair: %w", genErr)
		}
		created := &corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{
				Name:      v1alpha1.SealingKeySecret,
				Namespace: km.OperatorNamespace,
				Labels: map[string]string{
					v1alpha1.LabelManagedBy: v1alpha1.ManagedByValue,
				},
			},
			Type: corev1.SecretTypeOpaque,
			Data: map[string][]byte{
				sealingActiveKeyField:       []byte(kp.KeyID),
				sealingKeyPrefix + kp.KeyID: kp.MarshalPrivateKey(),
			},
		}
		createErr := km.Client.Create(ctx, created)
		switch {
		case apierrors.IsAlreadyExists(createErr):
			if err = reader.Get(ctx, secKey, &sec); err != nil {
				return nil, fmt.Errorf("reload sealing key secret: %w", err)
			}
		case createErr != nil:
			return nil, fmt.Errorf("create sealing key secret: %w", createErr)
		default:
			sec = *created
		}
	} else if err != nil {
		return nil, fmt.Errorf("get sealing key secret: %w", err)
	}

	km.mu.Lock()
	if km.cached != nil && sec.ResourceVersion != "" && km.cachedRV == sec.ResourceVersion {
		ring := km.cached
		km.mu.Unlock()
		return ring, nil
	}
	km.mu.Unlock()

	ring, err := parseKeyRingSecret(&sec)
	if err != nil {
		return nil, err
	}

	pub := ring.ActivePublicKey()
	pubApply := corev1ac.ConfigMap(v1alpha1.SealingPublicKeyConfigMap, km.OperatorNamespace).
		WithLabels(map[string]string{
			v1alpha1.LabelManagedBy: v1alpha1.ManagedByValue,
		}).
		WithData(map[string]string{
			"keyId":     pub.KeyID,
			"algorithm": pub.Algorithm,
			"publicKey": pub.EncodeBase64(),
		})
	if err := km.Client.Apply(ctx, pubApply, client.FieldOwner(v1alpha1.FieldManager), client.ForceOwnership); err != nil {
		return nil, fmt.Errorf("publish sealing public key configmap: %w", err)
	}

	km.mu.Lock()
	km.cached = ring
	km.cachedRV = sec.ResourceVersion
	km.mu.Unlock()
	return ring, nil
}

func parseKeyRingSecret(sec *corev1.Secret) (*seal.KeyRing, error) {
	activeID := strings.TrimSpace(string(sec.Data[sealingActiveKeyField]))
	if activeID == "" {
		return nil, fmt.Errorf("sealing key secret %s/%s missing %q field", sec.Namespace, sec.Name, sealingActiveKeyField)
	}
	var pairs []seal.KeyPair
	for k, raw := range sec.Data {
		if !strings.HasPrefix(k, sealingKeyPrefix) {
			continue
		}
		keyID := strings.TrimPrefix(k, sealingKeyPrefix)
		kp, err := seal.ParseKeyPair(keyID, raw)
		if err != nil {
			return nil, fmt.Errorf("parse sealing key %q: %w", keyID, err)
		}
		pairs = append(pairs, kp)
	}
	return seal.NewKeyRing(activeID, pairs)
}
