package v1alpha1_test

import (
	"context"
	"errors"
	"io"
	"os"
	"strings"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	rbacv1 "k8s.io/api/rbac/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	utilyaml "k8s.io/apimachinery/pkg/util/yaml"
	"k8s.io/client-go/rest"
	"sigs.k8s.io/controller-runtime/pkg/client"

	v1alpha1 "github.com/moonrakeproject/moonrake/state/crd/api/v1alpha1"
)

const (
	testReleaseNamespace = "moonrake"
	testOperatorSA       = "moonrake"
	testUISA             = "moonrake-ui"
	testOperatorUser     = "system:serviceaccount:" + testReleaseNamespace + ":" + testOperatorSA
)

// TestChartAdmissionPolicies renders the templated ValidatingAdmissionPolicies
// from chart/templates/policy.yaml and verifies them against the envtest API
// server.
func TestChartAdmissionPolicies(t *testing.T) {
	ctx := t.Context()

	objs := renderChartPolicies(t)
	for _, obj := range objs {
		if err := k8s.Create(ctx, obj); err != nil {
			t.Fatalf("create %s %s: %v", obj.GetKind(), obj.GetName(), err)
		}
		o := obj.DeepCopy()
		t.Cleanup(func() {
			_ = k8s.Delete(context.Background(), o)
		})
	}

	opCfg := rest.CopyConfig(restCfg)
	opCfg.Impersonate = rest.ImpersonationConfig{
		UserName: testOperatorUser,
		Groups:   []string{"system:masters"},
	}
	opClient, err := client.New(opCfg, client.Options{Scheme: scheme})
	if err != nil {
		t.Fatalf("create operator impersonated client: %v", err)
	}

	// Ensure a "moonrake" namespace exists for forbidden-namespace tests.
	_ = k8s.Create(ctx, &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: testReleaseNamespace}})

	waitForChartPolicies(t, opClient)

	t.Run("moonrake-namespace-labels protects moonrake.io/plugin", func(t *testing.T) {
		nonOpNS := &corev1.Namespace{
			ObjectMeta: metav1.ObjectMeta{
				Name:   "moonrake-plugin-spoof",
				Labels: map[string]string{v1alpha1.LabelPlugin: "spoof"},
			},
		}
		assertRejected(t, k8s.Create(ctx, nonOpNS), "only the Moonrake operator may set")

		opNS := &corev1.Namespace{
			ObjectMeta: metav1.ObjectMeta{
				Name: "moonrake-plugin-real",
				Labels: map[string]string{
					v1alpha1.LabelManagedBy: v1alpha1.ManagedByValue,
					v1alpha1.LabelPlugin:    "real",
				},
			},
		}
		if err := opClient.Create(ctx, opNS); err != nil {
			t.Fatalf("operator creating plugin namespace: %v", err)
		}

		// Non-operator must not modify or remove the plugin label.
		var got corev1.Namespace
		if err := k8s.Get(ctx, client.ObjectKey{Name: opNS.Name}, &got); err != nil {
			t.Fatal(err)
		}
		got.Labels[v1alpha1.LabelPlugin] = "hijacked"
		assertRejected(t, k8s.Update(ctx, &got), "only the Moonrake operator may set")

		// Non-operator may still update unrelated labels/annotations.
		if err := k8s.Get(ctx, client.ObjectKey{Name: opNS.Name}, &got); err != nil {
			t.Fatal(err)
		}
		got.Labels["team"] = "platform"
		if err := k8s.Update(ctx, &got); err != nil {
			t.Fatalf("non-operator updating unrelated label on plugin namespace: %v", err)
		}
	})

	t.Run("moonrake-plugin-clusterrole-bounds", func(t *testing.T) {
		validCR := &rbacv1.ClusterRole{
			ObjectMeta: metav1.ObjectMeta{
				Name: "moonrake-plugin-postgres-deployer",
				Labels: map[string]string{
					v1alpha1.LabelPlugin:             "postgres",
					"moonrake.io/aggregate-to-admin": "true",
				},
			},
			Rules: []rbacv1.PolicyRule{{
				APIGroups: []string{"moonrake.io"},
				Resources: []string{"instances/plugin.postgres.backup", "instances/plugin.postgres.restore"},
				Verbs:     []string{"execute"},
			}},
		}
		if err := opClient.Create(ctx, validCR); err != nil {
			t.Fatalf("valid plugin ClusterRole rejected: %v", err)
		}

		badCases := []struct {
			name string
			cr   *rbacv1.ClusterRole
		}{
			{
				name: "missing plugin label with privileged rules",
				cr: &rbacv1.ClusterRole{
					ObjectMeta: metav1.ObjectMeta{
						Name: "plugin-cr-missing-label-privileged",
					},
					Rules: []rbacv1.PolicyRule{{
						APIGroups: []string{""},
						Resources: []string{"secrets"},
						Verbs:     []string{"get", "list", "watch"},
					}},
				},
			},
			{
				name: "missing plugin label with valid rules",
				cr: &rbacv1.ClusterRole{
					ObjectMeta: metav1.ObjectMeta{
						Name:   "plugin-cr-missing-label-valid-rules",
						Labels: map[string]string{v1alpha1.LabelManagedBy: v1alpha1.ManagedByValue},
					},
					Rules: []rbacv1.PolicyRule{{
						APIGroups: []string{"moonrake.io"},
						Resources: []string{"instances/plugin.postgres.backup"},
						Verbs:     []string{"execute"},
					}},
				},
			},
			{
				name: "empty plugin label",
				cr: &rbacv1.ClusterRole{
					ObjectMeta: metav1.ObjectMeta{
						Name:   "plugin-cr-empty-label",
						Labels: map[string]string{v1alpha1.LabelPlugin: ""},
					},
					Rules: []rbacv1.PolicyRule{{
						APIGroups: []string{"moonrake.io"},
						Resources: []string{"instances/plugin.postgres.backup"},
						Verbs:     []string{"execute"},
					}},
				},
			},
			{
				name: "aggregationRule disallowed",
				cr: &rbacv1.ClusterRole{
					ObjectMeta: metav1.ObjectMeta{
						Name:   "plugin-cr-aggregation",
						Labels: map[string]string{v1alpha1.LabelPlugin: "postgres"},
					},
					AggregationRule: &rbacv1.AggregationRule{
						ClusterRoleSelectors: []metav1.LabelSelector{{
							MatchLabels: map[string]string{"rbac.example.com/aggregate": "true"},
						}},
					},
				},
			},
			{
				name: "wrong apiGroup",
				cr: &rbacv1.ClusterRole{
					ObjectMeta: metav1.ObjectMeta{
						Name:   "plugin-cr-bad-group",
						Labels: map[string]string{v1alpha1.LabelPlugin: "postgres"},
					},
					Rules: []rbacv1.PolicyRule{{
						APIGroups: []string{""},
						Resources: []string{"instances/plugin.postgres.backup"},
						Verbs:     []string{"execute"},
					}},
				},
			},
			{
				name: "wrong verb",
				cr: &rbacv1.ClusterRole{
					ObjectMeta: metav1.ObjectMeta{
						Name:   "plugin-cr-bad-verb",
						Labels: map[string]string{v1alpha1.LabelPlugin: "postgres"},
					},
					Rules: []rbacv1.PolicyRule{{
						APIGroups: []string{"moonrake.io"},
						Resources: []string{"instances/plugin.postgres.backup"},
						Verbs:     []string{"update"},
					}},
				},
			},
			{
				name: "bad resource pattern",
				cr: &rbacv1.ClusterRole{
					ObjectMeta: metav1.ObjectMeta{
						Name:   "plugin-cr-bad-resource",
						Labels: map[string]string{v1alpha1.LabelPlugin: "postgres"},
					},
					Rules: []rbacv1.PolicyRule{{
						APIGroups: []string{"moonrake.io"},
						Resources: []string{"instances/plugin.*"},
						Verbs:     []string{"execute"},
					}},
				},
			},
			{
				name: "non-virtual resource",
				cr: &rbacv1.ClusterRole{
					ObjectMeta: metav1.ObjectMeta{
						Name:   "plugin-cr-non-virtual",
						Labels: map[string]string{v1alpha1.LabelPlugin: "postgres"},
					},
					Rules: []rbacv1.PolicyRule{{
						APIGroups: []string{"moonrake.io"},
						Resources: []string{"instances"},
						Verbs:     []string{"execute"},
					}},
				},
			},
		}
		for _, tc := range badCases {
			t.Run(tc.name, func(t *testing.T) {
				assertRejected(t, opClient.Create(ctx, tc.cr), "virtual instances/plugin.<plugin>.<action>")
			})
		}

		// Operator cannot strip the plugin label on update.
		var gotCR rbacv1.ClusterRole
		if err := opClient.Get(ctx, client.ObjectKey{Name: validCR.Name}, &gotCR); err != nil {
			t.Fatal(err)
		}
		delete(gotCR.Labels, v1alpha1.LabelPlugin)
		assertRejected(t, opClient.Update(ctx, &gotCR), "virtual instances/plugin.<plugin>.<action>")

		// Non-operator (e.g. cluster admin / Helm) can still create arbitrary ClusterRoles.
		adminCR := &rbacv1.ClusterRole{
			ObjectMeta: metav1.ObjectMeta{
				Name: "non-operator-clusterrole",
			},
			Rules: []rbacv1.PolicyRule{{
				APIGroups: []string{""},
				Resources: []string{"configmaps"},
				Verbs:     []string{"get"},
			}},
		}
		if err := k8s.Create(ctx, adminCR); err != nil {
			t.Fatalf("non-operator ClusterRole rejected: %v", err)
		}
		t.Cleanup(func() {
			_ = k8s.Delete(context.Background(), adminCR)
		})
	})

	t.Run("moonrake-plugin-rbac-bounds", func(t *testing.T) {
		pluginNS := v1alpha1.PluginNamespace("postgres")
		_ = opClient.Create(ctx, &corev1.Namespace{
			ObjectMeta: metav1.ObjectMeta{
				Name: pluginNS,
				Labels: map[string]string{
					v1alpha1.LabelManagedBy: v1alpha1.ManagedByValue,
					v1alpha1.LabelPlugin:    "postgres",
				},
			},
		})

		validRole := &rbacv1.Role{
			ObjectMeta: metav1.ObjectMeta{
				Name:      "moonrake-ui-plugin-token",
				Namespace: pluginNS,
				Labels:    map[string]string{v1alpha1.LabelPlugin: "postgres"},
			},
			Rules: []rbacv1.PolicyRule{{
				APIGroups:     []string{""},
				Resources:     []string{"secrets"},
				ResourceNames: []string{"moonrake-plugin-token"},
				Verbs:         []string{"get"},
			}},
		}
		if err := opClient.Create(ctx, validRole); err != nil {
			t.Fatalf("valid plugin UI token Role rejected: %v", err)
		}

		validBinding := &rbacv1.RoleBinding{
			ObjectMeta: metav1.ObjectMeta{
				Name:      "moonrake-ui-plugin-token",
				Namespace: pluginNS,
				Labels:    map[string]string{v1alpha1.LabelPlugin: "postgres"},
			},
			RoleRef: rbacv1.RoleRef{
				APIGroup: rbacv1.GroupName,
				Kind:     "Role",
				Name:     validRole.Name,
			},
			Subjects: []rbacv1.Subject{{
				Kind:      rbacv1.ServiceAccountKind,
				Name:      testUISA,
				Namespace: testReleaseNamespace,
			}},
		}
		if err := opClient.Create(ctx, validBinding); err != nil {
			t.Fatalf("valid plugin UI token RoleBinding rejected: %v", err)
		}

		// Disallowed namespaces: environment namespace, project namespace, another plugin namespace, default, kube-system, moonrake.
		for _, ns := range []string{"acme-staging", "acme", "moonrake-plugin-real", "default", "kube-system", testReleaseNamespace} {
			r := validRole.DeepCopy()
			r.Name = "bad-ns-role-" + ns
			r.Namespace = ns
			assertRejected(t, opClient.Create(ctx, r), "matching Moonrake plugin namespace")

			rb := validBinding.DeepCopy()
			rb.Name = "bad-ns-rb-" + ns
			rb.Namespace = ns
			assertRejected(t, opClient.Create(ctx, rb), "matching Moonrake plugin namespace")
		}

		// Role granting anything beyond get on <plugin>-token Secret must be rejected.
		badRoles := []struct {
			name  string
			rules []rbacv1.PolicyRule
		}{
			{
				name: "wildcard resource",
				rules: []rbacv1.PolicyRule{{
					APIGroups: []string{""},
					Resources: []string{"*"},
					Verbs:     []string{"get"},
				}},
			},
			{
				name: "wrong secret name",
				rules: []rbacv1.PolicyRule{{
					APIGroups:     []string{""},
					Resources:     []string{"secrets"},
					ResourceNames: []string{"other-secret"},
					Verbs:         []string{"get"},
				}},
			},
			{
				name: "extra verb",
				rules: []rbacv1.PolicyRule{{
					APIGroups:     []string{""},
					Resources:     []string{"secrets"},
					ResourceNames: []string{"moonrake-plugin-token"},
					Verbs:         []string{"get", "update"},
				}},
			},
			{
				name: "pods access",
				rules: []rbacv1.PolicyRule{{
					APIGroups: []string{""},
					Resources: []string{"pods"},
					Verbs:     []string{"get"},
				}},
			},
		}
		for _, tc := range badRoles {
			t.Run(tc.name, func(t *testing.T) {
				r := validRole.DeepCopy()
				r.Name = "bad-role-" + strings.ReplaceAll(tc.name, " ", "-")
				r.Rules = tc.rules
				assertRejected(t, opClient.Create(ctx, r), "plugin bearer-token Secret")
			})
		}

		// RoleBinding invalid subjects (plugins themselves never receive RBAC).
		badBindings := []struct {
			name     string
			subjects []rbacv1.Subject
		}{
			{
				name: "plugin service account subject",
				subjects: []rbacv1.Subject{{
					Kind:      rbacv1.ServiceAccountKind,
					Name:      "plugin-postgres",
					Namespace: pluginNS,
				}},
			},
			{
				name: "non-ServiceAccount subject",
				subjects: []rbacv1.Subject{{
					Kind:     rbacv1.UserKind,
					APIGroup: rbacv1.GroupName,
					Name:     "alice",
				}},
			},
			{
				name: "multiple subjects",
				subjects: []rbacv1.Subject{
					{Kind: rbacv1.ServiceAccountKind, Name: testUISA, Namespace: testReleaseNamespace},
					{Kind: rbacv1.ServiceAccountKind, Name: "extra", Namespace: testReleaseNamespace},
				},
			},
		}
		for _, tc := range badBindings {
			t.Run(tc.name, func(t *testing.T) {
				rb := validBinding.DeepCopy()
				rb.Name = "bad-rb-" + strings.ReplaceAll(tc.name, " ", "-")
				rb.Subjects = tc.subjects
				assertRejected(t, opClient.Create(ctx, rb), "Moonrake UI ServiceAccount in the release namespace")
			})
		}

		// RoleBinding invalid roleRef (cannot escalate to a ClusterRole or another Role).
		badRoleRefs := []struct {
			name    string
			roleRef rbacv1.RoleRef
		}{
			{
				name: "clusterrole escalation",
				roleRef: rbacv1.RoleRef{
					APIGroup: rbacv1.GroupName,
					Kind:     "ClusterRole",
					Name:     v1alpha1.RoleAdmin,
				},
			},
			{
				name: "clusterrole with token role name",
				roleRef: rbacv1.RoleRef{
					APIGroup: rbacv1.GroupName,
					Kind:     "ClusterRole",
					Name:     "moonrake-ui-plugin-token",
				},
			},
			{
				name: "different role name",
				roleRef: rbacv1.RoleRef{
					APIGroup: rbacv1.GroupName,
					Kind:     "Role",
					Name:     "some-other-role",
				},
			},
		}
		for _, tc := range badRoleRefs {
			t.Run(tc.name, func(t *testing.T) {
				rb := validBinding.DeepCopy()
				rb.ResourceVersion = ""
				rb.UID = ""
				rb.Name = "bad-roleref-" + strings.ReplaceAll(tc.name, " ", "-")
				rb.RoleRef = tc.roleRef
				assertRejected(t, opClient.Create(ctx, rb), "Role/moonrake-ui-plugin-token")
			})
		}

		// Omitting moonrake.io/plugin inside a plugin namespace must still be rejected.
		t.Run("unlabelled role in plugin namespace", func(t *testing.T) {
			r := &rbacv1.Role{
				ObjectMeta: metav1.ObjectMeta{
					Name:      "unlabelled-role",
					Namespace: pluginNS,
				},
				Rules: []rbacv1.PolicyRule{{
					APIGroups: []string{""},
					Resources: []string{"secrets"},
					Verbs:     []string{"get", "list"},
				}},
			}
			assertRejected(t, opClient.Create(ctx, r), "matching Moonrake plugin namespace")
		})
		t.Run("unlabelled rolebinding in plugin namespace", func(t *testing.T) {
			rb := &rbacv1.RoleBinding{
				ObjectMeta: metav1.ObjectMeta{
					Name:      "unlabelled-rb",
					Namespace: pluginNS,
				},
				RoleRef: rbacv1.RoleRef{
					APIGroup: rbacv1.GroupName,
					Kind:     "ClusterRole",
					Name:     v1alpha1.RoleAdmin,
				},
				Subjects: []rbacv1.Subject{{
					Kind:      rbacv1.ServiceAccountKind,
					Name:      "plugin-postgres",
					Namespace: pluginNS,
				}},
			}
			assertRejected(t, opClient.Create(ctx, rb), "matching Moonrake plugin namespace")
		})

		// Non-plugin RBAC managed by AccessReconciler / InstanceReconciler in
		// project/environment namespaces must remain allowed.
		t.Run("operator non-plugin RBAC in environment namespace allowed", func(t *testing.T) {
			envRole := &rbacv1.Role{
				ObjectMeta: metav1.ObjectMeta{
					Name:      "moonrake-ui-outputs-api",
					Namespace: "acme-staging",
					Labels: map[string]string{
						v1alpha1.LabelManagedBy:   v1alpha1.ManagedByValue,
						v1alpha1.LabelProject:     "acme",
						v1alpha1.LabelEnvironment: "staging",
					},
				},
				Rules: []rbacv1.PolicyRule{{
					APIGroups:     []string{""},
					Resources:     []string{"secrets"},
					ResourceNames: []string{"api-outputs"},
					Verbs:         []string{"get"},
				}},
			}
			if err := opClient.Create(ctx, envRole); err != nil {
				t.Fatalf("operator non-plugin Role in env namespace rejected: %v", err)
			}
			t.Cleanup(func() {
				_ = opClient.Delete(context.Background(), envRole)
			})

			envRB := &rbacv1.RoleBinding{
				ObjectMeta: metav1.ObjectMeta{
					Name:      "moonrake-project-alice-viewer",
					Namespace: "acme-staging",
					Labels: map[string]string{
						v1alpha1.LabelManagedBy:  v1alpha1.ManagedByValue,
						v1alpha1.LabelProject:    "acme",
						v1alpha1.LabelPropagated: "true",
					},
				},
				RoleRef: rbacv1.RoleRef{
					APIGroup: rbacv1.GroupName,
					Kind:     "ClusterRole",
					Name:     v1alpha1.RoleViewer,
				},
				Subjects: []rbacv1.Subject{{
					Kind:     rbacv1.UserKind,
					APIGroup: rbacv1.GroupName,
					Name:     "alice",
				}},
			}
			if err := opClient.Create(ctx, envRB); err != nil {
				t.Fatalf("operator non-plugin RoleBinding in env namespace rejected: %v", err)
			}
			t.Cleanup(func() {
				_ = opClient.Delete(context.Background(), envRB)
			})
		})
	})

	t.Run("moonrake-environment-namespace protects Changesets", func(t *testing.T) {
		for _, ns := range []string{"default", "acme", testReleaseNamespace} {
			cs := &v1alpha1.Changeset{
				ObjectMeta: metav1.ObjectMeta{
					Name:      "pending",
					Namespace: ns,
				},
				Spec: v1alpha1.ChangesetSpec{
					Changes: []v1alpha1.StagedChange{{
						Kind:      v1alpha1.StagedChangeKindComponent,
						Name:      "api",
						Operation: v1alpha1.StagedChangeUpdate,
					}},
				},
			}
			assertRejected(t, k8s.Create(ctx, cs), "must be created in a Moonrake environment namespace")
		}

		valid := &v1alpha1.Changeset{
			ObjectMeta: metav1.ObjectMeta{
				Name:      v1alpha1.ChangesetPendingName,
				Namespace: "acme-production",
			},
			Spec: v1alpha1.ChangesetSpec{
				Changes: []v1alpha1.StagedChange{{
					Kind:      v1alpha1.StagedChangeKindComponent,
					Name:      "api",
					Operation: v1alpha1.StagedChangeCreate,
				}},
			},
		}
		if err := k8s.Create(ctx, valid); err != nil {
			t.Fatalf("valid Changeset in environment namespace rejected: %v", err)
		}
		t.Cleanup(func() {
			_ = k8s.Delete(context.Background(), valid)
		})
	})
}

