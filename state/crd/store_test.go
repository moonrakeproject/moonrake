package crd_test

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	k8serrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	k8sfake "k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/rest"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"

	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/packages/core/seal"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
	"github.com/moonrakeproject/moonrake/packages/core/webhook"
	"github.com/moonrakeproject/moonrake/state/crd"
	v1alpha1 "github.com/moonrakeproject/moonrake/state/crd/api/v1alpha1"
)

func newTestFakeClient(objs ...client.Object) client.WithWatch {
	scheme := crd.NewScheme()
	return fake.NewClientBuilder().
		WithScheme(scheme).
		WithStatusSubresource(
			&v1alpha1.Project{},
			&v1alpha1.Environment{},
			&v1alpha1.Component{},
			&v1alpha1.Instance{},
			&v1alpha1.Plugin{},
			&v1alpha1.Task{},
		).
		WithObjects(objs...).
		Build()
}

func TestMapError(t *testing.T) {
	t.Parallel()
	gr := schema.GroupResource{Group: "moonrake.io", Resource: "projects"}

	cases := []struct {
		name string
		in   error
		want error
	}{
		{"not found", k8serrors.NewNotFound(gr, "acme"), driver.ErrNotFound},
		{"already exists", k8serrors.NewAlreadyExists(gr, "acme"), driver.ErrAlreadyExists},
		{"conflict", k8serrors.NewConflict(gr, "acme", errors.New("rv")), driver.ErrConflict},
		{"forbidden", k8serrors.NewForbidden(gr, "acme", errors.New("denied")), driver.ErrForbidden},
		{"unauthorized", k8serrors.NewUnauthorized("no token"), driver.ErrUnauthorized},
		{"invalid", k8serrors.NewInvalid(schema.GroupKind{Group: "moonrake.io", Kind: "Project"}, "acme", nil), driver.ErrInvalid},
		{"bad request", k8serrors.NewBadRequest("bad"), driver.ErrInvalid},
		{"invalid identity", crd.ErrInvalidIdentity, driver.ErrForbidden},
		{"sso required", crd.ErrTokenForwardingRequiresSSO, driver.ErrForbidden},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got := crd.MapError(tc.in)
			if !errors.Is(got, tc.want) {
				t.Fatalf("MapError(%v) = %v, want errors.Is(_, %v)", tc.in, got, tc.want)
			}
		})
	}
	if crd.MapError(nil) != nil {
		t.Fatal("MapError(nil) != nil")
	}
}

func TestValidateIdentityAndConfigs(t *testing.T) {
	t.Parallel()

	if err := crd.ValidateIdentity(spec.Identity{User: "alice", Groups: []string{"devs"}}); err != nil {
		t.Fatalf("valid identity failed: %v", err)
	}
	for _, bad := range []spec.Identity{
		{User: ""},
		{User: "system:admin"},
		{User: "SYSTEM:node"},
		{User: "alice", Groups: []string{"system:masters"}},
		{User: "alice", Groups: []string{""}},
	} {
		if err := crd.ValidateIdentity(bad); !errors.Is(err, crd.ErrInvalidIdentity) {
			t.Errorf("ValidateIdentity(%+v) = %v, want ErrInvalidIdentity", bad, err)
		}
	}

	base := &rest.Config{
		Host:            "https://k8s.local",
		BearerToken:     "sa-token",
		BearerTokenFile: "/var/run/secrets/token",
		Username:        "sa",
		Impersonate:     rest.ImpersonationConfig{UserName: "old"},
	}

	imp, err := crd.ImpersonatedConfig(base, spec.Identity{User: "alice", Groups: []string{"devs"}})
	if err != nil {
		t.Fatalf("ImpersonatedConfig: %v", err)
	}
	if imp.Impersonate.UserName != "alice" || len(imp.Impersonate.Groups) != 1 || imp.Impersonate.Groups[0] != "devs" {
		t.Fatalf("unexpected impersonation config: %+v", imp.Impersonate)
	}

	bearer, err := crd.BearerTokenConfig(base, "oidc-jwt")
	if err != nil {
		t.Fatalf("BearerTokenConfig: %v", err)
	}
	if bearer.BearerToken != "oidc-jwt" || bearer.BearerTokenFile != "" || bearer.Username != "" || bearer.Impersonate.UserName != "" {
		t.Fatalf("BearerTokenConfig leaked SA credentials: %+v", bearer)
	}
	if _, err := crd.BearerTokenConfig(base, "   "); !errors.Is(err, crd.ErrTokenForwardingRequiresSSO) {
		t.Fatalf("expected ErrTokenForwardingRequiresSSO, got %v", err)
	}
}

