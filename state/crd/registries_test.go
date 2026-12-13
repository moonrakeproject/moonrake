package crd_test

import (
	"errors"
	"testing"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"sigs.k8s.io/controller-runtime/pkg/client"

	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
	"github.com/moonrakeproject/moonrake/state/crd"
	v1alpha1 "github.com/moonrakeproject/moonrake/state/crd/api/v1alpha1"
)

func TestRegistryStoreRejectsEmptyProject(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	dockerCfg := []byte(`{"auths":{"ghcr.io":{"username":"octocat","password":"pat"}}}`)
	cl := newTestFakeClient(
		&corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{
				Namespace: "moonrake",
				Name:      "shared-reg",
			},
			Type: corev1.SecretTypeDockerConfigJson,
			Data: map[string][]byte{corev1.DockerConfigJsonKey: dockerCfg},
		},
		&corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{
				Namespace: "acme",
				Name:      "acme-reg",
			},
			Type: corev1.SecretTypeDockerConfigJson,
			Data: map[string][]byte{corev1.DockerConfigJsonKey: dockerCfg},
		},
	)
	store := crd.NewStore(crd.Options{
		Discovery:         cl,
		OperatorNamespace: "moonrake",
	})

	for _, tc := range []struct {
		name    string
		project string
	}{
		{name: "empty project", project: ""},
		{name: "whitespace project", project: "   "},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := store.Registries().GetProject(ctx, tc.project, "shared-reg"); !errors.Is(err, driver.ErrInvalid) {
				t.Fatalf("GetProject(%q) = %v; want driver.ErrInvalid", tc.project, err)
			}
			if _, err := store.Registries().ListProject(ctx, tc.project); !errors.Is(err, driver.ErrInvalid) {
				t.Fatalf("ListProject(%q) = %v; want driver.ErrInvalid", tc.project, err)
			}
			if _, err := store.Registries().UpsertProject(ctx, tc.project, spec.Registry{
				Name:     "injected",
				Server:   "ghcr.io",
				Username: "u",
				Password: "p",
			}); !errors.Is(err, driver.ErrInvalid) {
				t.Fatalf("UpsertProject(%q) = %v; want driver.ErrInvalid", tc.project, err)
			}
			if err := store.Registries().DeleteProject(ctx, tc.project, "shared-reg"); !errors.Is(err, driver.ErrInvalid) {
				t.Fatalf("DeleteProject(%q) = %v; want driver.ErrInvalid", tc.project, err)
			}
		})
	}

	// Ensure existing secrets were untouched and nothing was created with an empty namespace.
	var list corev1.SecretList
	if err := cl.List(ctx, &list); err != nil {
		t.Fatalf("list secrets: %v", err)
	}
	if len(list.Items) != 2 {
		t.Fatalf("expected 2 secrets intact, got %d", len(list.Items))
	}

	// Valid project-scoped calls continue to work.
	regs, err := store.Registries().ListProject(ctx, "acme")
	if err != nil || len(regs) != 1 || regs[0].Name != "acme-reg" {
		t.Fatalf("ListProject(acme) = %+v, err=%v", regs, err)
	}
}

