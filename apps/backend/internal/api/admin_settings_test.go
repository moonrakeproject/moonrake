package api_test

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	authenticationv1 "k8s.io/api/authentication/v1"
	authorizationv1 "k8s.io/api/authorization/v1"
	corev1 "k8s.io/api/core/v1"
	k8serrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes"
	k8sfake "k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"

	"github.com/moonrakeproject/moonrake/apps/backend/internal/api"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/authz"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/authz/authztest"
	"github.com/moonrakeproject/moonrake/apps/backend/internal/kube"
)

type adminTestHarness struct {
	mux         *http.ServeMux
	handler     *api.Handler
	saCS        *k8sfake.Clientset
	userCS      *k8sfake.Clientset
	settings    *kube.SettingsStore
	userWrites  int
	bearerToken string
}

type bearerMock struct {
	ssrErr      error
	clusterUser string
	clusterGrps []string
	ssarAllowed bool
	ssarErr     error
	seenToken   string
}

func newAdminTestHarness(
	t *testing.T,
	id authz.Identity,
	rawToken string,
	policy authztest.Policy,
	impersonateAllowed bool,
	mock *bearerMock,
) *adminTestHarness {
	t.Helper()

	cl := fake.NewClientBuilder().WithScheme(kube.NewScheme()).Build()
	saCS := k8sfake.NewClientset()
	authztest.Install(saCS, policy)
	saCS.PrependReactor("create", "selfsubjectaccessreviews", func(action k8stesting.Action) (bool, runtime.Object, error) {
		ca := action.(k8stesting.CreateAction)
		req := ca.GetObject().(*authorizationv1.SelfSubjectAccessReview).DeepCopy()
		if req.Spec.ResourceAttributes != nil &&
			req.Spec.ResourceAttributes.Verb == "impersonate" &&
			req.Spec.ResourceAttributes.Resource == "users" {
			req.Status.Allowed = impersonateAllowed
		}
		return true, req, nil
	})

	userCS := k8sfake.NewClientset()
	h := &adminTestHarness{
		saCS:        saCS,
		userCS:      userCS,
		settings:    kube.NewSettingsStore(saCS, "moonrake", 5*time.Second),
		bearerToken: rawToken,
	}
	userCS.PrependReactor("create", "configmaps", func(action k8stesting.Action) (bool, runtime.Object, error) {
		h.userWrites++
		return false, nil, nil
	})
	userCS.PrependReactor("update", "configmaps", func(action k8stesting.Action) (bool, runtime.Object, error) {
		h.userWrites++
		return false, nil, nil
	})

	users := kube.UserClientFunc(func(ctx context.Context, uid authz.Identity) (*kube.UserClient, error) {
		mode, err := h.settings.GetAuthMode(ctx)
		if err != nil {
			return nil, err
		}
		if mode == kube.AuthModeTokenForwarding {
			tok, ok := authz.BearerTokenFromContext(ctx)
			if uid.Method != "oidc" || !ok || tok == "" {
				return nil, kube.ErrTokenForwardingRequiresSSO
			}
		}
		return &kube.UserClient{Client: cl, Clientset: userCS}, nil
	})

	bearerFactory := func(tok string) (kubernetes.Interface, error) {
		if mock != nil {
			mock.seenToken = tok
		}
		bcs := k8sfake.NewClientset()
		bcs.PrependReactor("create", "selfsubjectreviews", func(action k8stesting.Action) (bool, runtime.Object, error) {
			if mock != nil && mock.ssrErr != nil {
				return true, nil, mock.ssrErr
			}
			res := &authenticationv1.SelfSubjectReview{
				Status: authenticationv1.SelfSubjectReviewStatus{
					UserInfo: authenticationv1.UserInfo{
						Username: mock.clusterUser,
						Groups:   mock.clusterGrps,
					},
				},
			}
			return true, res, nil
		})
		bcs.PrependReactor("create", "selfsubjectaccessreviews", func(action k8stesting.Action) (bool, runtime.Object, error) {
			if mock != nil && mock.ssarErr != nil {
				return true, nil, mock.ssarErr
			}
			ca := action.(k8stesting.CreateAction)
			req := ca.GetObject().(*authorizationv1.SelfSubjectAccessReview).DeepCopy()
			ra := req.Spec.ResourceAttributes
			if ra == nil || ra.Verb != "update" || ra.Group != "" || ra.Resource != "configmaps" ||
				ra.Name != kube.SettingsConfigMapName || ra.Namespace != "moonrake" {
				t.Errorf("unexpected SelfSubjectAccessReview attributes: %+v", ra)
			}
			req.Status.Allowed = mock != nil && mock.ssarAllowed
			return true, req, nil
		})
		return bcs, nil
	}

	handler := api.New(cl, users, authz.NewSAR(saCS, 0), "moonrake", api.WithAdminSettings(api.AdminSettingsConfig{
		Settings:           h.settings,
		SAClientset:        saCS,
		BearerClientset:    bearerFactory,
		OIDCConfigured:     true,
		OIDCUsernamePrefix: "oidc:",
		OIDCGroupsPrefix:   "oidc:",
	}))

	mux := http.NewServeMux()
	as := func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			ctx := authz.WithIdentity(r.Context(), id)
			if h.bearerToken != "" {
				ctx = authz.WithBearerToken(ctx, h.bearerToken)
			}
			next.ServeHTTP(w, r.WithContext(ctx))
		})
	}
	handler.Register(mux, as)
	h.mux = mux
	h.handler = handler
	return h
}