func TestStoreResourceCRUDAndWatch(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	cl := newTestFakeClient()
	cs := k8sfake.NewClientset()
	store := crd.NewStore(crd.Options{
		Discovery:         cl,
		Clientset:         cs,
		OperatorNamespace: "moonrake",
	})

	// Projects CRUD + UpdateStatus + Watch
	watchCtx, cancelWatch := context.WithCancel(ctx)
	defer cancelWatch()
	projWatch, err := store.Projects().Watch(watchCtx)
	if err != nil {
		t.Fatalf("Projects.Watch: %v", err)
	}

	proj, err := store.Projects().Create(ctx, spec.Project{
		Name: "acme",
		Spec: spec.ProjectSpec{DisplayName: "Acme"},
	})
	if err != nil {
		t.Fatalf("Projects.Create: %v", err)
	}
	select {
	case ev := <-projWatch:
		if ev.Type != driver.WatchAdded || ev.Object.Name != "acme" {
			t.Fatalf("unexpected watch event: %+v", ev)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for project watch event")
	}

	proj.Spec.DisplayName = "Acme Updated"
	if _, err := store.Projects().Update(ctx, proj); err != nil {
		t.Fatalf("Projects.Update: %v", err)
	}
	proj, err = store.Projects().Get(ctx, "acme")
	if err != nil || proj.Spec.DisplayName != "Acme Updated" {
		t.Fatalf("Projects.Get: %+v, err=%v", proj, err)
	}
	proj.Status.Phase = spec.ProjectActive
	if _, err := store.Projects().UpdateStatus(ctx, proj); err != nil {
		t.Fatalf("Projects.UpdateStatus: %v", err)
	}
	projs, err := store.Projects().List(ctx)
	if err != nil || len(projs) != 1 || projs[0].Status.Phase != spec.ProjectActive {
		t.Fatalf("Projects.List: %+v, err=%v", projs, err)
	}

	// Environments CRUD
	env, err := store.Environments().Create(ctx, spec.Environment{
		Name:    "staging",
		Project: "acme",
		Spec:    spec.EnvironmentSpec{DisplayName: "Staging"},
	})
	if err != nil {
		t.Fatalf("Environments.Create: %v", err)
	}
	env.Status.Phase = spec.EnvironmentActive
	env.Status.Namespace = "acme-staging"
	if _, err := store.Environments().UpdateStatus(ctx, env); err != nil {
		t.Fatalf("Environments.UpdateStatus: %v", err)
	}
	if gotEnv, err := store.Environments().Get(ctx, "acme", "staging"); err != nil || gotEnv.Status.Namespace != "acme-staging" {
		t.Fatalf("Environments.Get: %+v, err=%v", gotEnv, err)
	}

	// Components CRUD
	comp, err := store.Components().Create(ctx, spec.Component{
		Name:    "api",
		Project: "acme",
		Spec: spec.ComponentSpec{
			Port:     8080,
			Position: &spec.Position{X: 10, Y: 20},
		},
	})
	if err != nil {
		t.Fatalf("Components.Create: %v", err)
	}
	comp.Status.Instances = []string{"staging"}
	if _, err := store.Components().UpdateStatus(ctx, comp); err != nil {
		t.Fatalf("Components.UpdateStatus: %v", err)
	}
	if comps, err := store.Components().List(ctx, "acme"); err != nil || len(comps) != 1 || comps[0].Spec.Position == nil {
		t.Fatalf("Components.List: %+v, err=%v", comps, err)
	}

	// Instances CRUD
	inst, err := store.Instances().Create(ctx, spec.Instance{
		Name:        "api",
		Project:     "acme",
		Environment: "staging",
		Spec:        spec.InstanceSpec{Component: "api", Release: &spec.Release{Type: spec.ReleaseTrack}},
	})
	if err != nil {
		t.Fatalf("Instances.Create: %v", err)
	}
	inst.Status.Phase = spec.PhaseRunning
	if _, err := store.Instances().UpdateStatus(ctx, inst); err != nil {
		t.Fatalf("Instances.UpdateStatus: %v", err)
	}
	if gotInst, err := store.Instances().Get(ctx, "acme", "staging", "api"); err != nil || gotInst.Status.Phase != spec.PhaseRunning {
		t.Fatalf("Instances.Get: %+v, err=%v", gotInst, err)
	}

	// Plugins CRUD
	plug, err := store.Plugins().Create(ctx, spec.Plugin{
		Name: "postgres",
		Spec: spec.PluginSpec{Ref: "ghcr.io/moonrakeproject/pg:1.0.0"},
	})
	if err != nil {
		t.Fatalf("Plugins.Create: %v", err)
	}
	plug.Status.Phase = spec.PluginPhaseReady
	if _, err := store.Plugins().UpdateStatus(ctx, plug); err != nil {
		t.Fatalf("Plugins.UpdateStatus: %v", err)
	}
	if list, err := store.Plugins().List(ctx); err != nil || len(list) != 1 || list[0].Status.Phase != spec.PluginPhaseReady {
		t.Fatalf("Plugins.List: %+v, err=%v", list, err)
	}

	// Tasks CRUD
	task, err := store.Tasks().Create(ctx, spec.Task{
		Name:        "migrate-1",
		Project:     "acme",
		Environment: "staging",
		Spec:        spec.TaskSpec{Component: "api", Plugin: "postgres", Image: "postgres:16"},
	})
	if err != nil {
		t.Fatalf("Tasks.Create: %v", err)
	}
	task.Status.Phase = spec.TaskPhaseSucceeded
	if _, err := store.Tasks().UpdateStatus(ctx, task); err != nil {
		t.Fatalf("Tasks.UpdateStatus: %v", err)
	}
	if tasks, err := store.Tasks().List(ctx, "acme", "staging"); err != nil || len(tasks) != 1 || tasks[0].Status.Phase != spec.TaskPhaseSucceeded {
		t.Fatalf("Tasks.List: %+v, err=%v", tasks, err)
	}

	// Changesets CRUD
	if _, err := store.Changesets().Get(ctx, "acme", "staging"); !errors.Is(err, driver.ErrNotFound) {
		t.Fatalf("Changesets.Get = %v, want ErrNotFound", err)
	}
	if _, err := store.Changesets().Upsert(ctx, spec.Changeset{
		Project:     "acme",
		Environment: "staging",
		Changes: []spec.StagedChange{{
			Kind:      spec.StagedKindComponent,
			Name:      "api",
			Operation: spec.StagedChangeUpdate,
			Actor:     "alice",
		}},
	}, nil); err != nil {
		t.Fatalf("Changesets.Upsert: %v", err)
	}
	if gotCS, err := store.Changesets().Get(ctx, "acme", "staging"); err != nil || len(gotCS.Changes) != 1 || gotCS.Name != spec.PendingChangesetName {
		t.Fatalf("Changesets.Get = %+v, err=%v", gotCS, err)
	}
	if err := store.Changesets().Delete(ctx, "acme", "staging"); err != nil {
		t.Fatalf("Changesets.Delete: %v", err)
	}

	// Deletes & NotFound mapping
	if err := store.Tasks().Delete(ctx, "acme", "staging", "migrate-1"); err != nil {
		t.Fatalf("Tasks.Delete: %v", err)
	}
	if err := store.Instances().Delete(ctx, "acme", "staging", "api"); err != nil {
		t.Fatalf("Instances.Delete: %v", err)
	}
	if err := store.Components().Delete(ctx, "acme", "api"); err != nil {
		t.Fatalf("Components.Delete: %v", err)
	}
	if err := store.Environments().Delete(ctx, "acme", "staging"); err != nil {
		t.Fatalf("Environments.Delete: %v", err)
	}
	if err := store.Plugins().Delete(ctx, "postgres"); err != nil {
		t.Fatalf("Plugins.Delete: %v", err)
	}
	if err := store.Projects().Delete(ctx, "acme"); err != nil {
		t.Fatalf("Projects.Delete: %v", err)
	}
	if _, err := store.Projects().Get(ctx, "acme"); !errors.Is(err, driver.ErrNotFound) {
		t.Fatalf("expected ErrNotFound after delete, got %v", err)
	}
}

func TestStoreSecretsAndRegistries(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	cl := newTestFakeClient(
		// Operator-managed env variables secret (must be hidden & protected).
		&corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{Namespace: "acme-staging", Name: v1alpha1.EnvironmentVariablesSecret},
			Type:       corev1.SecretTypeOpaque,
			Data:       map[string][]byte{"FOO": []byte("bar")},
		},
		// Operator-managed component outputs secret.
		&corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{
				Namespace: "acme-staging",
				Name:      "db-outputs",
				Labels:    map[string]string{v1alpha1.LabelManagedBy: v1alpha1.ManagedByValue},
			},
			Type: corev1.SecretTypeOpaque,
			Data: map[string][]byte{"password": []byte("super-secret")},
		},
		// Unmanaged secret named like outputs (must NOT be returned by GetComponentOutputs).
		&corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{Namespace: "acme-staging", Name: "spoof-outputs"},
			Type:       corev1.SecretTypeOpaque,
			Data:       map[string][]byte{"password": []byte("not-operator")},
		},
		// Plugin token secret.
		&corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{
				Namespace: "moonrake-plugin-postgres",
				Name:      crd.PluginTokenSecretName,
				Labels: map[string]string{
					v1alpha1.LabelManagedBy: v1alpha1.ManagedByValue,
					v1alpha1.LabelPlugin:    "postgres",
				},
			},
			Type: corev1.SecretTypeOpaque,
			Data: map[string][]byte{crd.PluginTokenSecretKey: []byte("tok-123\n")},
		},
	)
	cs := k8sfake.NewClientset()
	store := crd.NewStore(crd.Options{
		Discovery:         cl,
		Clientset:         cs,
		OperatorNamespace: "moonrake",
	})

	kp, err := seal.GenerateKeyPair("k1")
	if err != nil {
		t.Fatalf("GenerateKeyPair: %v", err)
	}
	ring, err := seal.NewKeyRing("k1", []seal.KeyPair{kp})
	if err != nil {
		t.Fatalf("NewKeyRing: %v", err)
	}
	if err := cl.Create(ctx, &corev1.ConfigMap{
		ObjectMeta: metav1.ObjectMeta{
			Name:      v1alpha1.SealingPublicKeyConfigMap,
			Namespace: "moonrake",
		},
		Data: map[string]string{
			"keyId":     kp.PublicKey().KeyID,
			"algorithm": kp.PublicKey().Algorithm,
			"publicKey": kp.PublicKey().EncodeBase64(),
		},
	}); err != nil {
		t.Fatalf("seed sealing pubkey configmap: %v", err)
	}

	// Flat sealed secrets across Project, Environment, and Instance scopes.
	envScope := driver.EnvSecretScope("acme", "staging")
	projScope := driver.ProjectSecretScope("acme")
	instScope := driver.InstanceSecretScope("acme", "staging", "api")

	sealedStore, ok := store.Secrets().(driver.SealedSecretStore)
	if !ok {
		t.Fatal("expected crd SecretStore to implement driver.SealedSecretStore")
	}
	pubKey, err := sealedStore.GetPublicKey(ctx, envScope)
	if err != nil || pubKey.KeyID != "k1" {
		t.Fatalf("GetPublicKey = %+v, err=%v", pubKey, err)
	}
	// Pre-sealed client write (zero plaintext to server).
	ct, err := seal.Seal(kp.PublicKey(), envScope.AAD("API_KEY"), []byte("k1"))
	if err != nil {
		t.Fatalf("seal.Seal: %v", err)
	}
	if err := sealedStore.SetSealedKeys(ctx, envScope, map[string]string{"API_KEY": ct}); err != nil {
		t.Fatalf("SetSealedKeys: %v", err)
	}
	// Server-side sealing fallback (SetKeys).
	if err := store.Secrets().SetKeys(ctx, projScope, map[string]string{"STRIPE_KEY": "sk_test_1"}); err != nil {
		t.Fatalf("SetKeys(project): %v", err)
	}
	if err := store.Secrets().SetKeys(ctx, instScope, map[string]string{"WORKER_KEY": "wk_1"}); err != nil {
		t.Fatalf("SetKeys(instance): %v", err)
	}

	envKeys, err := store.Secrets().ListKeys(ctx, envScope)
	if err != nil || len(envKeys) != 1 || envKeys[0].Key != "API_KEY" {
		t.Fatalf("ListKeys(env) = %+v, err=%v", envKeys, err)
	}
	// Verify stored value in ConfigMap is ciphertext and decrypts only with matching AAD.
	var envCM corev1.ConfigMap
	if err := cl.Get(ctx, client.ObjectKey{Namespace: "acme-staging", Name: v1alpha1.EnvironmentSealedSecretsConfigMap}, &envCM); err != nil {
		t.Fatalf("get sealed configmap: %v", err)
	}
	plain, err := ring.Unseal(envScope.AAD("API_KEY"), envCM.Data["API_KEY"])
	if err != nil || string(plain) != "k1" {
		t.Fatalf("unseal env key = %q, err=%v", plain, err)
	}
	if err := store.Secrets().DeleteKeys(ctx, envScope, []string{"API_KEY"}); err != nil {
		t.Fatalf("DeleteKeys: %v", err)
	}
	if afterDel, err := store.Secrets().ListKeys(ctx, envScope); err != nil || len(afterDel) != 0 {
		t.Fatalf("ListKeys after delete = %+v, err=%v", afterDel, err)
	}

	// Component outputs (on SystemSecrets).
	outs, err := store.SystemSecrets().GetComponentOutputs(ctx, "acme", "staging", "db")
	if err != nil || string(outs["password"]) != "super-secret" {
		t.Fatalf("GetComponentOutputs(db) = %v, err=%v", outs, err)
	}
	if spoof, err := store.SystemSecrets().GetComponentOutputs(ctx, "acme", "staging", "spoof"); err != nil || spoof != nil {
		t.Fatalf("GetComponentOutputs(spoof) = %v, err=%v; want nil, nil", spoof, err)
	}

	// Plugin token.
	tok, err := store.SystemSecrets().GetPluginToken(ctx, "postgres")
	if err != nil || tok != "tok-123" {
		t.Fatalf("GetPluginToken = %q, err=%v", tok, err)
	}
	if _, err := store.SystemSecrets().GetPluginToken(ctx, "missing"); !errors.Is(err, driver.ErrNotFound) {
		t.Fatalf("expected ErrNotFound for missing plugin token, got %v", err)
	}

	// System secret LoadOrCreate.
	genCalls := 0
	gen := func() (map[string][]byte, error) {
		genCalls++
		return map[string][]byte{"key": []byte("generated")}, nil
	}
	first, err := store.SystemSecrets().LoadOrCreateSystemSecret(ctx, "moonrake-ui-session", gen)
	if err != nil || string(first["key"]) != "generated" || genCalls != 1 {
		t.Fatalf("first LoadOrCreate = %v, calls=%d, err=%v", first, genCalls, err)
	}
	second, err := store.SystemSecrets().LoadOrCreateSystemSecret(ctx, "moonrake-ui-session", gen)
	if err != nil || string(second["key"]) != "generated" || genCalls != 1 {
		t.Fatalf("second LoadOrCreate = %v, calls=%d, err=%v", second, genCalls, err)
	}

	// Registries (cluster & project).
	reg, err := store.Registries().UpsertCluster(ctx, spec.Registry{
		Name:            "ghcr",
		Server:          "ghcr.io",
		Username:        "octocat",
		Password:        "pat",
		AllowedProjects: []string{"acme", "shop"},
	})
	if err != nil {
		t.Fatalf("Registries.UpsertCluster: %v", err)
	}
	if reg.Server != "ghcr.io" || reg.Username != "octocat" || len(reg.AllowedProjects) != 2 {
		t.Fatalf("unexpected cluster registry: %+v", reg)
	}
	var rawSec corev1.Secret
	if err := cl.Get(ctx, client.ObjectKey{Namespace: "moonrake", Name: "ghcr"}, &rawSec); err != nil {
		t.Fatalf("raw registry secret: %v", err)
	}
	if rawSec.Labels[crd.LabelSecretType] != crd.SecretTypeRegistry {
		t.Fatalf("missing registry secret-type label: %+v", rawSec.Labels)
	}

	// Project registry + conflict with existing Opaque secret.
	if err := cl.Create(ctx, &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{Name: "opaque-conflict", Namespace: "acme"},
		Type:       corev1.SecretTypeOpaque,
		Data:       map[string][]byte{"k": []byte("v")},
	}); err != nil {
		t.Fatalf("create opaque secret: %v", err)
	}
	if _, err := store.Registries().UpsertProject(ctx, "acme", spec.Registry{
		Name: "opaque-conflict", Server: "ghcr.io", Username: "u", Password: "p",
	}); !errors.Is(err, driver.ErrConflict) {
		t.Fatalf("expected ErrConflict overwriting Opaque secret, got %v", err)
	}
	if _, err := store.Registries().UpsertProject(ctx, "acme", spec.Registry{
		Name: "proj-reg", Server: "docker.io", Username: "u", Password: "p",
	}); err != nil {
		t.Fatalf("UpsertProject: %v", err)
	}
	projRegs, err := store.Registries().ListProject(ctx, "acme")
	if err != nil || len(projRegs) != 1 || projRegs[0].Name != "proj-reg" {
		t.Fatalf("ListProject = %+v, err=%v", projRegs, err)
	}
	if err := store.Registries().DeleteProject(ctx, "acme", "proj-reg"); err != nil {
		t.Fatalf("DeleteProject: %v", err)
	}
}

