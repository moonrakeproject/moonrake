// Package seal provides zero-knowledge public-key sealing for Moonrake secrets
// using Go standard library cryptography (ECDH P-256 + HKDF-SHA256 + AES-256-GCM)
// that interoperates directly with browser Web Crypto (crypto.subtle).
package seal

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"strings"
)

const (
	// VersionV1 is the envelope wire format version prefix.
	VersionV1 = "v1"
	// AlgorithmP256AESGCM identifies ephemeral ECDH P-256 + HKDF-SHA256 + AES-256-GCM.
	AlgorithmP256AESGCM = "ECDH-P256-HKDF-SHA256-AES256GCM"
	// MaxEnvelopeBytes caps accepted sealed envelope sizes to guard against DoS.
	MaxEnvelopeBytes = 128 * 1024

	hkdfInfo          = "moonrake-seal-v1"
	nonceSize         = 12
	p256PublicKeySize = 65
	aes256KeySize     = 32
)

var (
	// ErrInvalidEnvelope indicates a malformed sealed envelope string.
	ErrInvalidEnvelope = errors.New("invalid sealed envelope")
	// ErrUnknownKeyID indicates the envelope references a key ID not in the key ring.
	ErrUnknownKeyID = errors.New("unknown sealing key id")
	// ErrDecryptFailed indicates AES-GCM authentication failed (wrong key, tampered
	// ciphertext, or mismatched scope/key AAD).
	ErrDecryptFailed = errors.New("failed to decrypt sealed secret")
)

// PublicKey is the shareable half of a sealing keypair.
type PublicKey struct {
	KeyID     string
	Algorithm string
	Bytes     []byte // 65-byte uncompressed P-256 point
}

// EncodeBase64 returns the standard base64 representation of the raw public key bytes.
func (p PublicKey) EncodeBase64() string {
	return base64.StdEncoding.EncodeToString(p.Bytes)
}

// ParsePublicKey validates and constructs a PublicKey from a base64-encoded raw P-256 point.
func ParsePublicKey(keyID, algorithm, b64 string) (PublicKey, error) {
	keyID = strings.TrimSpace(keyID)
	if keyID == "" || strings.Contains(keyID, ":") {
		return PublicKey{}, fmt.Errorf("invalid sealing key id %q", keyID)
	}
	if algorithm == "" {
		algorithm = AlgorithmP256AESGCM
	}
	if algorithm != AlgorithmP256AESGCM {
		return PublicKey{}, fmt.Errorf("unsupported sealing algorithm %q", algorithm)
	}
	raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(b64))
	if err != nil {
		return PublicKey{}, fmt.Errorf("decode sealing public key: %w", err)
	}
	if _, err := ecdh.P256().NewPublicKey(raw); err != nil {
		return PublicKey{}, fmt.Errorf("invalid P-256 public key: %w", err)
	}
	return PublicKey{
		KeyID:     keyID,
		Algorithm: algorithm,
		Bytes:     raw,
	}, nil
}

// KeyPair holds a P-256 private key and its key identifier.
type KeyPair struct {
	KeyID   string
	Private *ecdh.PrivateKey
}

// PublicKey returns the PublicKey half of the KeyPair.
func (kp KeyPair) PublicKey() PublicKey {
	return PublicKey{
		KeyID:     kp.KeyID,
		Algorithm: AlgorithmP256AESGCM,
		Bytes:     kp.Private.PublicKey().Bytes(),
	}
}

// MarshalPrivateKey returns the raw 32-byte P-256 scalar bytes.
func (kp KeyPair) MarshalPrivateKey() []byte {
	return kp.Private.Bytes()
}

// GenerateKeyPair creates a fresh P-256 sealing keypair for keyID.
func GenerateKeyPair(keyID string) (KeyPair, error) {
	keyID = strings.TrimSpace(keyID)
	if keyID == "" || strings.Contains(keyID, ":") {
		return KeyPair{}, fmt.Errorf("invalid sealing key id %q", keyID)
	}
	priv, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		return KeyPair{}, fmt.Errorf("generate P-256 key: %w", err)
	}
	return KeyPair{KeyID: keyID, Private: priv}, nil
}

