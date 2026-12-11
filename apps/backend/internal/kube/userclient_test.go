package kube

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	k8sfake "k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/rest"

	"github.com/moonrakeproject/moonrake/apps/backend/internal/authz"
)

func TestRejectsSystemAndEmptyIdentities(t *testing.T) {
	cases := []struct {
		name string
		id   authz.Identity
	}{
		{"empty user", authz.Identity{User: "", Groups: []string{"moonrake:authenticated"}}},
		{"whitespace user", authz.Identity{User: "   ", Groups: []string{"moonrake:authenticated"}}},
		{"system user lowercase", authz.Identity{User: "system:admin", Groups: []string{"moonrake:authenticated"}}},
		{"system user uppercase", authz.Identity{User: "SYSTEM:masters", Groups: []string{"moonrake:authenticated"}}},
		{"system user mixed case", authz.Identity{User: "System:serviceaccount:kube-system:default"}},
		{"system user with whitespace", authz.Identity{User: " system:anonymous"}},
		{"system group lowercase", authz.Identity{User: "oidc:alice", Groups: []string{"moonrake:authenticated", "system:masters"}}},
		{"system group uppercase", authz.Identity{User: "oidc:alice", Groups: []string{"SYSTEM:authenticated"}}},
		{"system group mixed case", authz.Identity{User: "oidc:alice", Groups: []string{"System:nodes"}}},
		{"system group with whitespace", authz.Identity{User: "oidc:alice", Groups: []string{" system:masters"}}},
		{"empty group", authz.Identity{User: "oidc:alice", Groups: []string{"moonrake:authenticated", ""}}},
	}

	var requests atomic.Int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		t.Errorf("unexpected HTTP request for rejected identity: %s %s", r.Method, r.URL.Path)
		http.Error(w, "should not be called", http.StatusInternalServerError)
	}))
	defer srv.Close()

	baseCfg := &rest.Config{Host: srv.URL, QPS: 100, Burst: 200}
	factory, err := NewClientFactory(baseCfg, NewScheme())
	if err != nil {
		t.Fatalf("NewClientFactory: %v", err)
	}

	var builds atomic.Int64
	origBuild := factory.build
	factory.build = func(cfg *rest.Config) (*UserClient, error) {
		builds.Add(1)
		return origBuild(cfg)
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := ImpersonatedConfig(baseCfg, tc.id); !errors.Is(err, ErrInvalidIdentity) {
				t.Errorf("ImpersonatedConfig(%+v) err = %v, want ErrInvalidIdentity", tc.id, err)
			}
			if _, err := factory.ForIdentity(context.Background(), tc.id); !errors.Is(err, ErrInvalidIdentity) {
				t.Errorf("ForIdentity(%+v) err = %v, want ErrInvalidIdentity", tc.id, err)
			}
		})
	}

	if builds.Load() != 0 {
		t.Fatalf("builder invoked %d times for rejected identities, want 0", builds.Load())
	}
	if requests.Load() != 0 {
		t.Fatalf("HTTP server received %d requests for rejected identities, want 0", requests.Load())
	}
}

func TestImpersonatedConfigCopiesBaseAndSetsExactIdentity(t *testing.T) {
	base := &rest.Config{
		Host:  "https://k8s.example.invalid:6443",
		QPS:   100,
		Burst: 200,
	}
	groups := []string{"oidc:devs", authz.GroupAuthenticated}
	id := authz.Identity{User: "oidc:alice", Groups: groups}

	cfg, err := ImpersonatedConfig(base, id)
	if err != nil {
		t.Fatalf("ImpersonatedConfig: %v", err)
	}
	if cfg.Impersonate.UserName != "oidc:alice" {
		t.Errorf("UserName = %q, want %q", cfg.Impersonate.UserName, "oidc:alice")
	}
	if !slices.Equal(cfg.Impersonate.Groups, []string{"oidc:devs", authz.GroupAuthenticated}) {
		t.Errorf("Groups = %v, want %v", cfg.Impersonate.Groups, groups)
	}
	if cfg.Host != base.Host || cfg.QPS != base.QPS || cfg.Burst != base.Burst {
		t.Errorf("base settings not preserved: got Host=%q QPS=%v Burst=%d", cfg.Host, cfg.QPS, cfg.Burst)
	}
	if base.Impersonate.UserName != "" || len(base.Impersonate.Groups) != 0 {
		t.Errorf("base config was mutated: %+v", base.Impersonate)
	}

	// Mutating caller's slice must not mutate cfg.Impersonate.Groups.
	groups[0] = "mutated"
	if cfg.Impersonate.Groups[0] != "oidc:devs" {
		t.Errorf("Impersonate.Groups aliased caller slice: %v", cfg.Impersonate.Groups)
	}
}