func TestStoreRoutesMutationsThroughUserClient(t *testing.T) {
	t.Parallel()
	saClient := newTestFakeClient(&v1alpha1.Project{ObjectMeta: metav1.ObjectMeta{Name: "acme"}})
	userClient := newTestFakeClient()

	var seenID spec.Identity
	users := crd.UserClientFunc(func(_ context.Context, id spec.Identity) (*crd.UserClient, error) {
		seenID = id
		if id.User == "blocked" {
			return nil, crd.ErrTokenForwardingRequiresSSO
		}
		return &crd.UserClient{Client: userClient}, nil
	})

	store := crd.NewStore(crd.Options{
		Discovery: saClient,
		Users:     users,
	})

	aliceCtx := spec.WithIdentity(t.Context(), spec.Identity{User: "alice", Groups: []string{"devs"}, Method: "oidc"})

	// Discovery read uses SA client.
	if got, err := store.Projects().Get(aliceCtx, "acme"); err != nil || got.Name != "acme" {
		t.Fatalf("discovery read failed: %+v, err=%v", got, err)
	}
	// Mutation uses per-user client.
	if _, err := store.Projects().Create(aliceCtx, spec.Project{Name: "beta"}); err != nil {
		t.Fatalf("user create failed: %v", err)
	}
	if seenID.User != "alice" {
		t.Fatalf("expected user client for alice, saw %q", seenID.User)
	}
	var created v1alpha1.Project
	if err := userClient.Get(t.Context(), client.ObjectKey{Name: "beta"}, &created); err != nil {
		t.Fatalf("expected beta to be created via userClient: %v", err)
	}

	// UserClient error must NEVER fall back to SA client.
	blockedCtx := spec.WithIdentity(t.Context(), spec.Identity{User: "blocked"})
	if _, err := store.Projects().Create(blockedCtx, spec.Project{Name: "gamma"}); !errors.Is(err, driver.ErrForbidden) {
		t.Fatalf("expected ErrForbidden when userClient fails, got %v", err)
	}
}

