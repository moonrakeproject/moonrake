package controller

import (
	"slices"
	"testing"

	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	utilruntime "k8s.io/apimachinery/pkg/util/runtime"
	clientgoscheme "k8s.io/client-go/kubernetes/scheme"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"

	v1alpha1 "github.com/moonrakeproject/moonrake/state/crd/api/v1alpha1"
)

func newFakePluginReconciler(t *testing.T) *PluginReconciler {
	t.Helper()
	scheme := runtime.NewScheme()
	utilruntime.Must(clientgoscheme.AddToScheme(scheme))
	utilruntime.Must(v1alpha1.AddToScheme(scheme))
	return &PluginReconciler{
		Client:            fake.NewClientBuilder().WithScheme(scheme).Build(),
		OperatorNamespace: "moonrake",
	}
}

func findEnvEgressRule(rules []networkingv1.NetworkPolicyEgressRule) *networkingv1.NetworkPolicyEgressRule {
	for i := range rules {
		rule := &rules[i]
		if len(rule.Ports) == 0 && len(rule.To) == 1 && rule.To[0].NamespaceSelector != nil {
			if rule.To[0].NamespaceSelector.MatchLabels[v1alpha1.LabelManagedBy] == v1alpha1.ManagedByValue {
				return rule
			}
		}
	}
	return nil
}

func hasDNSEgressRule(rules []networkingv1.NetworkPolicyEgressRule) bool {
	for _, rule := range rules {
		if len(rule.To) != 0 || len(rule.Ports) != 2 {
			continue
		}
		var hasUDP53, hasTCP53 bool
		for _, p := range rule.Ports {
			if p.Port == nil || p.Port.IntVal != 53 || p.Protocol == nil {
				continue
			}
			switch *p.Protocol {
			case corev1.ProtocolUDP:
				hasUDP53 = true
			case corev1.ProtocolTCP:
				hasTCP53 = true
			}
		}
		if hasUDP53 && hasTCP53 {
			return true
		}
	}
	return false
}

func hasUIBackendEgressRule(rules []networkingv1.NetworkPolicyEgressRule, opNS string) bool {
	for _, rule := range rules {
		if len(rule.To) != 1 || len(rule.Ports) != 1 {
			continue
		}
		peer := rule.To[0]
		p := rule.Ports[0]
		if p.Port != nil && p.Port.IntVal == uiBackendPort &&
			p.Protocol != nil && *p.Protocol == corev1.ProtocolTCP &&
			peer.NamespaceSelector != nil && peer.NamespaceSelector.MatchLabels[namespaceMetadataLabel] == opNS &&
			peer.PodSelector != nil && peer.PodSelector.MatchLabels[uiComponentLabelKey] == uiComponentLabelValue {
			return true
		}
	}
	return false
}