func renderChartPolicies(t *testing.T) []*unstructured.Unstructured {
	t.Helper()
	raw, err := os.ReadFile("../../../../runtimes/kubernetes/chart/templates/policy.yaml")
	if err != nil {
		t.Fatal(err)
	}
	text := string(raw)
	// Strip the leading Helm Files.Glob loop (those static policies are already
	// installed from config/policy in TestMain).
	const marker = "{{- end }}"
	if idx := strings.Index(text, marker); idx >= 0 {
		text = text[idx+len(marker):]
	}
	replacer := strings.NewReplacer(
		`{{- include "moonrake.labels" . | nindent 4 }}`, `app.kubernetes.io/name: moonrake`,
		`{{ .Release.Namespace }}`, testReleaseNamespace,
		`{{ include "moonrake.serviceAccountName" . }}`, testOperatorSA,
		`{{ include "moonrake.ui.fullname" . }}`, testUISA,
	)
	rendered := replacer.Replace(text)

	var objs []*unstructured.Unstructured
	dec := utilyaml.NewYAMLOrJSONDecoder(strings.NewReader(rendered), 4096)
	for {
		var m map[string]any
		err := dec.Decode(&m)
		if errors.Is(err, io.EOF) {
			return objs
		}
		if err != nil {
			t.Fatalf("decode rendered chart policy.yaml: %v\n%s", err, rendered)
		}
		if m != nil {
			objs = append(objs, &unstructured.Unstructured{Object: m})
		}
	}
}

