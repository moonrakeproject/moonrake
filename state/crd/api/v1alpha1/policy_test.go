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
	apiextensionsv1 "k8s.io/apiextensions-apiserver/pkg/apis/apiextensions/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/types"
	utilyaml "k8s.io/apimachinery/pkg/util/yaml"
	"k8s.io/client-go/rest"
	"k8s.io/utils/ptr"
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

	t.Run("moonrake-instance-deployer-fields", func(t *testing.T) {
		const (
			envNS      = "acme-staging"
			samplePin  = "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
			samplePin2 = "sha256:fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210"
			msgEditor  = "users without update permission on instances"
			msgDeploy  = "requires update permission on instances/deploy or instances"
			msgScale   = "requires update permission on instances/scale or instances"
		)

		// Full instance with every spec field populated, so we verify both that
		// leaving complex fields untouched succeeds on deployer patches and that
		// mutating or clearing any of them is denied.
		fullInst := &v1alpha1.Instance{
			ObjectMeta: metav1.ObjectMeta{
				Name:      "vap-full",
				Namespace: envNS,
				Annotations: map[string]string{
					v1alpha1.AnnotationResolveRequested: "initial-req",
				},
			},
			Spec: v1alpha1.InstanceSpec{
				Component:     "vap-full",
				Provider:      "core",
				Release:       v1alpha1.Release{Type: v1alpha1.ReleaseTrack, Config: &v1alpha1.ReleaseConfig{Tag: "main"}},
				SchemaVersion: 1,
				Settings:      &apiextensionsv1.JSON{Raw: []byte(`{"version":"16","nested":{"flags":[1,"a"],"enabled":true}}`)},
				Replicas:      ptr.To[int32](1),
				Resources: &v1alpha1.Resources{
					CPU:    ptr.To(resource.MustParse("250m")),
					Memory: ptr.To(resource.MustParse("256Mi")),
				},
				Env: []v1alpha1.EnvVar{
					{Name: "MODE", Value: ptr.To("prod")},
					{Name: "SECRET_KEY", ValueFrom: &v1alpha1.EnvVarSource{
						SecretRef: &v1alpha1.SecretKeyRef{Name: "app-secret", Key: "key"},
					}},
				},
				Domains: []string{"web.example.com"},
			},
		}
		if err := k8s.Create(ctx, fullInst); err != nil {
			t.Fatalf("create full instance: %v", err)
		}
		t.Cleanup(func() { _ = k8s.Delete(context.Background(), fullInst) })

		// Minimal instance with optional fields omitted, to test adding fields from unset.
		minInst := &v1alpha1.Instance{
			ObjectMeta: metav1.ObjectMeta{
				Name:      "vap-minimal",
				Namespace: envNS,
			},
			Spec: v1alpha1.InstanceSpec{
				Component: "vap-minimal",
			},
		}
		if err := k8s.Create(ctx, minInst); err != nil {
			t.Fatalf("create minimal instance: %v", err)
		}
		t.Cleanup(func() { _ = k8s.Delete(context.Background(), minInst) })

		// Bind test identities with least-privilege RBAC in acme-staging.
		deployerClient := bindUserInNamespace(t, envNS, "alice-deployer", []rbacv1.PolicyRule{
			{APIGroups: []string{v1alpha1.GroupVersion.Group}, Resources: []string{"instances"}, Verbs: []string{"get", "list", "watch", "patch"}},
			{APIGroups: []string{v1alpha1.GroupVersion.Group}, Resources: []string{"instances/deploy", "instances/scale"}, Verbs: []string{"update"}},
		})
		editorClient := bindUserInNamespace(t, envNS, "bob-editor", []rbacv1.PolicyRule{
			{APIGroups: []string{v1alpha1.GroupVersion.Group}, Resources: []string{"instances"}, Verbs: []string{"get", "list", "watch", "update", "patch"}},
		})
		deployOnlyClient := bindUserInNamespace(t, envNS, "carol-deploy-only", []rbacv1.PolicyRule{
			{APIGroups: []string{v1alpha1.GroupVersion.Group}, Resources: []string{"instances"}, Verbs: []string{"get", "patch"}},
			{APIGroups: []string{v1alpha1.GroupVersion.Group}, Resources: []string{"instances/deploy"}, Verbs: []string{"update"}},
		})
		scaleOnlyClient := bindUserInNamespace(t, envNS, "dave-scale-only", []rbacv1.PolicyRule{
			{APIGroups: []string{v1alpha1.GroupVersion.Group}, Resources: []string{"instances"}, Verbs: []string{"get", "patch"}},
			{APIGroups: []string{v1alpha1.GroupVersion.Group}, Resources: []string{"instances/scale"}, Verbs: []string{"update"}},
		})
		patchOnlyClient := bindUserInNamespace(t, envNS, "eve-patch-only", []rbacv1.PolicyRule{
			{APIGroups: []string{v1alpha1.GroupVersion.Group}, Resources: []string{"instances"}, Verbs: []string{"get", "patch"}},
		})
		namedEditorClient := bindUserInNamespace(t, envNS, "frank-named-editor", []rbacv1.PolicyRule{
			{APIGroups: []string{v1alpha1.GroupVersion.Group}, Resources: []string{"instances"}, ResourceNames: []string{fullInst.Name}, Verbs: []string{"get", "update", "patch"}},
			{APIGroups: []string{v1alpha1.GroupVersion.Group}, Resources: []string{"instances"}, ResourceNames: []string{minInst.Name}, Verbs: []string{"get", "patch"}},
		})
		// Operator SA without system:masters and with only patch permission proves
		// the explicit operator ServiceAccount username exemption works.
		opPatchClient := bindUserInNamespace(t, envNS, testOperatorUser, []rbacv1.PolicyRule{
			{APIGroups: []string{v1alpha1.GroupVersion.Group}, Resources: []string{"instances"}, Verbs: []string{"get", "patch"}},
		})

		patchRaw := func(cl client.Client, name, body string) error {
			obj := &v1alpha1.Instance{ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: envNS}}
			return cl.Patch(ctx, obj, client.RawPatch(types.MergePatchType, []byte(body)))
		}

		t.Run("deployer allowed patches on full instance", func(t *testing.T) {
			allowed := []struct {
				name  string
				patch string
			}{
				{
					name:  "promote pin release with last-actor",
					patch: `{"metadata":{"annotations":{"moonrake.io/last-actor":"alice-deployer"}},"spec":{"release":{"type":"pin","config":{"tag":null,"digest":"` + samplePin + `"}}}}`,
				},
				{
					name:  "switch back to track release",
					patch: `{"spec":{"release":{"type":"track","config":{"digest":null,"tag":"main"}}}}`,
				},
				{
					name:  "scale replicas up with last-actor",
					patch: `{"metadata":{"annotations":{"moonrake.io/last-actor":"alice-deployer"}},"spec":{"replicas":3}}`,
				},
				{
					name:  "clear replicas",
					patch: `{"spec":{"replicas":null}}`,
				},
				{
					name:  "redeploy resolve-requested annotation",
					patch: `{"metadata":{"annotations":{"moonrake.io/resolve-requested":"redeploy-1","moonrake.io/last-actor":"alice-deployer"}}}`,
				},
			}
			for _, tc := range allowed {
				t.Run(tc.name, func(t *testing.T) {
					if err := patchRaw(deployerClient, fullInst.Name, tc.patch); err != nil {
						t.Fatalf("deployer patch %s unexpectedly rejected: %v", tc.name, err)
					}
				})
			}
		})

		t.Run("deployer allowed patches on minimal instance", func(t *testing.T) {
			if err := patchRaw(deployerClient, minInst.Name, `{"spec":{"replicas":2}}`); err != nil {
				t.Fatalf("deployer setting replicas on minimal instance rejected: %v", err)
			}
			if err := patchRaw(deployerClient, minInst.Name, `{"spec":{"release":{"type":"track","config":{"tag":"v1"}}}}`); err != nil {
				t.Fatalf("deployer setting release on minimal instance rejected: %v", err)
			}
			if err := patchRaw(deployerClient, minInst.Name, `{"metadata":{"annotations":{"moonrake.io/resolve-requested":"min-1"}}}`); err != nil {
				t.Fatalf("deployer setting resolve-requested on minimal instance rejected: %v", err)
			}
		})

		t.Run("deployer denied mutating or clearing editor fields on full instance", func(t *testing.T) {
			denied := []struct {
				name    string
				patch   string
				wantErr string
			}{
				{name: "modify env", patch: `{"spec":{"env":[{"name":"MODE","value":"pwned"}]}}`, wantErr: msgEditor},
				{name: "clear env", patch: `{"spec":{"env":null}}`, wantErr: msgEditor},
				{name: "modify domains", patch: `{"spec":{"domains":["evil.example.com"]}}`, wantErr: msgEditor},
				{name: "clear domains", patch: `{"spec":{"domains":null}}`, wantErr: msgEditor},
				{name: "modify resources", patch: `{"spec":{"resources":{"cpu":"2","memory":"4Gi"}}}`, wantErr: msgEditor},
				{name: "clear resources", patch: `{"spec":{"resources":null}}`, wantErr: msgEditor},
				{name: "modify settings value", patch: `{"spec":{"settings":{"version":"17","nested":{"flags":[1,"a"],"enabled":true}}}}`, wantErr: msgEditor},
				{name: "change settings JSON shape", patch: `{"spec":{"settings":{"version":17}}}`, wantErr: msgEditor},
				{name: "clear settings", patch: `{"spec":{"settings":null}}`, wantErr: msgEditor},
				{name: "modify provider", patch: `{"spec":{"provider":"cnpg"}}`, wantErr: msgEditor},
				{name: "clear provider", patch: `{"spec":{"provider":null}}`, wantErr: msgEditor},
				{name: "modify schemaVersion", patch: `{"spec":{"schemaVersion":2}}`, wantErr: msgEditor},
				{name: "clear schemaVersion", patch: `{"spec":{"schemaVersion":null}}`, wantErr: msgEditor},
				{name: "modify component", patch: `{"spec":{"component":"other"}}`, wantErr: "immutable"},
				{name: "combined allowed replicas and disallowed env", patch: `{"spec":{"replicas":5,"env":[{"name":"INJECT","value":"1"}]}}`, wantErr: msgEditor},
			}
			for _, tc := range denied {
				t.Run(tc.name, func(t *testing.T) {
					assertRejected(t, patchRaw(deployerClient, fullInst.Name, tc.patch), tc.wantErr)
				})
			}
		})

		t.Run("deployer denied adding editor fields on minimal instance", func(t *testing.T) {
			denied := []struct {
				name  string
				patch string
			}{
				{name: "add env", patch: `{"spec":{"env":[{"name":"A","value":"1"}]}}`},
				{name: "add domains", patch: `{"spec":{"domains":["a.example.com"]}}`},
				{name: "add resources", patch: `{"spec":{"resources":{"cpu":"500m"}}}`},
				{name: "add settings", patch: `{"spec":{"settings":{"foo":"bar"}}}`},
				{name: "add provider", patch: `{"spec":{"provider":"cnpg"}}`},
				{name: "add schemaVersion", patch: `{"spec":{"schemaVersion":1}}`},
			}
			for _, tc := range denied {
				t.Run(tc.name, func(t *testing.T) {
					assertRejected(t, patchRaw(deployerClient, minInst.Name, tc.patch), msgEditor)
				})
			}
		})

		t.Run("deploy-only user can deploy but cannot scale or edit", func(t *testing.T) {
			if err := patchRaw(deployOnlyClient, fullInst.Name, `{"spec":{"release":{"type":"pin","config":{"tag":null,"digest":"`+samplePin2+`"}}}}`); err != nil {
				t.Fatalf("deploy-only release patch rejected: %v", err)
			}
			if err := patchRaw(deployOnlyClient, fullInst.Name, `{"metadata":{"annotations":{"moonrake.io/resolve-requested":"deploy-only-1"}}}`); err != nil {
				t.Fatalf("deploy-only resolve-requested patch rejected: %v", err)
			}
			assertRejected(t, patchRaw(deployOnlyClient, fullInst.Name, `{"spec":{"replicas":4}}`), msgScale)
			assertRejected(t, patchRaw(deployOnlyClient, fullInst.Name, `{"spec":{"env":[{"name":"X","value":"1"}]}}`), msgEditor)
		})

		t.Run("scale-only user can scale but cannot deploy or edit", func(t *testing.T) {
			if err := patchRaw(scaleOnlyClient, fullInst.Name, `{"spec":{"replicas":4}}`); err != nil {
				t.Fatalf("scale-only replicas patch rejected: %v", err)
			}
			assertRejected(t, patchRaw(scaleOnlyClient, fullInst.Name, `{"spec":{"release":{"type":"track","config":{"digest":null,"tag":"v2"}}}}`), msgDeploy)
			assertRejected(t, patchRaw(scaleOnlyClient, fullInst.Name, `{"metadata":{"annotations":{"moonrake.io/resolve-requested":"scale-only-1"}}}`), msgDeploy)
			assertRejected(t, patchRaw(scaleOnlyClient, fullInst.Name, `{"spec":{"domains":["s.example.com"]}}`), msgEditor)
		})

		t.Run("patch-only user without subresources cannot mutate any protected field", func(t *testing.T) {
			assertRejected(t, patchRaw(patchOnlyClient, fullInst.Name, `{"spec":{"release":{"type":"track","config":{"digest":null,"tag":"v3"}}}}`), msgDeploy)
			assertRejected(t, patchRaw(patchOnlyClient, fullInst.Name, `{"metadata":{"annotations":{"moonrake.io/resolve-requested":"patch-only-1"}}}`), msgDeploy)
			assertRejected(t, patchRaw(patchOnlyClient, fullInst.Name, `{"spec":{"replicas":9}}`), msgScale)
			assertRejected(t, patchRaw(patchOnlyClient, fullInst.Name, `{"spec":{"env":[{"name":"X","value":"1"}]}}`), msgEditor)
		})

		t.Run("editor with instances update can mutate all fields", func(t *testing.T) {
			patch := `{"metadata":{"annotations":{"moonrake.io/resolve-requested":"editor-1"}},"spec":{"provider":"cnpg","schemaVersion":2,"settings":{"version":"17"},"replicas":2,"resources":{"cpu":"500m","memory":"512Mi"},"env":[{"name":"MODE","value":"staging"}],"domains":["staging.example.com"],"release":{"type":"track","config":{"digest":null,"tag":"v2"}}}}`
			if err := patchRaw(editorClient, fullInst.Name, patch); err != nil {
				t.Fatalf("editor patch rejected: %v", err)
			}
		})

		t.Run("operator SA can mutate editor fields even without update RBAC", func(t *testing.T) {
			patch := `{"spec":{"schemaVersion":3,"settings":{"version":"18"},"env":[{"name":"MANAGED","value":"true"}]}}`
			if err := patchRaw(opPatchClient, fullInst.Name, patch); err != nil {
				t.Fatalf("operator SA patch rejected: %v", err)
			}
		})

		t.Run("resource-named update permission scopes to named instance only", func(t *testing.T) {
			if err := patchRaw(namedEditorClient, fullInst.Name, `{"spec":{"domains":["named.example.com"]}}`); err != nil {
				t.Fatalf("named editor patch on allowed instance rejected: %v", err)
			}
			assertRejected(t, patchRaw(namedEditorClient, minInst.Name, `{"spec":{"domains":["other.example.com"]}}`), msgEditor)
		})
	})
}