func (h *adminTestHarness) do(t *testing.T, method, path string, body any) *httptest.ResponseRecorder {
	t.Helper()
	var buf bytes.Buffer
	if body != nil {
		if err := json.NewEncoder(&buf).Encode(body); err != nil {
			t.Fatal(err)
		}
	}
	req := httptest.NewRequest(method, path, &buf)
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	h.mux.ServeHTTP(rec, req)
	return rec
}

func TestGetAdminSettingsAndCapabilities(t *testing.T) {
	oidcAdmin := authz.Identity{
		User:   "oidc:alice@example.com",
		Groups: []string{"oidc:admins", authz.GroupAuthenticated},
		Method: "oidc",
	}

	// Policy granting named ConfigMap/moonrake-settings rules (mirroring chart's settings-admin Role).
	settingsPolicy := authztest.Policy{
		{Subject: "oidc:admins", Verb: "get", Group: "", Resource: "configmaps", Namespace: "moonrake"},
		{Subject: "oidc:admins", Verb: "update", Group: "", Resource: "configmaps", Namespace: "moonrake"},
	}

	// Track the exact SubjectAccessReview resource names requested by GlobalCapabilities.
	h := newAdminTestHarness(t, oidcAdmin, "jwt-token", settingsPolicy, true, nil)
	var seenSARNames []string
	h.saCS.PrependReactor("create", "subjectaccessreviews", func(action k8stesting.Action) (bool, runtime.Object, error) {
		ca := action.(k8stesting.CreateAction)
		sar := ca.GetObject().(*authorizationv1.SubjectAccessReview)
		if sar.Spec.ResourceAttributes != nil && sar.Spec.ResourceAttributes.Resource == "configmaps" {
			seenSARNames = append(seenSARNames, sar.Spec.ResourceAttributes.Name)
		}
		return false, nil, nil
	})

	rec := h.do(t, http.MethodGet, "/api/admin/settings", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/admin/settings = %d (%s), want 200", rec.Code, rec.Body.String())
	}
	var got api.AdminSettingsResponse
	if err := json.NewDecoder(rec.Body).Decode(&got); err != nil {
		t.Fatal(err)
	}
	if got.KubeAuthMode != kube.AuthModeImpersonation ||
		!got.OIDCConfigured ||
		got.OIDCUsernamePrefix != "oidc:" ||
		got.OIDCGroupsPrefix != "oidc:" ||
		!got.ImpersonationAvailable {
		t.Fatalf("GET /api/admin/settings = %+v", got)
	}

	// GlobalCapabilities exposes admin.settings.read & admin.settings.manage
	// and preserves singleton resourceName "moonrake-settings".
	caps, err := h.handler.GlobalCapabilities(context.Background(), oidcAdmin)
	if err != nil {
		t.Fatalf("GlobalCapabilities: %v", err)
	}
	if !caps["admin.settings.read"] || !caps["admin.settings.manage"] {
		t.Fatalf("admin capabilities = %+v, want read=true manage=true", caps)
	}
	if len(seenSARNames) == 0 {
		t.Fatal("expected SAR queries for configmaps")
	}
	for _, name := range seenSARNames {
		if name != kube.SettingsConfigMapName {
			t.Errorf("SAR queried configmaps Name=%q, want %q", name, kube.SettingsConfigMapName)
		}
	}

	// Non-admin has both capabilities false and gets 403 on GET /api/admin/settings.
	nonAdminCaps, err := h.handler.GlobalCapabilities(context.Background(), alice)
	if err != nil {
		t.Fatalf("GlobalCapabilities(alice): %v", err)
	}
	if nonAdminCaps["admin.settings.read"] || nonAdminCaps["admin.settings.manage"] {
		t.Fatalf("non-admin capabilities = %+v, want both false", nonAdminCaps)
	}

	denied := newAdminTestHarness(t, alice, "jwt-token", nil, false, nil)
	if rec := denied.do(t, http.MethodGet, "/api/admin/settings", nil); rec.Code != http.StatusForbidden {
		t.Fatalf("non-admin GET /api/admin/settings = %d, want 403", rec.Code)
	}

	// When backend SA cannot impersonate users, impersonationAvailable is false.
	noImp := newAdminTestHarness(t, oidcAdmin, "jwt-token", settingsPolicy, false, nil)
	recNoImp := noImp.do(t, http.MethodGet, "/api/admin/settings", nil)
	if recNoImp.Code != http.StatusOK {
		t.Fatalf("noImp GET /api/admin/settings = %d", recNoImp.Code)
	}
	var gotNoImp api.AdminSettingsResponse
	_ = json.NewDecoder(recNoImp.Body).Decode(&gotNoImp)
	if gotNoImp.ImpersonationAvailable {
		t.Fatal("impersonationAvailable = true, want false when SA SSAR denies impersonate")
	}
}

