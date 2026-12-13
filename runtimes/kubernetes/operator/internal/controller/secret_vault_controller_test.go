package controller_test

import (
	"fmt"
	"testing"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"sigs.k8s.io/controller-runtime/pkg/client"

	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/packages/core/seal"
	v1alpha1 "github.com/moonrakeproject/moonrake/state/crd/api/v1alpha1"
)

func TestSealedSecretVaultEndToEndAndOverrides(t *testing.T) {
	ctx := t.Context()

	// Ensure operator namespace exists so sealing keypair bootstraps.
	ns := &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: testOptions.OperatorNamespace}}
	if err := k8s.Create(ctx, ns); err != nil && !apierrors.IsAlreadyExists(err) {
		t.Fatalf("create operator namespace: %v", err)
	}

	// Create project + environment + component + instance with flat secretRef.
	newProject(t, "vaultdemo", "prod")

	pushImage(t, "vaultdemo/app")
	comp := &v1alpha1.Component{
		ObjectMeta: metav1.ObjectMeta{Name: "api", Namespace: "vaultdemo"},
		Spec: v1alpha1.ComponentSpec{
			Port: 8080,
			Source: v1alpha1.Source{
				Type: v1alpha1.SourceGitHub,
				Config: v1alpha1.SourceConfig{
					Repo:  "acme/api",
					Image: registryHost + "/vaultdemo/app",
					Tag:   "main",
				},
			},
			Env: []v1alpha1.EnvVar{
				{
					Name: "STRIPE_KEY",
					ValueFrom: &v1alpha1.EnvVarSource{
						SecretRef: &v1alpha1.SecretKeyRef{Key: "STRIPE_KEY"},
					},
				},
			},
		},
	}
	create(t, comp)

	var inst *v1alpha1.Instance
	eventually(t, func() error {
		var err error
		inst, err = getInstance("vaultdemo-prod", "api")
		return err
	})

	// 1. Missing key must fail closed with SecretsReady=False (SecretKeyNotFound).
	eventually(t, func() error {
		if err := k8s.Get(ctx, client.ObjectKeyFromObject(inst), inst); err != nil {
			return err
		}
		c := meta.FindStatusCondition(inst.Status.Conditions, v1alpha1.ConditionSecretsReady)
		if c == nil || c.Status != metav1.ConditionFalse || c.Reason != v1alpha1.ReasonSecretKeyNotFound {
			return fmt.Errorf("SecretsReady = %+v, want False/%s", c, v1alpha1.ReasonSecretKeyNotFound)
		}
		return nil
	})

	// 2. Fetch operator-published sealing public key (triggers lazy bootstrap if needed).
	projScope := driver.ProjectSecretScope("vaultdemo")
	envScope := driver.EnvSecretScope("vaultdemo", "prod")
	instScope := driver.InstanceSecretScope("vaultdemo", "prod", "api")

	// Seed a dummy empty sealed bucket to trigger KeyManager if operator startup raced namespace creation.
	var pubCM corev1.ConfigMap
	if err := k8s.Get(ctx, client.ObjectKey{Namespace: testOptions.OperatorNamespace, Name: v1alpha1.SealingPublicKeyConfigMap}, &pubCM); apierrors.IsNotFound(err) {
		triggerCM := &corev1.ConfigMap{
			ObjectMeta: metav1.ObjectMeta{
				Name:      v1alpha1.ProjectSealedSecretsConfigMap,
				Namespace: "vaultdemo",
				Labels: map[string]string{
					v1alpha1.LabelSecretBucket: "true",
					v1alpha1.LabelSecretScope:  string(driver.ScopeProject),
					v1alpha1.LabelSecretStore:  driver.DefaultSecretStoreName,
					v1alpha1.LabelProject:      "vaultdemo",
				},
			},
			Data: map[string]string{"INIT": "invalid"},
		}
		_ = k8s.Create(ctx, triggerCM)
		eventually(t, func() error {
			return k8s.Get(ctx, client.ObjectKey{Namespace: testOptions.OperatorNamespace, Name: v1alpha1.SealingPublicKeyConfigMap}, &pubCM)
		})
		_ = k8s.Delete(ctx, triggerCM)
	} else if err != nil {
		t.Fatalf("get pubkey configmap: %v", err)
	}

	pub, err := seal.ParsePublicKey(pubCM.Data["keyId"], pubCM.Data["algorithm"], pubCM.Data["publicKey"])
	if err != nil {
		t.Fatalf("ParsePublicKey: %v", err)
	}

	// 3. Seal STRIPE_KEY at Project scope + tamper a cross-project AAD replay entry.
	projCT, err := seal.Seal(pub, projScope.AAD("STRIPE_KEY"), []byte("sk_proj_1"))
	if err != nil {
		t.Fatalf("seal project key: %v", err)
	}
	replayedCT, err := seal.Seal(pub, driver.ProjectSecretScope("other-project").AAD("STOLEN"), []byte("nope"))
	if err != nil {
		t.Fatalf("seal replayed key: %v", err)
	}

	projBucket := &corev1.ConfigMap{
		ObjectMeta: metav1.ObjectMeta{
			Name:      v1alpha1.ProjectSealedSecretsConfigMap,
			Namespace: "vaultdemo",
			Labels: map[string]string{
				v1alpha1.LabelSecretBucket: "true",
				v1alpha1.LabelSecretScope:  string(driver.ScopeProject),
				v1alpha1.LabelSecretStore:  driver.DefaultSecretStoreName,
				v1alpha1.LabelProject:      "vaultdemo",
			},
		},
		Data: map[string]string{
			"STRIPE_KEY": projCT,
			"STOLEN":     replayedCT, // must be rejected by AAD check!
		},
	}
	create(t, projBucket)

	// Operator unseals Project secret (ignoring STOLEN), mirrors to vaultdemo-prod,
	// and wires Deployment secretKeyRef -> moonrake-project-secrets.
	var hashFromProj string
	eventually(t, func() error {
		var mirrored corev1.Secret
		if err := k8s.Get(ctx, client.ObjectKey{Namespace: "vaultdemo-prod", Name: v1alpha1.ProjectSecretsSecret}, &mirrored); err != nil {
			return err
		}
		if string(mirrored.Data["STRIPE_KEY"]) != "sk_proj_1" {
			return fmt.Errorf("mirrored STRIPE_KEY = %q", mirrored.Data["STRIPE_KEY"])
		}
		if _, leaked := mirrored.Data["STOLEN"]; leaked {
			return fmt.Errorf("cross-project AAD replay key STOLEN was unsealed")
		}
		var deploy appsv1.Deployment
		if err := k8s.Get(ctx, client.ObjectKey{Namespace: "vaultdemo-prod", Name: "api"}, &deploy); err != nil {
			return err
		}
		c := deploy.Spec.Template.Spec.Containers[0]
		foundRef := false
		for _, ev := range c.Env {
			if ev.Name == "STRIPE_KEY" && ev.ValueFrom != nil && ev.ValueFrom.SecretKeyRef != nil &&
				ev.ValueFrom.SecretKeyRef.Name == v1alpha1.ProjectSecretsSecret &&
				ev.ValueFrom.SecretKeyRef.Key == "STRIPE_KEY" {
				foundRef = true
			}
		}
		if !foundRef {
			return fmt.Errorf("expected STRIPE_KEY secretKeyRef -> %s, got %+v", v1alpha1.ProjectSecretsSecret, c.Env)
		}
		hashFromProj = deploy.Spec.Template.Annotations[v1alpha1.AnnotationSecretsHash]
		if hashFromProj == "" {
			return fmt.Errorf("missing %s annotation", v1alpha1.AnnotationSecretsHash)
		}
		return nil
	})

	// 4. Override STRIPE_KEY at Environment scope + add Instance-private key.
	envCT, err := seal.Seal(pub, envScope.AAD("STRIPE_KEY"), []byte("sk_env_override"))
	if err != nil {
		t.Fatalf("seal env key: %v", err)
	}
	create(t, &corev1.ConfigMap{
		ObjectMeta: metav1.ObjectMeta{
			Name:      v1alpha1.EnvironmentSealedSecretsConfigMap,
			Namespace: "vaultdemo-prod",
			Labels: map[string]string{
				v1alpha1.LabelSecretBucket: "true",
				v1alpha1.LabelSecretScope:  string(driver.ScopeEnvironment),
				v1alpha1.LabelSecretStore:  driver.DefaultSecretStoreName,
				v1alpha1.LabelProject:      "vaultdemo",
				v1alpha1.LabelEnvironment:  "prod",
			},
		},
		Data: map[string]string{"STRIPE_KEY": envCT},
	})

	instCT, err := seal.Seal(pub, instScope.AAD("INSTANCE_ONLY"), []byte("priv-val"))
	if err != nil {
		t.Fatalf("seal instance key: %v", err)
	}
	create(t, &corev1.ConfigMap{
		ObjectMeta: metav1.ObjectMeta{
			Name:      v1alpha1.InstanceSealedSecretsConfigMap("api"),
			Namespace: "vaultdemo-prod",
			Labels: map[string]string{
				v1alpha1.LabelSecretBucket: "true",
				v1alpha1.LabelSecretScope:  string(driver.ScopeInstance),
				v1alpha1.LabelSecretStore:  driver.DefaultSecretStoreName,
				v1alpha1.LabelProject:      "vaultdemo",
				v1alpha1.LabelEnvironment:  "prod",
				v1alpha1.LabelInstance:     "api",
			},
		},
		Data: map[string]string{"INSTANCE_ONLY": instCT},
	})

	// Deployment must now point STRIPE_KEY -> moonrake-environment-secrets,
	// auto-inject INSTANCE_ONLY -> moonrake-instance-api-secrets, and change secrets-hash.
	eventually(t, func() error {
		var deploy appsv1.Deployment
		if err := k8s.Get(ctx, client.ObjectKey{Namespace: "vaultdemo-prod", Name: "api"}, &deploy); err != nil {
			return err
		}
		c := deploy.Spec.Template.Spec.Containers[0]
		var gotStripe, gotInst string
		for _, ev := range c.Env {
			if ev.ValueFrom == nil || ev.ValueFrom.SecretKeyRef == nil {
				continue
			}
			if ev.Name == "STRIPE_KEY" {
				gotStripe = ev.ValueFrom.SecretKeyRef.Name
			}
			if ev.Name == "INSTANCE_ONLY" {
				gotInst = ev.ValueFrom.SecretKeyRef.Name
			}
		}
		if gotStripe != v1alpha1.EnvironmentSecretsSecret {
			return fmt.Errorf("STRIPE_KEY secret ref = %q, want %s", gotStripe, v1alpha1.EnvironmentSecretsSecret)
		}
		if gotInst != v1alpha1.InstanceSecretsSecret("api") {
			return fmt.Errorf("INSTANCE_ONLY secret ref = %q, want %s", gotInst, v1alpha1.InstanceSecretsSecret("api"))
		}
		if deploy.Spec.Template.Annotations[v1alpha1.AnnotationSecretsHash] == hashFromProj {
			return fmt.Errorf("secrets-hash did not change after override/addition")
		}
		return nil
	})
}