func TestReconcileNetworkPolicyScopeEgress(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name           string
		scope          v1alpha1.PluginScope
		approvedCaps   []v1alpha1.PluginCapability
		wantEnvEgress  bool
		wantProjectIn  []string
		wantUIEgress   bool
		wantRuleLength int
	}{
		{
			name:           "projects scope with empty slice omits env egress",
			scope:          v1alpha1.PluginScope{Type: v1alpha1.PluginScopeProjects, Projects: []string{}},
			approvedCaps:   []v1alpha1.PluginCapability{v1alpha1.PluginCapabilityComponentRead},
			wantEnvEgress:  false,
			wantUIEgress:   true,
			wantRuleLength: 2,
		},
		{
			name:           "projects scope with nil slice omits env egress",
			scope:          v1alpha1.PluginScope{Type: v1alpha1.PluginScopeProjects},
			wantEnvEgress:  false,
			wantUIEgress:   false,
			wantRuleLength: 1,
		},
		{
			name:           "projects scope with projects restricts env egress sorted",
			scope:          v1alpha1.PluginScope{Type: v1alpha1.PluginScopeProjects, Projects: []string{"beta", "alpha"}},
			wantEnvEgress:  true,
			wantProjectIn:  []string{"alpha", "beta"},
			wantUIEgress:   false,
			wantRuleLength: 2,
		},
		{
			name:           "cluster scope allows all environment namespaces",
			scope:          v1alpha1.PluginScope{Type: v1alpha1.PluginScopeCluster},
			wantEnvEgress:  true,
			wantUIEgress:   false,
			wantRuleLength: 2,
		},
		{
			name:           "empty default scope behaves like cluster scope",
			scope:          v1alpha1.PluginScope{},
			wantEnvEgress:  true,
			wantUIEgress:   false,
			wantRuleLength: 2,
		},
		{
			name:           "unknown scope type fails closed",
			scope:          v1alpha1.PluginScope{Type: v1alpha1.PluginScopeType("Unknown"), Projects: []string{"alpha"}},
			approvedCaps:   []v1alpha1.PluginCapability{v1alpha1.PluginCapabilityComponentRead},
			wantEnvEgress:  false,
			wantUIEgress:   true,
			wantRuleLength: 2,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			ctx := t.Context()
			r := newFakePluginReconciler(t)
			pluginNS := v1alpha1.PluginNamespace("demo")
			plugin := &v1alpha1.Plugin{
				ObjectMeta: metav1.ObjectMeta{Name: "demo"},
				Spec: v1alpha1.PluginSpec{
					Scope:                tc.scope,
					ApprovedCapabilities: tc.approvedCaps,
				},
			}

			if err := r.reconcileNetworkPolicy(ctx, plugin, pluginNS, DefaultPluginBackendPort); err != nil {
				t.Fatalf("reconcileNetworkPolicy: %v", err)
			}

			var np networkingv1.NetworkPolicy
			if err := r.Get(ctx, client.ObjectKey{Namespace: pluginNS, Name: PluginIsolationNetworkPolicyName}, &np); err != nil {
				t.Fatalf("get networkpolicy: %v", err)
			}

			if len(np.Spec.Egress) != tc.wantRuleLength {
				t.Fatalf("len(egress) = %d, want %d; egress=%+v", len(np.Spec.Egress), tc.wantRuleLength, np.Spec.Egress)
			}
			if !hasDNSEgressRule(np.Spec.Egress) {
				t.Fatalf("expected DNS egress rule to be retained, got %+v", np.Spec.Egress)
			}
			if gotUI := hasUIBackendEgressRule(np.Spec.Egress, "moonrake"); gotUI != tc.wantUIEgress {
				t.Fatalf("hasUIBackendEgressRule = %v, want %v; egress=%+v", gotUI, tc.wantUIEgress, np.Spec.Egress)
			}

			envRule := findEnvEgressRule(np.Spec.Egress)
			if !tc.wantEnvEgress {
				if envRule != nil {
					t.Fatalf("expected no environment egress rule, got %+v", envRule)
				}
				return
			}
			if envRule == nil {
				t.Fatalf("expected environment egress rule, got %+v", np.Spec.Egress)
			}

			sel := envRule.To[0].NamespaceSelector
			if sel.MatchLabels[v1alpha1.LabelManagedBy] != v1alpha1.ManagedByValue {
				t.Fatalf("unexpected matchLabels: %+v", sel.MatchLabels)
			}
			var hasEnvExists, hasProjectIn bool
			var projectValues []string
			for _, expr := range sel.MatchExpressions {
				switch expr.Key {
				case v1alpha1.LabelEnvironment:
					if expr.Operator == metav1.LabelSelectorOpExists {
						hasEnvExists = true
					}
				case v1alpha1.LabelProject:
					if expr.Operator == metav1.LabelSelectorOpIn {
						hasProjectIn = true
						projectValues = expr.Values
					}
				}
			}
			if !hasEnvExists {
				t.Fatalf("missing %s Exists selector: %+v", v1alpha1.LabelEnvironment, sel.MatchExpressions)
			}
			if len(tc.wantProjectIn) == 0 {
				if hasProjectIn {
					t.Fatalf("unexpected %s In selector for cluster scope: %+v", v1alpha1.LabelProject, sel.MatchExpressions)
				}
			} else if !hasProjectIn || !slices.Equal(projectValues, tc.wantProjectIn) {
				t.Fatalf("project selector = (%v, %v), want (true, %v)", hasProjectIn, projectValues, tc.wantProjectIn)
			}
		})
	}
}