func TestClientFactoryCachesAndIsolatesByIdentity(t *testing.T) {
	base := &rest.Config{Host: "https://k8s.example.invalid:6443", QPS: 100, Burst: 200}
	factory, err := NewClientFactory(base, NewScheme())
	if err != nil {
		t.Fatalf("NewClientFactory: %v", err)
	}

	var mu sync.Mutex
	var built []*rest.Config
	factory.build = func(cfg *rest.Config) (*UserClient, error) {
		mu.Lock()
		built = append(built, cfg)
		mu.Unlock()
		return &UserClient{}, nil
	}

	alice1 := authz.Identity{User: "oidc:alice", Groups: []string{"oidc:devs", authz.GroupAuthenticated}}
	aliceReordered := authz.Identity{User: "oidc:alice", Groups: []string{authz.GroupAuthenticated, "oidc:devs"}}
	aliceLessGroups := authz.Identity{User: "oidc:alice", Groups: []string{authz.GroupAuthenticated}}
	bob := authz.Identity{User: "oidc:bob", Groups: []string{"oidc:devs", authz.GroupAuthenticated}}

	c1, err := factory.ForIdentity(context.Background(), alice1)
	if err != nil {
		t.Fatalf("alice1: %v", err)
	}
	c2, err := factory.ForIdentity(context.Background(), alice1)
	if err != nil {
		t.Fatalf("alice1 repeat: %v", err)
	}
	c3, err := factory.ForIdentity(context.Background(), aliceReordered)
	if err != nil {
		t.Fatalf("aliceReordered: %v", err)
	}
	if c1 != c2 || c1 != c3 {
		t.Fatalf("expected identical cached client for same user and groups, got %p, %p, %p", c1, c2, c3)
	}

	c4, err := factory.ForIdentity(context.Background(), aliceLessGroups)
	if err != nil {
		t.Fatalf("aliceLessGroups: %v", err)
	}
	if c4 == c1 {
		t.Fatal("different group set reused cached client")
	}

	c5, err := factory.ForIdentity(context.Background(), bob)
	if err != nil {
		t.Fatalf("bob: %v", err)
	}
	if c5 == c1 || c5 == c4 {
		t.Fatal("different user reused cached client")
	}

	if len(built) != 3 {
		t.Fatalf("built %d clients, want 3", len(built))
	}
	if built[0].Impersonate.UserName != "oidc:alice" || built[2].Impersonate.UserName != "oidc:bob" {
		t.Fatalf("unexpected built configs: %+v", built)
	}
}