// ParseKeyPair reconstructs a KeyPair from its keyID and raw 32-byte scalar.
func ParseKeyPair(keyID string, raw []byte) (KeyPair, error) {
	keyID = strings.TrimSpace(keyID)
	if keyID == "" || strings.Contains(keyID, ":") {
		return KeyPair{}, fmt.Errorf("invalid sealing key id %q", keyID)
	}
	priv, err := ecdh.P256().NewPrivateKey(raw)
	if err != nil {
		return KeyPair{}, fmt.Errorf("parse P-256 private key %q: %w", keyID, err)
	}
	return KeyPair{KeyID: keyID, Private: priv}, nil
}

// Unsealer is the operator-side decryption boundary. Implementations may be a
// local KeyRing today or a KMS/Vault-Transit-backed unsealer in the future.
type Unsealer interface {
	ActivePublicKey() PublicKey
	Unseal(aad string, ciphertext string) ([]byte, error)
}

// KeyRing holds one active KeyPair and any retired KeyPairs retained for
// decrypting ciphertexts sealed prior to key rotation.
type KeyRing struct {
	activeID string
	keys     map[string]KeyPair
}

var _ Unsealer = (*KeyRing)(nil)

// NewKeyRing constructs an immutable KeyRing with activeID as the active signing/sealing key.
func NewKeyRing(activeID string, keys []KeyPair) (*KeyRing, error) {
	if len(keys) == 0 {
		return nil, errors.New("key ring requires at least one keypair")
	}
	byID := make(map[string]KeyPair, len(keys))
	for _, kp := range keys {
		if kp.KeyID == "" || kp.Private == nil {
			return nil, errors.New("key ring contains invalid keypair")
		}
		byID[kp.KeyID] = kp
	}
	if _, ok := byID[activeID]; !ok {
		return nil, fmt.Errorf("active key id %q not present in key ring", activeID)
	}
	return &KeyRing{activeID: activeID, keys: byID}, nil
}

// ActivePublicKey returns the current public key published to sealing clients.
func (kr *KeyRing) ActivePublicKey() PublicKey {
	return kr.keys[kr.activeID].PublicKey()
}

// Envelope is the parsed, unauthenticated structure of a v1 sealed ciphertext.
type Envelope struct {
	Version    string
	KeyID      string
	Ephemeral  []byte
	Nonce      []byte
	Ciphertext []byte
}

// ParseEnvelope validates the wire format of a sealed string without decrypting it.
func ParseEnvelope(encoded string) (Envelope, error) {
	if len(encoded) == 0 || len(encoded) > MaxEnvelopeBytes {
		return Envelope{}, fmt.Errorf("%w: length out of bounds", ErrInvalidEnvelope)
	}
	parts := strings.Split(encoded, ":")
	if len(parts) != 5 {
		return Envelope{}, fmt.Errorf("%w: expected 5 segments", ErrInvalidEnvelope)
	}
	if parts[0] != VersionV1 {
		return Envelope{}, fmt.Errorf("%w: unsupported version %q", ErrInvalidEnvelope, parts[0])
	}
	keyID := parts[1]
	if keyID == "" {
		return Envelope{}, fmt.Errorf("%w: empty key id", ErrInvalidEnvelope)
	}
	eph, err := base64.StdEncoding.DecodeString(parts[2])
	if err != nil || len(eph) != p256PublicKeySize {
		return Envelope{}, fmt.Errorf("%w: invalid ephemeral public key", ErrInvalidEnvelope)
	}
	nonce, err := base64.StdEncoding.DecodeString(parts[3])
	if err != nil || len(nonce) != nonceSize {
		return Envelope{}, fmt.Errorf("%w: invalid nonce", ErrInvalidEnvelope)
	}
	ct, err := base64.StdEncoding.DecodeString(parts[4])
	if err != nil || len(ct) < 16 {
		return Envelope{}, fmt.Errorf("%w: invalid ciphertext", ErrInvalidEnvelope)
	}
	return Envelope{
		Version:    parts[0],
		KeyID:      keyID,
		Ephemeral:  eph,
		Nonce:      nonce,
		Ciphertext: ct,
	}, nil
}