func TestWebhookStateStoreWithCRDStore(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	cl := newTestFakeClient()
	store := crd.NewStore(crd.Options{Discovery: cl, Clientset: k8sfake.NewClientset()})

	if _, err := store.Projects().Create(ctx, spec.Project{Name: "acme"}); err != nil {
		t.Fatalf("create project: %v", err)
	}
	if _, err := store.Environments().Create(ctx, spec.Environment{Name: "staging", Project: "acme"}); err != nil {
		t.Fatalf("create env: %v", err)
	}
	if err := cl.Create(ctx, &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{Name: "gh-hook", Namespace: "acme"},
		Type:       corev1.SecretTypeOpaque,
		Data:       map[string][]byte{"secret": []byte("topsecret")},
	}); err != nil {
		t.Fatalf("create webhook secret: %v", err)
	}
	if _, err := store.Components().Create(ctx, spec.Component{
		Name:    "api",
		Project: "acme",
		Spec: spec.ComponentSpec{
			Port: 8080,
			Source: &spec.Source{
				Type:   spec.SourceGitHub,
				Config: spec.SourceConfig{Repo: "acme/api", Image: "ghcr.io/acme/api", Tag: "main"},
				Trigger: &spec.Trigger{
					Type: spec.TriggerGitHubWebhook,
					Config: spec.TriggerConfig{
						Events:    []spec.WebhookEvent{spec.EventRegistryPackage},
						SecretRef: spec.SecretKeyRef{Name: "gh-hook", Key: "secret"},
					},
				},
			},
		},
	}); err != nil {
		t.Fatalf("create component: %v", err)
	}
	if _, err := store.Instances().Create(ctx, spec.Instance{
		Name:        "api",
		Project:     "acme",
		Environment: "staging",
		Spec:        spec.InstanceSpec{Component: "api", Release: &spec.Release{Type: spec.ReleaseTrack}},
	}); err != nil {
		t.Fatalf("create instance: %v", err)
	}

	recv := webhook.NewReceiver(webhook.NewStateStore(store))
	body := `{"action":"published","repository":{"full_name":"acme/api"}}`
	mac := hmac.New(sha256.New, []byte("topsecret"))
	mac.Write([]byte(body))
	sig := "sha256=" + hex.EncodeToString(mac.Sum(nil))

	req := httptest.NewRequest(http.MethodPost, webhook.Path, strings.NewReader(body))
	req.Header.Set("X-GitHub-Event", "registry_package")
	req.Header.Set("X-GitHub-Delivery", "deliv-42")
	req.Header.Set("X-Hub-Signature-256", sig)
	w := httptest.NewRecorder()
	recv.ServeHTTP(w, req)

	if w.Code != http.StatusAccepted || !strings.Contains(w.Body.String(), "requested 1") {
		t.Fatalf("webhook response = %d %q", w.Code, w.Body.String())
	}
	inst, err := store.Instances().Get(ctx, "acme", "staging", "api")
	if err != nil {
		t.Fatalf("get instance: %v", err)
	}
	if inst.Annotations[webhook.AnnotationResolveRequested] != "deliv-42" {
		t.Fatalf("resolve-requested = %q, want deliv-42", inst.Annotations[webhook.AnnotationResolveRequested])
	}
}