func TestClientFactorySendsImpersonationHeadersAndHandlesConcurrency(t *testing.T) {
	var mu sync.Mutex
	var gotUsers []string
	var gotGroups [][]string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		gotUsers = append(gotUsers, r.Header.Get("Impersonate-User"))
		gotGroups = append(gotGroups, slices.Clone(r.Header.Values("Impersonate-Group")))
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"apiVersion":"v1","kind":"PodList","items":[]}`))
	}))
	defer srv.Close()

	factory, err := NewClientFactory(&rest.Config{Host: srv.URL, QPS: 100, Burst: 200}, NewScheme())
	if err != nil {
		t.Fatalf("NewClientFactory: %v", err)
	}

	alice := authz.Identity{User: "oidc:alice", Groups: []string{"oidc:devs", authz.GroupAuthenticated}}
	bob := authz.Identity{User: "oidc:bob", Groups: []string{authz.GroupAuthenticated}}

	ucAlice, err := factory.ForIdentity(context.Background(), alice)
	if err != nil {
		t.Fatalf("ForIdentity(alice): %v", err)
	}
	if _, err := ucAlice.Clientset.CoreV1().Pods("demo-prod").List(context.Background(), metav1.ListOptions{}); err != nil {
		t.Fatalf("alice list pods: %v", err)
	}

	ucBob, err := factory.ForIdentity(context.Background(), bob)
	if err != nil {
		t.Fatalf("ForIdentity(bob): %v", err)
	}
	if _, err := ucBob.Clientset.CoreV1().Pods("demo-prod").List(context.Background(), metav1.ListOptions{}); err != nil {
		t.Fatalf("bob list pods: %v", err)
	}

	mu.Lock()
	defer mu.Unlock()
	if !slices.Equal(gotUsers, []string{"oidc:alice", "oidc:bob"}) {
		t.Fatalf("Impersonate-User headers = %v, want [oidc:alice oidc:bob]", gotUsers)
	}
	if !slices.Equal(gotGroups[0], alice.Groups) {
		t.Fatalf("alice Impersonate-Group = %v, want %v", gotGroups[0], alice.Groups)
	}
	if !slices.Equal(gotGroups[1], bob.Groups) {
		t.Fatalf("bob Impersonate-Group = %v, want %v", gotGroups[1], bob.Groups)
	}

	// Concurrent lookups for the same and different identities must be race-free.
	var wg sync.WaitGroup
	for range 16 {
		wg.Add(2)
		go func() {
			defer wg.Done()
			if _, err := factory.ForIdentity(context.Background(), alice); err != nil {
				t.Errorf("concurrent alice: %v", err)
			}
		}()
		go func() {
			defer wg.Done()
			if _, err := factory.ForIdentity(context.Background(), bob); err != nil {
				t.Errorf("concurrent bob: %v", err)
			}
		}()
	}
	wg.Wait()
}

func TestTokenForwardingSendsBearerTokenWithoutImpersonationHeaders(t *testing.T) {
	var mu sync.Mutex
	var gotAuth []string
	var gotImpUser []string
	var gotImpGroup [][]string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		gotAuth = append(gotAuth, r.Header.Get("Authorization"))
		gotImpUser = append(gotImpUser, r.Header.Get("Impersonate-User"))
		gotImpGroup = append(gotImpGroup, slices.Clone(r.Header.Values("Impersonate-Group")))
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"apiVersion":"v1","kind":"PodList","items":[]}`))
	}))
	defer srv.Close()

	// Base config carries the backend SA token; token forwarding MUST NOT send it.
	baseCfg := &rest.Config{
		Host:        srv.URL,
		BearerToken: "backend-sa-token",
		QPS:         100,
		Burst:       200,
	}
	factory, err := NewClientFactory(baseCfg, NewScheme())
	if err != nil {
		t.Fatalf("NewClientFactory: %v", err)
	}

	saCS := k8sfake.NewClientset(&corev1.ConfigMap{
		ObjectMeta: metav1.ObjectMeta{Name: SettingsConfigMapName, Namespace: "moonrake"},
		Data:       map[string]string{SettingsKeyKubeAuthMode: string(AuthModeTokenForwarding)},
	})
	factory.SetSettings(NewSettingsStore(saCS, "moonrake", 0))

	alice := authz.Identity{User: "oidc:alice@example.com", Groups: []string{"oidc:devs", authz.GroupAuthenticated}, Method: "oidc"}
	ctx1 := authz.WithBearerToken(context.Background(), "oidc-jwt-token-1")
	ctx2 := authz.WithBearerToken(context.Background(), "oidc-jwt-token-2")

	uc1, err := factory.ForIdentity(ctx1, alice)
	if err != nil {
		t.Fatalf("ForIdentity(ctx1): %v", err)
	}
	uc1Again, err := factory.ForIdentity(ctx1, alice)
	if err != nil {
		t.Fatalf("ForIdentity(ctx1 repeat): %v", err)
	}
	if uc1 != uc1Again {
		t.Fatal("expected cached UserClient for identical bearer token")
	}
	uc2, err := factory.ForIdentity(ctx2, alice)
	if err != nil {
		t.Fatalf("ForIdentity(ctx2): %v", err)
	}
	if uc2 == uc1 {
		t.Fatal("different bearer tokens must not share cached UserClient")
	}

	if _, err := uc1.Clientset.CoreV1().Pods("demo-prod").List(context.Background(), metav1.ListOptions{}); err != nil {
		t.Fatalf("uc1 list pods: %v", err)
	}
	if _, err := uc2.Clientset.CoreV1().Pods("demo-prod").List(context.Background(), metav1.ListOptions{}); err != nil {
		t.Fatalf("uc2 list pods: %v", err)
	}

	mu.Lock()
	defer mu.Unlock()
	if !slices.Equal(gotAuth, []string{"Bearer oidc-jwt-token-1", "Bearer oidc-jwt-token-2"}) {
		t.Fatalf("Authorization headers = %v, want [Bearer oidc-jwt-token-1 Bearer oidc-jwt-token-2]", gotAuth)
	}
	for i := range gotImpUser {
		if gotImpUser[i] != "" {
			t.Errorf("req[%d] unexpected Impersonate-User = %q", i, gotImpUser[i])
		}
		if len(gotImpGroup[i]) != 0 {
			t.Errorf("req[%d] unexpected Impersonate-Group = %v", i, gotImpGroup[i])
		}
	}
}