func bindUserInNamespace(t *testing.T, ns, username string, rules []rbacv1.PolicyRule) client.Client {
	t.Helper()
	ctx := t.Context()
	safeName := "vap-test-" + strings.NewReplacer(":", "-", "_", "-").Replace(username)
	role := &rbacv1.Role{
		ObjectMeta: metav1.ObjectMeta{Name: safeName, Namespace: ns},
		Rules:      rules,
	}
	if err := k8s.Create(ctx, role); err != nil {
		t.Fatalf("create role %s: %v", safeName, err)
	}
	t.Cleanup(func() { _ = k8s.Delete(context.Background(), role) })

	rb := &rbacv1.RoleBinding{
		ObjectMeta: metav1.ObjectMeta{Name: safeName, Namespace: ns},
		RoleRef: rbacv1.RoleRef{
			APIGroup: rbacv1.GroupName,
			Kind:     "Role",
			Name:     role.Name,
		},
		Subjects: []rbacv1.Subject{{
			Kind:     rbacv1.UserKind,
			APIGroup: rbacv1.GroupName,
			Name:     username,
		}},
	}
	if err := k8s.Create(ctx, rb); err != nil {
		t.Fatalf("create rolebinding %s: %v", safeName, err)
	}
	t.Cleanup(func() { _ = k8s.Delete(context.Background(), rb) })

	cfg := rest.CopyConfig(restCfg)
	cfg.Impersonate = rest.ImpersonationConfig{UserName: username}
	cl, err := client.New(cfg, client.Options{Scheme: scheme})
	if err != nil {
		t.Fatalf("create impersonated client for %s: %v", username, err)
	}
	return cl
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

	probeInst := &v1alpha1.Instance{
		ObjectMeta: metav1.ObjectMeta{Name: "policy-probe-inst", Namespace: "acme-staging"},
		Spec:       v1alpha1.InstanceSpec{Component: "policy-probe-inst"},
	}
	if err := k8s.Create(ctx, probeInst); err != nil {
		t.Fatalf("create probe instance: %v", err)
	}
	t.Cleanup(func() { _ = k8s.Delete(context.Background(), probeInst) })

	probeDeployer := bindUserInNamespace(t, "acme-staging", "policy-probe-deployer", []rbacv1.PolicyRule{
		{APIGroups: []string{v1alpha1.GroupVersion.Group}, Resources: []string{"instances"}, Verbs: []string{"get", "patch"}},
	})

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
		instErr := probeDeployer.Patch(ctx, &v1alpha1.Instance{
			ObjectMeta: metav1.ObjectMeta{Name: probeInst.Name, Namespace: probeInst.Namespace},
		}, client.RawPatch(types.MergePatchType, []byte(`{"spec":{"provider":"probe"}}`)))
		if instErr == nil {
			_ = k8s.Patch(ctx, &v1alpha1.Instance{
				ObjectMeta: metav1.ObjectMeta{Name: probeInst.Name, Namespace: probeInst.Namespace},
			}, client.RawPatch(types.MergePatchType, []byte(`{"spec":{"provider":null}}`)))
		}
		if nsErr != nil && strings.Contains(nsErr.Error(), "only the Moonrake operator") &&
			crErr != nil && strings.Contains(crErr.Error(), "virtual instances/plugin") &&
			rbErr != nil && strings.Contains(rbErr.Error(), "matching Moonrake plugin namespace") &&
			instErr != nil && strings.Contains(instErr.Error(), "users without update permission on instances") {
			return
		}
		time.Sleep(250 * time.Millisecond)
	}
	t.Fatal("chart admission policies not enforced after a minute")
}