// Seal encrypts plaintext under pub bound to aad and returns the v1 wire envelope.
func Seal(pub PublicKey, aad string, plaintext []byte) (string, error) {
	if pub.KeyID == "" || strings.Contains(pub.KeyID, ":") {
		return "", fmt.Errorf("invalid public key id %q", pub.KeyID)
	}
	if pub.Algorithm != "" && pub.Algorithm != AlgorithmP256AESGCM {
		return "", fmt.Errorf("unsupported sealing algorithm %q", pub.Algorithm)
	}
	recipientPub, err := ecdh.P256().NewPublicKey(pub.Bytes)
	if err != nil {
		return "", fmt.Errorf("invalid recipient public key: %w", err)
	}
	ephPriv, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		return "", fmt.Errorf("generate ephemeral key: %w", err)
	}
	shared, err := ephPriv.ECDH(recipientPub)
	if err != nil {
		return "", fmt.Errorf("ecdh derive: %w", err)
	}
	ephPubBytes := ephPriv.PublicKey().Bytes()
	aesKey := deriveAESKey(shared, ephPubBytes, recipientPub.Bytes())

	block, err := aes.NewCipher(aesKey)
	if err != nil {
		return "", fmt.Errorf("aes cipher: %w", err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", fmt.Errorf("aes gcm: %w", err)
	}
	nonce := make([]byte, nonceSize)
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return "", fmt.Errorf("generate nonce: %w", err)
	}
	ct := gcm.Seal(nil, nonce, plaintext, []byte(aad))

	return strings.Join([]string{
		VersionV1,
		pub.KeyID,
		base64.StdEncoding.EncodeToString(ephPubBytes),
		base64.StdEncoding.EncodeToString(nonce),
		base64.StdEncoding.EncodeToString(ct),
	}, ":"), nil
}

// Unseal decrypts a v1 sealed envelope verifying its AAD binding.
func (kr *KeyRing) Unseal(aad string, encoded string) ([]byte, error) {
	env, err := ParseEnvelope(encoded)
	if err != nil {
		return nil, err
	}
	kp, ok := kr.keys[env.KeyID]
	if !ok {
		return nil, fmt.Errorf("%w: %q", ErrUnknownKeyID, env.KeyID)
	}
	ephPub, err := ecdh.P256().NewPublicKey(env.Ephemeral)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidEnvelope, err)
	}
	shared, err := kp.Private.ECDH(ephPub)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrDecryptFailed, err)
	}
	aesKey := deriveAESKey(shared, env.Ephemeral, kp.Private.PublicKey().Bytes())

	block, err := aes.NewCipher(aesKey)
	if err != nil {
		return nil, fmt.Errorf("aes cipher: %w", err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, fmt.Errorf("aes gcm: %w", err)
	}
	plain, err := gcm.Open(nil, env.Nonce, env.Ciphertext, []byte(aad))
	if err != nil {
		return nil, ErrDecryptFailed
	}
	return plain, nil
}

// deriveAESKey implements single-block RFC 5869 HKDF-SHA256 (L=32) using
// salt = ephPub || recipientPub and info = "moonrake-seal-v1", matching
// Web Crypto's HKDF-SHA-256 key derivation bit-for-bit.
func deriveAESKey(sharedSecret, ephPub, recipientPub []byte) []byte {
	salt := make([]byte, 0, len(ephPub)+len(recipientPub))
	salt = append(salt, ephPub...)
	salt = append(salt, recipientPub...)

	// HKDF-Extract: PRK = HMAC-SHA256(salt, IKM)
	extract := hmac.New(sha256.New, salt)
	extract.Write(sharedSecret)
	prk := extract.Sum(nil)

	// HKDF-Expand (N=1, L=32): OKM = HMAC-SHA256(PRK, info || 0x01)
	expand := hmac.New(sha256.New, prk)
	expand.Write([]byte(hkdfInfo))
	expand.Write([]byte{0x01})
	okm := expand.Sum(nil)
	return okm[:aes256KeySize]
}