func TestSharedSecretStoreSelectorsAndMirroring(t *testing.T) {
	ctx := t.Context()

	ns := &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: testOptions.OperatorNamespace}}
	if err := k8s.Create(ctx, ns); err != nil && !apierrors.IsAlreadyExists(err) {
		t.Fatalf("create operator namespace: %v", err)
	}

	// Create two projects: "payapp" labeled team=payments, and "otherapp" unlabeled.
	create(t, &v1alpha1.Project{
		ObjectMeta: metav1.ObjectMeta{Name: "payapp", Labels: map[string]string{"team": "payments"}},
	})
	eventually(t, func() error {
		var p v1alpha1.Project
		if err := k8s.Get(ctx, client.ObjectKey{Name: "payapp"}, &p); err != nil {
			return err
		}
		if p.Status.Phase != v1alpha1.ProjectActive {
			return fmt.Errorf("payapp phase = %s", p.Status.Phase)
		}
		return nil
	})
	create(t, &v1alpha1.Environment{
		ObjectMeta: metav1.ObjectMeta{Name: "prod", Namespace: "payapp", Labels: map[string]string{"tier": "production"}},
	})
	create(t, &v1alpha1.Environment{
		ObjectMeta: metav1.ObjectMeta{Name: "staging", Namespace: "payapp", Labels: map[string]string{"tier": "staging"}},
	})
	newProject(t, "otherapp", "prod")

	// Wait for environments to become Active.
	for _, key := range []client.ObjectKey{
		{Namespace: "payapp", Name: "prod"},
		{Namespace: "payapp", Name: "staging"},
	} {
		eventually(t, func() error {
			var e v1alpha1.Environment
			if err := k8s.Get(ctx, key, &e); err != nil {
				return err
			}
			if e.Status.Phase != v1alpha1.EnvironmentActive {
				return fmt.Errorf("%s phase = %s", key, e.Status.Phase)
			}
			return nil
		})
	}

	// Create SecretStore matching team=payments + tier=production.
	store := &v1alpha1.SecretStore{
		ObjectMeta: metav1.ObjectMeta{Name: "shared-payments"},
		Spec: v1alpha1.SecretStoreSpec{
			DisplayName: "Shared Payments",
			Provider:    "kubernetes",
			Access: v1alpha1.SecretStoreAccess{
				ProjectSelector:     map[string]string{"team": "payments"},
				EnvironmentSelector: map[string]string{"tier": "production"},
			},
		},
	}
	create(t, store)

	// Ensure sealing public key is published.
	var pubCM corev1.ConfigMap
	eventually(t, func() error {
		return k8s.Get(ctx, client.ObjectKey{Namespace: testOptions.OperatorNamespace, Name: v1alpha1.SealingPublicKeyConfigMap}, &pubCM)
	})
	pub, err := seal.ParsePublicKey(pubCM.Data["keyId"], pubCM.Data["algorithm"], pubCM.Data["publicKey"])
	if err != nil {
		t.Fatalf("ParsePublicKey: %v", err)
	}

	// Write sealed store key STRIPE_SHARED into OperatorNamespace.
	storeScope := driver.StoreSecretScope("shared-payments")
	ct, err := seal.Seal(pub, storeScope.AAD("STRIPE_SHARED"), []byte("sk_shared_live"))
	if err != nil {
		t.Fatalf("seal shared key: %v", err)
	}
	create(t, &corev1.ConfigMap{
		ObjectMeta: metav1.ObjectMeta{
			Name:      v1alpha1.StoreSealedSecretsConfigMap("shared-payments"),
			Namespace: testOptions.OperatorNamespace,
			Labels: map[string]string{
				v1alpha1.LabelSecretBucket: "true",
				v1alpha1.LabelSecretScope:  string(driver.ScopeStore),
				v1alpha1.LabelSecretStore:  "shared-payments",
			},
		},
		Data: map[string]string{"STRIPE_SHARED": ct},
	})

	// 1. SecretStore.status reports Ready, MatchedProjects=["payapp"], KeyCount=1.
	eventually(t, func() error {
		var got v1alpha1.SecretStore
		if err := k8s.Get(ctx, client.ObjectKey{Name: "shared-payments"}, &got); err != nil {
			return err
		}
		if got.Status.Phase != v1alpha1.SecretStorePhaseReady {
			return fmt.Errorf("phase = %s, want Ready", got.Status.Phase)
		}
		if len(got.Status.MatchedProjects) != 1 || got.Status.MatchedProjects[0] != "payapp" {
			return fmt.Errorf("matchedProjects = %v, want [payapp]", got.Status.MatchedProjects)
		}
		if got.Status.KeyCount != 1 || len(got.Status.Keys) != 1 || got.Status.Keys[0].Key != "STRIPE_SHARED" {
			return fmt.Errorf("keys = %+v (count %d), want [STRIPE_SHARED]", got.Status.Keys, got.Status.KeyCount)
		}
		return nil
	})

	// 2. Mirror exists in payapp-prod, NOT in payapp-staging or otherapp-prod.
	mirrorName := v1alpha1.StoreSecretsSecret("shared-payments")
	eventually(t, func() error {
		var sec corev1.Secret
		if err := k8s.Get(ctx, client.ObjectKey{Namespace: "payapp-prod", Name: mirrorName}, &sec); err != nil {
			return err
		}
		if string(sec.Data["STRIPE_SHARED"]) != "sk_shared_live" {
			return fmt.Errorf("payapp-prod STRIPE_SHARED = %q", sec.Data["STRIPE_SHARED"])
		}
		return nil
	})
	for _, disallowedNS := range []string{"payapp-staging", "otherapp-prod"} {
		var sec corev1.Secret
		err := k8s.Get(ctx, client.ObjectKey{Namespace: disallowedNS, Name: mirrorName}, &sec)
		if !apierrors.IsNotFound(err) {
			t.Fatalf("expected no mirror in %s, got err=%v", disallowedNS, err)
		}
	}

	// 3. Component in payapp consuming STRIPE_SHARED binds native secretKeyRef -> moonrake-store-shared-payments-secrets in prod.
	pushImage(t, "payapp/checkout")
	create(t, &v1alpha1.Component{
		ObjectMeta: metav1.ObjectMeta{Name: "checkout", Namespace: "payapp"},
		Spec: v1alpha1.ComponentSpec{
			Port: 8080,
			Source: v1alpha1.Source{
				Type: v1alpha1.SourceGitHub,
				Config: v1alpha1.SourceConfig{
					Repo:  "acme/checkout",
					Image: registryHost + "/payapp/checkout",
					Tag:   "main",
				},
			},
			Env: []v1alpha1.EnvVar{{
				Name:      "STRIPE_SHARED",
				ValueFrom: &v1alpha1.EnvVarSource{SecretRef: &v1alpha1.SecretKeyRef{Key: "STRIPE_SHARED"}},
			}},
		},
	})
	eventually(t, func() error {
		var deploy appsv1.Deployment
		if err := k8s.Get(ctx, client.ObjectKey{Namespace: "payapp-prod", Name: "checkout"}, &deploy); err != nil {
			return err
		}
		for _, ev := range deploy.Spec.Template.Spec.Containers[0].Env {
			if ev.Name == "STRIPE_SHARED" && ev.ValueFrom != nil && ev.ValueFrom.SecretKeyRef != nil &&
				ev.ValueFrom.SecretKeyRef.Name == mirrorName && ev.ValueFrom.SecretKeyRef.Key == "STRIPE_SHARED" {
				return nil
			}
		}
		return fmt.Errorf("expected STRIPE_SHARED secretKeyRef -> %s", mirrorName)
	})

	// 4. Revoke access by removing projectSelector label -> mirror is deleted from payapp-prod!
	var current v1alpha1.SecretStore
	if err := k8s.Get(ctx, client.ObjectKey{Name: "shared-payments"}, &current); err != nil {
		t.Fatalf("get store: %v", err)
	}
	current.Spec.Access = v1alpha1.SecretStoreAccess{}
	if err := k8s.Update(ctx, &current); err != nil {
		t.Fatalf("update store access: %v", err)
	}
	eventually(t, func() error {
		var sec corev1.Secret
		err := k8s.Get(ctx, client.ObjectKey{Namespace: "payapp-prod", Name: mirrorName}, &sec)
		if !apierrors.IsNotFound(err) {
			return fmt.Errorf("expected revoked mirror to be deleted, err=%w", err)
		}
		return nil
	})
}