func TestStorePluginUpdateClearsApprovedRuntimePermissions(t *testing.T) {
	t.Parallel()
	ctx := t.Context()

	cl := newTestFakeClient()
	store := crd.NewStore(crd.Options{Discovery: cl, Clientset: k8sfake.NewClientset()})

	plug, err := store.Plugins().Create(ctx, spec.Plugin{
		Name: "postgres",
		Spec: spec.PluginSpec{
			Ref: "ghcr.io/moonrakeproject/pg:1.0.0",
			ApprovedRuntimePermissions: map[string][]string{
				"kubernetes": {"postgresql.cnpg.io/v1/Cluster", "postgresql.cnpg.io/v1/Pooler"},
				"docker":     {"cap:net"},
			},
		},
	})
	if err != nil {
		t.Fatalf("Plugins.Create: %v", err)
	}

	// Narrowing permissions removes dropped keys and entries on the CRD.
	plug.Spec.Ref = "ghcr.io/moonrakeproject/pg:1.1.0"
	plug.Spec.ApprovedRuntimePermissions = map[string][]string{
		"kubernetes": {"postgresql.cnpg.io/v1/Cluster"},
	}
	plug, err = store.Plugins().Update(ctx, plug)
	if err != nil {
		t.Fatalf("Plugins.Update (narrow): %v", err)
	}
	if len(plug.Spec.ApprovedRuntimePermissions) != 1 ||
		len(plug.Spec.ApprovedRuntimePermissions["kubernetes"]) != 1 ||
		plug.Spec.ApprovedRuntimePermissions["kubernetes"][0] != "postgresql.cnpg.io/v1/Cluster" {
		t.Fatalf("narrowed ApprovedRuntimePermissions = %+v", plug.Spec.ApprovedRuntimePermissions)
	}

	// Clearing ApprovedRuntimePermissions to nil deletes the field on the CRD.
	plug.Spec.Ref = "ghcr.io/moonrakeproject/pg:2.0.0"
	plug.Spec.ApprovedRuntimePermissions = nil
	if _, err := store.Plugins().Update(ctx, plug); err != nil {
		t.Fatalf("Plugins.Update (clear): %v", err)
	}
	got, err := store.Plugins().Get(ctx, "postgres")
	if err != nil {
		t.Fatalf("Plugins.Get: %v", err)
	}
	if len(got.Spec.ApprovedRuntimePermissions) != 0 {
		t.Fatalf("expected cleared ApprovedRuntimePermissions on CRD, got %+v", got.Spec.ApprovedRuntimePermissions)
	}
}