func TestReconcileNetworkPolicyRevokeAllProjectsRemovesEnvEgress(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	r := newFakePluginReconciler(t)
	pluginNS := v1alpha1.PluginNamespace("revoke-scope")
	plugin := &v1alpha1.Plugin{
		ObjectMeta: metav1.ObjectMeta{Name: "revoke-scope"},
		Spec: v1alpha1.PluginSpec{
			Scope: v1alpha1.PluginScope{
				Type:     v1alpha1.PluginScopeProjects,
				Projects: []string{"alpha"},
			},
			ApprovedCapabilities: []v1alpha1.PluginCapability{v1alpha1.PluginCapabilityComponentRead},
		},
	}

	if err := r.reconcileNetworkPolicy(ctx, plugin, pluginNS, DefaultPluginBackendPort); err != nil {
		t.Fatalf("initial reconcileNetworkPolicy: %v", err)
	}

	var np networkingv1.NetworkPolicy
	key := client.ObjectKey{Namespace: pluginNS, Name: PluginIsolationNetworkPolicyName}
	if err := r.Get(ctx, key, &np); err != nil {
		t.Fatalf("get initial networkpolicy: %v", err)
	}
	if envRule := findEnvEgressRule(np.Spec.Egress); envRule == nil {
		t.Fatalf("expected initial environment egress rule, got %+v", np.Spec.Egress)
	}

	// Revoke all projects -> environment egress rule must be removed on reconcile.
	plugin.Spec.Scope.Projects = []string{}
	if err := r.reconcileNetworkPolicy(ctx, plugin, pluginNS, DefaultPluginBackendPort); err != nil {
		t.Fatalf("reconcileNetworkPolicy after revoking projects: %v", err)
	}

	if err := r.Get(ctx, key, &np); err != nil {
		t.Fatalf("get updated networkpolicy: %v", err)
	}
	if envRule := findEnvEgressRule(np.Spec.Egress); envRule != nil {
		t.Fatalf("expected environment egress rule to be removed when projects is empty, got %+v", envRule)
	}
	if !hasDNSEgressRule(np.Spec.Egress) {
		t.Fatalf("expected DNS egress rule to remain after revoking projects, got %+v", np.Spec.Egress)
	}
	if !hasUIBackendEgressRule(np.Spec.Egress, "moonrake") {
		t.Fatalf("expected UI backend egress rule to remain after revoking projects, got %+v", np.Spec.Egress)
	}
}

func TestPluginScopeAllowsProject(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name    string
		scope   v1alpha1.PluginScope
		project string
		want    bool
	}{
		{
			name:    "empty default allows project",
			scope:   v1alpha1.PluginScope{},
			project: "alpha",
			want:    true,
		},
		{
			name:    "cluster allows project",
			scope:   v1alpha1.PluginScope{Type: v1alpha1.PluginScopeCluster},
			project: "alpha",
			want:    true,
		},
		{
			name:    "projects allows listed project",
			scope:   v1alpha1.PluginScope{Type: v1alpha1.PluginScopeProjects, Projects: []string{"alpha", "beta"}},
			project: "beta",
			want:    true,
		},
		{
			name:    "projects denies unlisted project",
			scope:   v1alpha1.PluginScope{Type: v1alpha1.PluginScopeProjects, Projects: []string{"alpha"}},
			project: "beta",
			want:    false,
		},
		{
			name:    "projects with empty list denies all",
			scope:   v1alpha1.PluginScope{Type: v1alpha1.PluginScopeProjects, Projects: []string{}},
			project: "alpha",
			want:    false,
		},
		{
			name:    "unknown scope type fails closed even if project listed",
			scope:   v1alpha1.PluginScope{Type: v1alpha1.PluginScopeType("Unknown"), Projects: []string{"alpha"}},
			project: "alpha",
			want:    false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if got := pluginScopeAllowsProject(tc.scope, tc.project); got != tc.want {
				t.Fatalf("pluginScopeAllowsProject(%+v, %q) = %v, want %v", tc.scope, tc.project, got, tc.want)
			}
		})
	}
}