func TestTokenForwardingRejectsBuiltInAdminAndMissingToken(t *testing.T) {
	var requests atomic.Int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"apiVersion":"v1","kind":"PodList","items":[]}`))
	}))
	defer srv.Close()

	factory, err := NewClientFactory(&rest.Config{Host: srv.URL, BearerToken: "sa-token", QPS: 100, Burst: 200}, NewScheme())
	if err != nil {
		t.Fatalf("NewClientFactory: %v", err)
	}
	saCS := k8sfake.NewClientset(&corev1.ConfigMap{
		ObjectMeta: metav1.ObjectMeta{Name: SettingsConfigMapName, Namespace: "moonrake"},
		Data:       map[string]string{SettingsKeyKubeAuthMode: string(AuthModeTokenForwarding)},
	})
	store := NewSettingsStore(saCS, "moonrake", time.Minute)
	factory.SetSettings(store)

	builtInAdmin := authz.Identity{
		User:   authz.AdminUser,
		Groups: []string{authz.GroupAdmins, authz.GroupAuthenticated},
		Method: "admin",
	}
	oidcUser := authz.Identity{
		User:   "oidc:alice@example.com",
		Groups: []string{authz.GroupAuthenticated},
		Method: "oidc",
	}

	if _, err := factory.ForIdentity(context.Background(), builtInAdmin); !errors.Is(err, ErrTokenForwardingRequiresSSO) {
		t.Fatalf("built-in admin err = %v, want ErrTokenForwardingRequiresSSO", err)
	}
	if _, err := factory.ForIdentity(authz.WithBearerToken(context.Background(), "some-token"), builtInAdmin); !errors.Is(err, ErrTokenForwardingRequiresSSO) {
		t.Fatalf("built-in admin with stray token err = %v, want ErrTokenForwardingRequiresSSO", err)
	}
	if _, err := factory.ForIdentity(context.Background(), oidcUser); !errors.Is(err, ErrTokenForwardingRequiresSSO) {
		t.Fatalf("oidc user without token err = %v, want ErrTokenForwardingRequiresSSO", err)
	}
	if requests.Load() != 0 {
		t.Fatalf("unexpected HTTP requests for rejected tokenForwarding calls: %d", requests.Load())
	}

	// Switching back to impersonation via SetAuthMode immediately allows built-in admin again.
	userCS := k8sfake.NewClientset(&corev1.ConfigMap{
		ObjectMeta: metav1.ObjectMeta{Name: SettingsConfigMapName, Namespace: "moonrake"},
		Data:       map[string]string{SettingsKeyKubeAuthMode: string(AuthModeTokenForwarding)},
	})
	if err := store.SetAuthMode(context.Background(), userCS, AuthModeImpersonation); err != nil {
		t.Fatalf("SetAuthMode(impersonation): %v", err)
	}
	if _, err := factory.ForIdentity(context.Background(), builtInAdmin); err != nil {
		t.Fatalf("built-in admin after switching back to impersonation: %v", err)
	}
}

func TestSettingsStoreDefaultsCachesAndWritesViaUserClient(t *testing.T) {
	ctx := context.Background()
	saCS := k8sfake.NewClientset()
	userCS := k8sfake.NewClientset()

	store := NewSettingsStore(saCS, "moonrake", 5*time.Second)

	// Missing ConfigMap defaults cleanly to impersonation.
	mode, err := store.GetAuthMode(ctx)
	if err != nil || mode != AuthModeImpersonation {
		t.Fatalf("default GetAuthMode = %q, %v; want %q, nil", mode, err, AuthModeImpersonation)
	}

	// SetAuthMode creates ConfigMap on userCS (never saCS) and updates cache immediately.
	if err := store.SetAuthMode(ctx, userCS, AuthModeTokenForwarding); err != nil {
		t.Fatalf("SetAuthMode create: %v", err)
	}
	if got, err := store.GetAuthMode(ctx); err != nil || got != AuthModeTokenForwarding {
		t.Fatalf("cached GetAuthMode after SetAuthMode = %q, %v; want %q", got, err, AuthModeTokenForwarding)
	}
	cm, err := userCS.CoreV1().ConfigMaps("moonrake").Get(ctx, SettingsConfigMapName, metav1.GetOptions{})
	if err != nil || cm.Data[SettingsKeyKubeAuthMode] != string(AuthModeTokenForwarding) {
		t.Fatalf("userCS ConfigMap = %+v, %v", cm, err)
	}
	if _, err := saCS.CoreV1().ConfigMaps("moonrake").Get(ctx, SettingsConfigMapName, metav1.GetOptions{}); err == nil {
		t.Fatal("SetAuthMode unexpectedly wrote through SA clientset instead of user clientset")
	}

	// Updating existing ConfigMap works and updates cache immediately.
	if err := store.SetAuthMode(ctx, userCS, AuthModeImpersonation); err != nil {
		t.Fatalf("SetAuthMode update: %v", err)
	}
	if got, err := store.GetAuthMode(ctx); err != nil || got != AuthModeImpersonation {
		t.Fatalf("cached GetAuthMode after second SetAuthMode = %q, %v; want %q", got, err, AuthModeImpersonation)
	}
}