func TestKubeAuthPreSwitchVerificationAndSwitch(t *testing.T) {
	oidcAdmin := authz.Identity{
		User:   "oidc:alice@example.com",
		Groups: []string{"oidc:admins", authz.GroupAuthenticated},
		Method: "oidc",
	}
	policy := authztest.Policy{
		{Subject: authz.GroupAdmins, Verb: authztest.Any, Group: authztest.Any, Resource: authztest.Any, Subresource: authztest.Any, Namespace: authztest.Any},
		{Subject: "oidc:admins", Verb: "get", Group: "", Resource: "configmaps", Namespace: "moonrake"},
		{Subject: "oidc:admins", Verb: "update", Group: "", Resource: "configmaps", Namespace: "moonrake"},
	}

	t.Run("rejects built-in admin without SSO", func(t *testing.T) {
		h := newAdminTestHarness(t, admin, "", policy, true, &bearerMock{})
		rec := h.do(t, http.MethodPost, "/api/admin/settings/kube-auth/test", nil)
		if rec.Code != http.StatusOK {
			t.Fatalf("test status = %d, want 200", rec.Code)
		}
		var res api.KubeAuthTestResponse
		_ = json.NewDecoder(rec.Body).Decode(&res)
		if res.OK || res.Error != "Sign in with SSO before testing token forwarding." {
			t.Fatalf("unexpected test response: %+v", res)
		}

		putRec := h.do(t, http.MethodPut, "/api/admin/settings/kube-auth", map[string]string{"mode": "tokenForwarding"})
		if putRec.Code != http.StatusBadRequest {
			t.Fatalf("PUT tokenForwarding as built-in admin = %d (%s), want 400", putRec.Code, putRec.Body.String())
		}
		if h.userWrites != 0 {
			t.Fatalf("expected 0 writes on failed switch, got %d", h.userWrites)
		}
	})

	t.Run("rejects unauthorized token from SelfSubjectReview", func(t *testing.T) {
		mock := &bearerMock{
			ssrErr: k8serrors.NewUnauthorized("invalid bearer token"),
		}
		h := newAdminTestHarness(t, oidcAdmin, "bad-jwt", policy, true, mock)
		rec := h.do(t, http.MethodPost, "/api/admin/settings/kube-auth/test", nil)
		var res api.KubeAuthTestResponse
		_ = json.NewDecoder(rec.Body).Decode(&res)
		if res.OK || !strings.Contains(res.Error, "Unauthorized") {
			t.Fatalf("expected Unauthorized error, got %+v", res)
		}
		if mock.seenToken != "bad-jwt" {
			t.Fatalf("bearer client got token %q, want %q", mock.seenToken, "bad-jwt")
		}
	})

	t.Run("rejects username and group prefix mismatch", func(t *testing.T) {
		for _, tc := range []struct {
			name        string
			clusterUser string
			clusterGrps []string
		}{
			{"wrong username prefix", "k8s:alice@example.com", []string{"oidc:admins", "system:authenticated"}},
			{"wrong username claim", "oidc:sub-999", []string{"oidc:admins", "system:authenticated"}},
			{"wrong groups prefix", "oidc:alice@example.com", []string{"k8s:admins", "system:authenticated"}},
			{"missing OIDC group", "oidc:alice@example.com", []string{"system:authenticated"}},
		} {
			t.Run(tc.name, func(t *testing.T) {
				mock := &bearerMock{
					clusterUser: tc.clusterUser,
					clusterGrps: tc.clusterGrps,
					ssarAllowed: true,
				}
				h := newAdminTestHarness(t, oidcAdmin, "valid-jwt", policy, true, mock)
				rec := h.do(t, http.MethodPost, "/api/admin/settings/kube-auth/test", nil)
				var res api.KubeAuthTestResponse
				_ = json.NewDecoder(rec.Body).Decode(&res)
				if res.OK || res.PrefixMatch || !res.IsAdmin || res.Error == "" {
					t.Fatalf("test response = %+v, want ok=false prefixMatch=false isAdmin=true", res)
				}

				putRec := h.do(t, http.MethodPut, "/api/admin/settings/kube-auth", map[string]string{"mode": "tokenForwarding"})
				if putRec.Code != http.StatusBadRequest {
					t.Fatalf("PUT = %d (%s), want 400", putRec.Code, putRec.Body.String())
				}
				if h.userWrites != 0 {
					t.Fatalf("ConfigMap written despite prefix mismatch")
				}
			})
		}
	})

	t.Run("rejects non-admin forwarded identity to prevent lockout", func(t *testing.T) {
		mock := &bearerMock{
			clusterUser: "oidc:alice@example.com",
			clusterGrps: []string{"oidc:admins", "system:authenticated"},
			ssarAllowed: false,
		}
		h := newAdminTestHarness(t, oidcAdmin, "valid-jwt", policy, true, mock)
		rec := h.do(t, http.MethodPost, "/api/admin/settings/kube-auth/test", nil)
		var res api.KubeAuthTestResponse
		_ = json.NewDecoder(rec.Body).Decode(&res)
		if res.OK || !res.PrefixMatch || res.IsAdmin || !strings.Contains(res.Error, "lock you out") {
			t.Fatalf("test response = %+v, want ok=false prefixMatch=true isAdmin=false", res)
		}

		putRec := h.do(t, http.MethodPut, "/api/admin/settings/kube-auth", map[string]string{"mode": "tokenForwarding"})
		if putRec.Code != http.StatusBadRequest {
			t.Fatalf("PUT = %d (%s), want 400", putRec.Code, putRec.Body.String())
		}
		if h.userWrites != 0 {
			t.Fatalf("ConfigMap written despite non-admin SSAR result")
		}
	})

	t.Run("passing verification allows switching to tokenForwarding and back", func(t *testing.T) {
		mock := &bearerMock{
			clusterUser: "oidc:alice@example.com",
			clusterGrps: []string{"oidc:admins", "oidc:extra-group", "system:authenticated"},
			ssarAllowed: true,
		}
		h := newAdminTestHarness(t, oidcAdmin, "valid-jwt", policy, true, mock)

		// 1. Test endpoint succeeds.
		testRec := h.do(t, http.MethodPost, "/api/admin/settings/kube-auth/test", nil)
		if testRec.Code != http.StatusOK {
			t.Fatalf("test status = %d (%s)", testRec.Code, testRec.Body.String())
		}
		var testRes api.KubeAuthTestResponse
		_ = json.NewDecoder(testRec.Body).Decode(&testRes)
		if !testRes.OK || !testRes.PrefixMatch || !testRes.IsAdmin || testRes.ClusterUsername != "oidc:alice@example.com" || testRes.Error != "" {
			t.Fatalf("test response = %+v, want passing verification", testRes)
		}

		// 2. PUT switches to tokenForwarding and writes ConfigMap via user client.
		putRec := h.do(t, http.MethodPut, "/api/admin/settings/kube-auth", map[string]string{"mode": "tokenForwarding"})
		if putRec.Code != http.StatusOK {
			t.Fatalf("PUT tokenForwarding = %d (%s), want 200", putRec.Code, putRec.Body.String())
		}
		var putRes api.AdminSettingsResponse
		_ = json.NewDecoder(putRec.Body).Decode(&putRes)
		if putRes.KubeAuthMode != kube.AuthModeTokenForwarding {
			t.Fatalf("PUT response mode = %q, want tokenForwarding", putRes.KubeAuthMode)
		}
		if h.userWrites != 1 {
			t.Fatalf("userWrites = %d, want 1", h.userWrites)
		}
		cm, err := h.userCS.CoreV1().ConfigMaps("moonrake").Get(context.Background(), kube.SettingsConfigMapName, metav1.GetOptions{})
		if err != nil || cm.Data[kube.SettingsKeyKubeAuthMode] != string(kube.AuthModeTokenForwarding) {
			t.Fatalf("userCS ConfigMap = %+v, %v", cm, err)
		}

		// 3. GET immediately reflects updated SettingsStore cache.
		getRec := h.do(t, http.MethodGet, "/api/admin/settings", nil)
		var getRes api.AdminSettingsResponse
		_ = json.NewDecoder(getRec.Body).Decode(&getRes)
		if getRes.KubeAuthMode != kube.AuthModeTokenForwarding {
			t.Fatalf("GET after switch = %q, want tokenForwarding", getRes.KubeAuthMode)
		}

		// 4. Switching back to impersonation updates ConfigMap via user client.
		backRec := h.do(t, http.MethodPut, "/api/admin/settings/kube-auth", map[string]string{"mode": "impersonation"})
		if backRec.Code != http.StatusOK {
			t.Fatalf("PUT impersonation = %d (%s), want 200", backRec.Code, backRec.Body.String())
		}
		if h.userWrites != 2 {
			t.Fatalf("userWrites after switch back = %d, want 2", h.userWrites)
		}
		cm, _ = h.userCS.CoreV1().ConfigMaps("moonrake").Get(context.Background(), kube.SettingsConfigMapName, metav1.GetOptions{})
		if cm.Data[kube.SettingsKeyKubeAuthMode] != string(kube.AuthModeImpersonation) {
			t.Fatalf("ConfigMap after switch back = %+v", cm.Data)
		}
	})

	t.Run("built-in admin Kubernetes writes return 403 while tokenForwarding is active", func(t *testing.T) {
		h := newAdminTestHarness(t, admin, "", policy, true, nil)
		_, err := h.saCS.CoreV1().ConfigMaps("moonrake").Create(context.Background(), &corev1.ConfigMap{
			ObjectMeta: metav1.ObjectMeta{Name: kube.SettingsConfigMapName, Namespace: "moonrake"},
			Data:       map[string]string{kube.SettingsKeyKubeAuthMode: string(kube.AuthModeTokenForwarding)},
		}, metav1.CreateOptions{})
		if err != nil {
			t.Fatal(err)
		}

		rec := h.do(t, http.MethodPut, "/api/admin/settings/kube-auth", map[string]string{"mode": "impersonation"})
		if rec.Code != http.StatusForbidden {
			t.Fatalf("built-in admin write in tokenForwarding mode = %d (%s), want 403", rec.Code, rec.Body.String())
		}
		if !strings.Contains(rec.Body.String(), "Token forwarding mode requires signing in with SSO") {
			t.Fatalf("unexpected 403 message: %s", rec.Body.String())
		}
	})
}
