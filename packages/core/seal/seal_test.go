package seal

import (
	"bytes"
	"encoding/base64"
	"errors"
	"strings"
	"testing"
)

func TestSealUnsealRoundTrip(t *testing.T) {
	t.Parallel()

	kp, err := GenerateKeyPair("k1")
	if err != nil {
		t.Fatalf("GenerateKeyPair: %v", err)
	}
	ring, err := NewKeyRing("k1", []KeyPair{kp})
	if err != nil {
		t.Fatalf("NewKeyRing: %v", err)
	}

	aad := "v1/default/env/billing/prod/STRIPE_SECRET_KEY"
	plaintext := []byte("sk_live_super_secret_value_1234567890")

	sealed, err := Seal(ring.ActivePublicKey(), aad, plaintext)
	if err != nil {
		t.Fatalf("Seal: %v", err)
	}
	if !strings.HasPrefix(sealed, "v1:k1:") {
		t.Fatalf("unexpected envelope prefix: %q", sealed)
	}

	got, err := ring.Unseal(aad, sealed)
	if err != nil {
		t.Fatalf("Unseal: %v", err)
	}
	if !bytes.Equal(got, plaintext) {
		t.Fatalf("got %q, want %q", got, plaintext)
	}
}

func TestUnsealEmptyPlaintext(t *testing.T) {
	t.Parallel()

	kp, err := GenerateKeyPair("k1")
	if err != nil {
		t.Fatalf("GenerateKeyPair: %v", err)
	}
	ring, err := NewKeyRing("k1", []KeyPair{kp})
	if err != nil {
		t.Fatalf("NewKeyRing: %v", err)
	}

	aad := "v1/default/project/billing/EMPTY_KEY"
	sealed, err := Seal(ring.ActivePublicKey(), aad, []byte{})
	if err != nil {
		t.Fatalf("Seal: %v", err)
	}
	got, err := ring.Unseal(aad, sealed)
	if err != nil {
		t.Fatalf("Unseal: %v", err)
	}
	if len(got) != 0 {
		t.Fatalf("expected empty plaintext, got %q", got)
	}
}

func TestUnsealRejectsMismatchedAAD(t *testing.T) {
	t.Parallel()

	kp, err := GenerateKeyPair("k1")
	if err != nil {
		t.Fatalf("GenerateKeyPair: %v", err)
	}
	ring, err := NewKeyRing("k1", []KeyPair{kp})
	if err != nil {
		t.Fatalf("NewKeyRing: %v", err)
	}

	sealed, err := Seal(ring.ActivePublicKey(), "v1/default/env/project-a/prod/STRIPE_KEY", []byte("secret"))
	if err != nil {
		t.Fatalf("Seal: %v", err)
	}

	// Replaying ciphertext into another project or key name must fail GCM auth.
	for _, wrongAAD := range []string{
		"v1/default/env/project-b/prod/STRIPE_KEY",
		"v1/default/env/project-a/prod/OTHER_KEY",
		"v1/default/project/project-a/STRIPE_KEY",
		"",
	} {
		if _, err := ring.Unseal(wrongAAD, sealed); !errors.Is(err, ErrDecryptFailed) {
			t.Errorf("Unseal(%q) error = %v, want ErrDecryptFailed", wrongAAD, err)
		}
	}
}

func TestUnsealRejectsTamperedCiphertext(t *testing.T) {
	t.Parallel()

	kp, err := GenerateKeyPair("k1")
	if err != nil {
		t.Fatalf("GenerateKeyPair: %v", err)
	}
	ring, err := NewKeyRing("k1", []KeyPair{kp})
	if err != nil {
		t.Fatalf("NewKeyRing: %v", err)
	}

	aad := "v1/default/env/app/prod/DB_PASS"
	sealed, err := Seal(ring.ActivePublicKey(), aad, []byte("hunter2"))
	if err != nil {
		t.Fatalf("Seal: %v", err)
	}

	parts := strings.Split(sealed, ":")
	rawCT, err := base64.StdEncoding.DecodeString(parts[4])
	if err != nil {
		t.Fatalf("decode ct: %v", err)
	}
	rawCT[0] ^= 0xff
	parts[4] = base64.StdEncoding.EncodeToString(rawCT)

	if _, err := ring.Unseal(aad, strings.Join(parts, ":")); !errors.Is(err, ErrDecryptFailed) {
		t.Fatalf("expected ErrDecryptFailed, got %v", err)
	}
}

func TestKeyRingRotation(t *testing.T) {
	t.Parallel()

	k1, err := GenerateKeyPair("k1")
	if err != nil {
		t.Fatalf("GenerateKeyPair k1: %v", err)
	}
	k2, err := GenerateKeyPair("k2")
	if err != nil {
		t.Fatalf("GenerateKeyPair k2: %v", err)
	}

	aad := "v1/default/project/demo/API_KEY"
	sealedOld, err := Seal(k1.PublicKey(), aad, []byte("old-secret"))
	if err != nil {
		t.Fatalf("Seal with k1: %v", err)
	}

	// Rotated ring: k2 active, k1 kept for decrypting legacy secrets.
	ring, err := NewKeyRing("k2", []KeyPair{k1, k2})
	if err != nil {
		t.Fatalf("NewKeyRing: %v", err)
	}
	if ring.ActivePublicKey().KeyID != "k2" {
		t.Fatalf("active key = %q, want k2", ring.ActivePublicKey().KeyID)
	}

	gotOld, err := ring.Unseal(aad, sealedOld)
	if err != nil {
		t.Fatalf("Unseal old ciphertext: %v", err)
	}
	if string(gotOld) != "old-secret" {
		t.Fatalf("got %q, want old-secret", gotOld)
	}

	sealedNew, err := Seal(ring.ActivePublicKey(), aad, []byte("new-secret"))
	if err != nil {
		t.Fatalf("Seal with k2: %v", err)
	}
	gotNew, err := ring.Unseal(aad, sealedNew)
	if err != nil {
		t.Fatalf("Unseal new ciphertext: %v", err)
	}
	if string(gotNew) != "new-secret" {
		t.Fatalf("got %q, want new-secret", gotNew)
	}

	// Unknown key ID fails with ErrUnknownKeyID.
	ringOnlyK2, _ := NewKeyRing("k2", []KeyPair{k2})
	if _, err := ringOnlyK2.Unseal(aad, sealedOld); !errors.Is(err, ErrUnknownKeyID) {
		t.Fatalf("expected ErrUnknownKeyID, got %v", err)
	}
}

func TestKeyPairMarshalRoundTrip(t *testing.T) {
	t.Parallel()

	kp, err := GenerateKeyPair("k1")
	if err != nil {
		t.Fatalf("GenerateKeyPair: %v", err)
	}
	parsed, err := ParseKeyPair("k1", kp.MarshalPrivateKey())
	if err != nil {
		t.Fatalf("ParseKeyPair: %v", err)
	}
	pub, err := ParsePublicKey("k1", AlgorithmP256AESGCM, kp.PublicKey().EncodeBase64())
	if err != nil {
		t.Fatalf("ParsePublicKey: %v", err)
	}
	if !bytes.Equal(parsed.PublicKey().Bytes, pub.Bytes) {
		t.Fatal("public keys differ after marshal/parse round trip")
	}
}