func waitForChartPolicies(t *testing.T, opClient client.Client) {
	t.Helper()
	ctx := t.Context()
	deadline := time.Now().Add(time.Minute)
	for time.Now().Before(deadline) {
		nsErr := k8s.Create(ctx, &corev1.Namespace{
			ObjectMeta: metav1.ObjectMeta{
				Name:   "policy-probe-ns",
				Labels: map[string]string{v1alpha1.LabelPlugin: "probe"},
			},
		})
		if nsErr == nil {
			_ = k8s.Delete(ctx, &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: "policy-probe-ns"}})
		}
		crErr := opClient.Create(ctx, &rbacv1.ClusterRole{
			ObjectMeta: metav1.ObjectMeta{
				Name:   "policy-probe-cr",
				Labels: map[string]string{v1alpha1.LabelPlugin: "probe"},
			},
			Rules: []rbacv1.PolicyRule{{APIGroups: []string{""}, Resources: []string{"pods"}, Verbs: []string{"get"}}},
		})
		if crErr == nil {
			_ = opClient.Delete(ctx, &rbacv1.ClusterRole{ObjectMeta: metav1.ObjectMeta{Name: "policy-probe-cr"}})
		}
		rbErr := opClient.Create(ctx, &rbacv1.Role{
			ObjectMeta: metav1.ObjectMeta{
				Name:      "policy-probe-role",
				Namespace: "default",
				Labels:    map[string]string{v1alpha1.LabelPlugin: "probe"},
			},
			Rules: []rbacv1.PolicyRule{{APIGroups: []string{""}, Resources: []string{"pods"}, Verbs: []string{"get"}}},
		})
		if rbErr == nil {
			_ = opClient.Delete(ctx, &rbacv1.Role{ObjectMeta: metav1.ObjectMeta{Name: "policy-probe-role", Namespace: "default"}})
		}
		if nsErr != nil && strings.Contains(nsErr.Error(), "only the Moonrake operator") &&
			crErr != nil && strings.Contains(crErr.Error(), "virtual instances/plugin") &&
			rbErr != nil && strings.Contains(rbErr.Error(), "matching Moonrake plugin namespace") {
			return
		}
		time.Sleep(250 * time.Millisecond)
	}
	t.Fatal("chart admission policies not enforced after a minute")
}