func TestRegistryStoreProtectsOperatorManagedSecrets(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	origClusterCfg := []byte(`{"auths":{"ghcr.io":{"username":"op-cluster","password":"orig"}}}`)
	origProjectCfg := []byte(`{"auths":{"ghcr.io":{"username":"op-project","password":"orig"}}}`)
	userCfg := []byte(`{"auths":{"docker.io":{"username":"user","password":"secret"}}}`)

	cl := newTestFakeClient(
		&corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{
				Namespace: "moonrake",
				Name:      "op-cluster-pull",
				Labels:    map[string]string{v1alpha1.LabelManagedBy: v1alpha1.ManagedByValue},
			},
			Type: corev1.SecretTypeDockerConfigJson,
			Data: map[string][]byte{corev1.DockerConfigJsonKey: origClusterCfg},
		},
		&corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{
				Namespace: "moonrake",
				Name:      "user-cluster-pull",
			},
			Type: corev1.SecretTypeDockerConfigJson,
			Data: map[string][]byte{corev1.DockerConfigJsonKey: userCfg},
		},
		&corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{
				Namespace: "acme",
				Name:      "op-project-pull",
				Labels:    map[string]string{v1alpha1.LabelManagedBy: v1alpha1.ManagedByValue},
			},
			Type: corev1.SecretTypeDockerConfigJson,
			Data: map[string][]byte{corev1.DockerConfigJsonKey: origProjectCfg},
		},
		&corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{
				Namespace: "acme",
				Name:      "user-project-pull",
			},
			Type: corev1.SecretTypeDockerConfigJson,
			Data: map[string][]byte{corev1.DockerConfigJsonKey: userCfg},
		},
	)
	store := crd.NewStore(crd.Options{
		Discovery:         cl,
		OperatorNamespace: "moonrake",
	})

	// Cluster scope: get & list hide operator-managed secrets; upsert & delete reject with ErrForbidden.
	clusterRegs, err := store.Registries().ListCluster(ctx)
	if err != nil {
		t.Fatalf("ListCluster: %v", err)
	}
	if len(clusterRegs) != 1 || clusterRegs[0].Name != "user-cluster-pull" {
		t.Fatalf("ListCluster = %+v; want only user-cluster-pull", clusterRegs)
	}
	if _, err := store.Registries().GetCluster(ctx, "op-cluster-pull"); !errors.Is(err, driver.ErrNotFound) {
		t.Fatalf("GetCluster(op-cluster-pull) = %v; want driver.ErrNotFound", err)
	}
	if _, err := store.Registries().UpsertCluster(ctx, spec.Registry{
		Name:     "op-cluster-pull",
		Server:   "evil.io",
		Username: "attacker",
		Password: "pwn",
	}); !errors.Is(err, driver.ErrForbidden) {
		t.Fatalf("UpsertCluster(op-cluster-pull) = %v; want driver.ErrForbidden", err)
	}
	if _, err := store.Registries().UpsertCluster(ctx, spec.Registry{
		Name:     "  OP-CLUSTER-PULL  ",
		Server:   "evil.io",
		Username: "attacker",
		Password: "pwn",
	}); !errors.Is(err, driver.ErrForbidden) {
		t.Fatalf("UpsertCluster(normalized op-cluster-pull) = %v; want driver.ErrForbidden", err)
	}
	if err := store.Registries().DeleteCluster(ctx, "op-cluster-pull"); !errors.Is(err, driver.ErrForbidden) {
		t.Fatalf("DeleteCluster(op-cluster-pull) = %v; want driver.ErrForbidden", err)
	}

	// Project scope: get & list hide operator-managed secrets; upsert & delete reject with ErrForbidden.
	projRegs, err := store.Registries().ListProject(ctx, "acme")
	if err != nil {
		t.Fatalf("ListProject: %v", err)
	}
	if len(projRegs) != 1 || projRegs[0].Name != "user-project-pull" {
		t.Fatalf("ListProject = %+v; want only user-project-pull", projRegs)
	}
	if _, err := store.Registries().GetProject(ctx, "acme", "op-project-pull"); !errors.Is(err, driver.ErrNotFound) {
		t.Fatalf("GetProject(op-project-pull) = %v; want driver.ErrNotFound", err)
	}
	if _, err := store.Registries().UpsertProject(ctx, "acme", spec.Registry{
		Name:     "op-project-pull",
		Server:   "evil.io",
		Username: "attacker",
		Password: "pwn",
	}); !errors.Is(err, driver.ErrForbidden) {
		t.Fatalf("UpsertProject(op-project-pull) = %v; want driver.ErrForbidden", err)
	}
	if err := store.Registries().DeleteProject(ctx, "acme", "op-project-pull"); !errors.Is(err, driver.ErrForbidden) {
		t.Fatalf("DeleteProject(op-project-pull) = %v; want driver.ErrForbidden", err)
	}

	// Verify operator-managed secrets were neither modified nor deleted.
	var gotCluster corev1.Secret
	if err := cl.Get(ctx, client.ObjectKey{Namespace: "moonrake", Name: "op-cluster-pull"}, &gotCluster); err != nil {
		t.Fatalf("op-cluster-pull should still exist: %v", err)
	}
	if string(gotCluster.Data[corev1.DockerConfigJsonKey]) != string(origClusterCfg) {
		t.Fatalf("op-cluster-pull data was modified: got %s", gotCluster.Data[corev1.DockerConfigJsonKey])
	}

	var gotProject corev1.Secret
	if err := cl.Get(ctx, client.ObjectKey{Namespace: "acme", Name: "op-project-pull"}, &gotProject); err != nil {
		t.Fatalf("op-project-pull should still exist: %v", err)
	}
	if string(gotProject.Data[corev1.DockerConfigJsonKey]) != string(origProjectCfg) {
		t.Fatalf("op-project-pull data was modified: got %s", gotProject.Data[corev1.DockerConfigJsonKey])
	}

	// User-managed registry secrets can still be updated and deleted normally.
	if _, err := store.Registries().UpsertCluster(ctx, spec.Registry{
		Name:     "user-cluster-pull",
		Server:   "ghcr.io",
		Username: "updated",
		Password: "new",
	}); err != nil {
		t.Fatalf("UpsertCluster(user-cluster-pull): %v", err)
	}
	if err := store.Registries().DeleteCluster(ctx, "user-cluster-pull"); err != nil {
		t.Fatalf("DeleteCluster(user-cluster-pull): %v", err)
	}
	if _, err := store.Registries().UpsertProject(ctx, "acme", spec.Registry{
		Name:     "user-project-pull",
		Server:   "ghcr.io",
		Username: "updated",
		Password: "new",
	}); err != nil {
		t.Fatalf("UpsertProject(user-project-pull): %v", err)
	}
	if err := store.Registries().DeleteProject(ctx, "acme", "user-project-pull"); err != nil {
		t.Fatalf("DeleteProject(user-project-pull): %v", err)
	}
}
