package controller_test

import (
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	rbacv1 "k8s.io/api/rbac/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/utils/ptr"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/controller/controllerutil"

	"github.com/moonrakeproject/moonrake/packages/core/oci"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
	"github.com/moonrakeproject/moonrake/runtimes/kubernetes/operator/internal/controller"
	v1alpha1 "github.com/moonrakeproject/moonrake/state/crd/api/v1alpha1"
)

func pushTestPlugin(t *testing.T, repoTag string, manifest *oci.Manifest) (ref, digest string) {
	t.Helper()
	input := oci.ArtifactInput{Manifest: manifest}
	ref = registryHost + "/" + repoTag
	var err error
	digest, err = oci.Push(t.Context(), ref, input, oci.PushOptions{Insecure: true})
	if err != nil {
		t.Fatalf("push plugin %s: %v", ref, err)
	}
	return ref, digest
}

func patchPlugin(t *testing.T, plugin *v1alpha1.Plugin, mutate func(*v1alpha1.Plugin)) {
	t.Helper()
	ctx := t.Context()
	if err := k8s.Get(ctx, client.ObjectKeyFromObject(plugin), plugin); err != nil {
		t.Fatal(err)
	}
	base := plugin.DeepCopy()
	mutate(plugin)
	if err := k8s.Patch(ctx, plugin, client.MergeFrom(base)); err != nil {
		t.Fatal(err)
	}
}

func TestPluginLifecycleAndScopeShrink(t *testing.T) {
	ctx := t.Context()
	newProject(t, "plug-a", "production")
	newProject(t, "plug-b", "production")

	manifest := &oci.Manifest{
		Name:             "demo",
		DisplayName:      "Demo Plugin",
		Description:      "Demo component types and actions",
		Version:          "1.0.0",
		PluginAPIVersion: "1.0",
		UIEntry:          "entry.js",
		Backend: &oci.BackendManifest{
			Image:      "ghcr.io/moonrakeproject/plugin-demo-backend:1.0.0",
			Port:       9090,
			HealthPath: "/healthz",
		},
		ComponentTypes: []oci.ComponentTypeManifest{
			{
				ID:            "postgres",
				DisplayName:   "PostgreSQL",
				SchemaVersion: 1,
				Workload:      oci.WorkloadSpec{Kind: oci.WorkloadKindStateful, Image: "postgres:16"},
			},
		},
		Panels: []oci.PanelManifest{
			{ID: "metrics", Title: "Metrics", ComponentTypes: []string{"postgres"}},
		},
		Actions: []oci.ActionManifest{
			{ID: "inspect", DisplayName: "Inspect", Role: spec.PluginActionRoleViewer},
			{ID: "backup", DisplayName: "Backup", Role: spec.PluginActionRoleEditor, Mutating: true},
		},
		Capabilities: []spec.PluginCapability{
			spec.PluginCapabilityComponentRead,
			spec.PluginCapabilityJobsRun,
		},
	}
	ref, digest := pushTestPlugin(t, "plugins/demo:1.0.0", manifest)

	plugin := &v1alpha1.Plugin{
		ObjectMeta: metav1.ObjectMeta{Name: "demo"},
		Spec: v1alpha1.PluginSpec{
			Ref:   ref,
			Scope: v1alpha1.PluginScope{Type: v1alpha1.PluginScopeCluster},
			// Intentionally reversed order to verify order-independent capability matching.
			ApprovedCapabilities: []v1alpha1.PluginCapability{
				v1alpha1.PluginCapabilityJobsRun,
				v1alpha1.PluginCapabilityComponentRead,
			},
		},
	}
	create(t, plugin)

	pluginNS := v1alpha1.PluginNamespace("demo")
	eventually(t, func() error {
		if err := k8s.Get(ctx, client.ObjectKeyFromObject(plugin), plugin); err != nil {
			return err
		}
		if plugin.Status.Phase != v1alpha1.PluginPhaseReady {
			return fmt.Errorf("phase = %s, conditions = %+v", plugin.Status.Phase, plugin.Status.Conditions)
		}
		return readyIs(plugin.Status.Conditions, metav1.ConditionTrue, v1alpha1.ReasonReconciled)
	})

	if plugin.Status.Version != "1.0.0" || plugin.Status.ResolvedDigest != digest {
		t.Fatalf("unexpected version/digest: %q / %q (want 1.0.0 / %q)", plugin.Status.Version, plugin.Status.ResolvedDigest, digest)
	}
	if plugin.Status.DisplayName != "Demo Plugin" || plugin.Status.Description != "Demo component types and actions" {
		t.Fatalf("unexpected displayName/description: %q / %q", plugin.Status.DisplayName, plugin.Status.Description)
	}
	wantEndpoint := fmt.Sprintf("http://demo.%s.svc.cluster.local:9090", pluginNS)
	if plugin.Status.BackendEndpoint != wantEndpoint {
		t.Fatalf("backendEndpoint = %q, want %q", plugin.Status.BackendEndpoint, wantEndpoint)
	}
	if plugin.Status.UIEntry != "entry.js" {
		t.Fatalf("uiEntry = %q, want %q", plugin.Status.UIEntry, "entry.js")
	}
	if len(plugin.Status.ComponentTypes) != 1 || len(plugin.Status.Panels) != 1 || len(plugin.Status.Actions) != 2 {
		t.Fatalf("unexpected status summaries: ct=%d panels=%d actions=%d",
			len(plugin.Status.ComponentTypes), len(plugin.Status.Panels), len(plugin.Status.Actions))
	}
	wantCaps := []v1alpha1.PluginCapability{
		v1alpha1.PluginCapabilityComponentRead,
		v1alpha1.PluginCapabilityJobsRun,
	}
	if !slices.Equal(plugin.Status.DeclaredCapabilities, wantCaps) {
		t.Fatalf("declaredCapabilities = %v, want %v", plugin.Status.DeclaredCapabilities, wantCaps)
	}

	// Verify runtime namespace, ServiceAccount, token Secret, NetworkPolicy.
	var ns corev1.Namespace
	if err := k8s.Get(ctx, client.ObjectKey{Name: pluginNS}, &ns); err != nil {
		t.Fatalf("get plugin namespace: %v", err)
	}
	if !metav1.IsControlledBy(&ns, plugin) {
		t.Fatalf("namespace %s not controlled by plugin", pluginNS)
	}
	if ns.Labels[v1alpha1.LabelPlugin] != "demo" || ns.Labels[v1alpha1.LabelManagedBy] != v1alpha1.ManagedByValue {
		t.Fatalf("unexpected namespace labels: %v", ns.Labels)
	}

	var sa corev1.ServiceAccount
	if err := k8s.Get(ctx, client.ObjectKey{Namespace: pluginNS, Name: "plugin-demo"}, &sa); err != nil {
		t.Fatalf("get plugin service account: %v", err)
	}

	var tokenSecret corev1.Secret
	if err := k8s.Get(ctx, client.ObjectKey{Namespace: pluginNS, Name: controller.PluginTokenSecretName}, &tokenSecret); err != nil {
		t.Fatalf("get plugin token secret: %v", err)
	}
	initialToken := string(tokenSecret.Data[controller.PluginTokenSecretKey])
	if len(initialToken) != 64 {
		t.Fatalf("expected 64-char hex token (32 random bytes), got len=%d", len(initialToken))
	}

	// Verify NetworkPolicy: ingress from UI, egress to DNS + UI backend (port 8080) + env namespaces; NEVER K8s API 443/6443.
	var np networkingv1.NetworkPolicy
	if err := k8s.Get(ctx, client.ObjectKey{Namespace: pluginNS, Name: controller.PluginIsolationNetworkPolicyName}, &np); err != nil {
		t.Fatalf("get networkpolicy: %v", err)
	}
	if len(np.Spec.Ingress) != 1 || len(np.Spec.Ingress[0].From) != 1 {
		t.Fatalf("unexpected ingress rules: %+v", np.Spec.Ingress)
	}
	ingressPeer := np.Spec.Ingress[0].From[0]
	if ingressPeer.NamespaceSelector.MatchLabels["kubernetes.io/metadata.name"] != testOptions.OperatorNamespace ||
		ingressPeer.PodSelector.MatchLabels["app.kubernetes.io/component"] != "ui" {
		t.Fatalf("unexpected ingress peer: %+v", ingressPeer)
	}
	if np.Spec.Ingress[0].Ports[0].Port.IntVal != 9090 {
		t.Fatalf("unexpected ingress port: %+v", np.Spec.Ingress[0].Ports)
	}
	hasUIEgress := false
	for _, rule := range np.Spec.Egress {
		for _, p := range rule.Ports {
			if p.Port != nil && (p.Port.IntVal == 443 || p.Port.IntVal == 6443) {
				t.Fatalf("plugin must NEVER allow K8s API egress port %d: %+v", p.Port.IntVal, np.Spec.Egress)
			}
			if p.Port != nil && p.Port.IntVal == 8080 && len(rule.To) == 1 &&
				rule.To[0].NamespaceSelector != nil &&
				rule.To[0].NamespaceSelector.MatchLabels["kubernetes.io/metadata.name"] == testOptions.OperatorNamespace &&
				rule.To[0].PodSelector != nil &&
				rule.To[0].PodSelector.MatchLabels["app.kubernetes.io/component"] == "ui" {
				hasUIEgress = true
			}
		}
	}
	if !hasUIEgress {
		t.Fatalf("expected UI backend egress on port 8080 when capabilities are approved, got %+v", np.Spec.Egress)
	}

	// Verify hardened backend Deployment has AutomountServiceAccountToken=false UNCONDITIONALLY!
	var deploy appsv1.Deployment
	if err := k8s.Get(ctx, client.ObjectKey{Namespace: pluginNS, Name: "demo"}, &deploy); err != nil {
		t.Fatalf("get backend deployment: %v", err)
	}
	podSpec := deploy.Spec.Template.Spec
	if podSpec.ServiceAccountName != "plugin-demo" {
		t.Fatalf("serviceAccountName = %q, want plugin-demo", podSpec.ServiceAccountName)
	}
	if ptr.Deref(podSpec.AutomountServiceAccountToken, true) {
		t.Fatalf("expected AutomountServiceAccountToken=false unconditionally, got %v", podSpec.AutomountServiceAccountToken)
	}

	// Verify NO Environment K8s Role/RoleBinding was created for the plugin.
	for _, envNS := range []string{"plug-a-production", "plug-b-production"} {
		var role rbacv1.Role
		if err := k8s.Get(ctx, client.ObjectKey{Namespace: envNS, Name: "moonrake-plugin-demo"}, &role); !apierrors.IsNotFound(err) {
			t.Fatalf("expected NO environment role in %s, err=%v", envNS, err)
		}
		var rb rbacv1.RoleBinding
		if err := k8s.Get(ctx, client.ObjectKey{Namespace: envNS, Name: "moonrake-plugin-demo"}, &rb); !apierrors.IsNotFound(err) {
			t.Fatalf("expected NO environment rolebinding in %s, err=%v", envNS, err)
		}
	}

	// Verify least-privilege UI token Role and RoleBinding in plugin namespace.
	var tokenRole rbacv1.Role
	if err := k8s.Get(ctx, client.ObjectKey{Namespace: pluginNS, Name: controller.PluginUITokenRBACName}, &tokenRole); err != nil {
		t.Fatalf("get ui token role: %v", err)
	}
	if len(tokenRole.Rules) != 1 ||
		!slices.Equal(tokenRole.Rules[0].APIGroups, []string{""}) ||
		!slices.Equal(tokenRole.Rules[0].Resources, []string{"secrets"}) ||
		!slices.Equal(tokenRole.Rules[0].ResourceNames, []string{controller.PluginTokenSecretName}) ||
		!slices.Equal(tokenRole.Rules[0].Verbs, []string{"get"}) {
		t.Fatalf("unexpected ui token role rules: %+v", tokenRole.Rules)
	}
	var tokenRB rbacv1.RoleBinding
	if err := k8s.Get(ctx, client.ObjectKey{Namespace: pluginNS, Name: controller.PluginUITokenRBACName}, &tokenRB); err != nil {
		t.Fatalf("get ui token rolebinding: %v", err)
	}
	if tokenRB.RoleRef.Kind != "Role" || tokenRB.RoleRef.Name != controller.PluginUITokenRBACName ||
		len(tokenRB.Subjects) != 1 || tokenRB.Subjects[0].Kind != rbacv1.ServiceAccountKind ||
		tokenRB.Subjects[0].Name != testOptions.UIServiceAccount.Name ||
		tokenRB.Subjects[0].Namespace != testOptions.UIServiceAccount.Namespace {
		t.Fatalf("unexpected ui token rolebinding: roleRef=%+v subjects=%+v", tokenRB.RoleRef, tokenRB.Subjects)
	}

	// Verify container security hardening, env, probes, resources.
	c := podSpec.Containers[0]
	if c.Image != "ghcr.io/moonrakeproject/plugin-demo-backend:1.0.0" {
		t.Fatalf("container image = %q", c.Image)
	}
	if c.SecurityContext == nil ||
		ptr.Deref(c.SecurityContext.AllowPrivilegeEscalation, true) ||
		!ptr.Deref(c.SecurityContext.ReadOnlyRootFilesystem, false) ||
		c.SecurityContext.Capabilities == nil ||
		!slices.Equal(c.SecurityContext.Capabilities.Drop, []corev1.Capability{"ALL"}) {
		t.Fatalf("unexpected container securityContext: %+v", c.SecurityContext)
	}
	if !c.Resources.Requests.Cpu().Equal(resource.MustParse("50m")) ||
		!c.Resources.Requests.Memory().Equal(resource.MustParse("128Mi")) ||
		!c.Resources.Limits.Cpu().Equal(resource.MustParse("500m")) ||
		!c.Resources.Limits.Memory().Equal(resource.MustParse("512Mi")) {
		t.Fatalf("unexpected resources: %+v", c.Resources)
	}

	// Verify aggregated action ClusterRoles.
	for _, tc := range []struct {
		role     string
		resource string
	}{
		{"viewer", "instances/plugin.demo.inspect"},
		{"editor", "instances/plugin.demo.backup"},
	} {
		var cr rbacv1.ClusterRole
		name := "moonrake-plugin-demo-" + tc.role
		if err := k8s.Get(ctx, client.ObjectKey{Name: name}, &cr); err != nil {
			t.Fatalf("get clusterrole %s: %v", name, err)
		}
		if cr.Labels["moonrake.io/aggregate-to-"+tc.role] != "true" {
			t.Fatalf("missing aggregate label on %s: %v", name, cr.Labels)
		}
		if len(cr.Rules) != 1 ||
			!slices.Equal(cr.Rules[0].APIGroups, []string{"moonrake.io"}) ||
			!slices.Equal(cr.Rules[0].Resources, []string{tc.resource}) ||
			!slices.Equal(cr.Rules[0].Verbs, []string{"execute"}) {
			t.Fatalf("unexpected rules on %s: %+v", name, cr.Rules)
		}
	}

	// Shrink scope from Cluster -> Projects: [plug-a] -> NetworkPolicy egress narrows to plug-a.
	patchPlugin(t, plugin, func(p *v1alpha1.Plugin) {
		p.Spec.Scope = v1alpha1.PluginScope{
			Type:     v1alpha1.PluginScopeProjects,
			Projects: []string{"plug-a"},
		}
	})

	eventually(t, func() error {
		var curNP networkingv1.NetworkPolicy
		if err := k8s.Get(ctx, client.ObjectKey{Namespace: pluginNS, Name: controller.PluginIsolationNetworkPolicyName}, &curNP); err != nil {
			return err
		}
		if len(curNP.Spec.Egress) < 3 || len(curNP.Spec.Egress[2].To) != 1 {
			return errors.New("missing environment egress rule")
		}
		exprs := curNP.Spec.Egress[2].To[0].NamespaceSelector.MatchExpressions
		for _, expr := range exprs {
			if expr.Key == v1alpha1.LabelProject && expr.Operator == metav1.LabelSelectorOpIn && slices.Equal(expr.Values, []string{"plug-a"}) {
				return nil
			}
		}
		return fmt.Errorf("networkpolicy egress not narrowed to plug-a: %+v", exprs)
	})

	// Verify token was never rotated.
	if err := k8s.Get(ctx, client.ObjectKey{Namespace: pluginNS, Name: controller.PluginTokenSecretName}, &tokenSecret); err != nil {
		t.Fatal(err)
	}
	if string(tokenSecret.Data[controller.PluginTokenSecretKey]) != initialToken {
		t.Fatal("plugin token secret was rotated during reconcile")
	}
}

func TestPluginIncompatibleAPI(t *testing.T) {
	ctx := t.Context()
	ref, _ := pushTestPlugin(t, "plugins/future:2.0.0", &oci.Manifest{
		Name:             "future",
		Version:          "2.0.0",
		PluginAPIVersion: "2.0",
		Backend:          &oci.BackendManifest{Image: "ghcr.io/moonrakeproject/plugin-future:2.0.0"},
	})

	plugin := &v1alpha1.Plugin{
		ObjectMeta: metav1.ObjectMeta{Name: "future"},
		Spec:       v1alpha1.PluginSpec{Ref: ref},
	}
	create(t, plugin)

	eventually(t, func() error {
		if err := k8s.Get(ctx, client.ObjectKeyFromObject(plugin), plugin); err != nil {
			return err
		}
		if plugin.Status.Phase != v1alpha1.PluginPhaseIncompatible {
			return fmt.Errorf("phase = %s, want Incompatible", plugin.Status.Phase)
		}
		cond := meta.FindStatusCondition(plugin.Status.Conditions, v1alpha1.ConditionAPICompatible)
		if cond == nil || cond.Status != metav1.ConditionFalse {
			return fmt.Errorf("ApiCompatible condition = %+v", cond)
		}
		return nil
	})

	pluginNS := v1alpha1.PluginNamespace("future")
	var ns corev1.Namespace
	if err := k8s.Get(ctx, client.ObjectKey{Name: pluginNS}, &ns); !apierrors.IsNotFound(err) {
		t.Fatalf("incompatible plugin must not create namespace, got err=%v", err)
	}
}

func TestPluginUpgradePendingApprovalPreservesRunningVersion(t *testing.T) {
	ctx := t.Context()
	newProject(t, "upg-proj", "dev")

	v1Ref, v1Digest := pushTestPlugin(t, "plugins/upg:1.0.0", &oci.Manifest{
		Name:             "upg",
		Version:          "1.0.0",
		PluginAPIVersion: "1.0",
		Backend:          &oci.BackendManifest{Image: "ghcr.io/moonrakeproject/plugin-upg:1.0.0"},
		Actions: []oci.ActionManifest{
			{ID: "read", Role: spec.PluginActionRoleViewer},
		},
		Capabilities: []spec.PluginCapability{
			spec.PluginCapabilityComponentRead,
		},
	})

	plugin := &v1alpha1.Plugin{
		ObjectMeta: metav1.ObjectMeta{Name: "upg"},
		Spec: v1alpha1.PluginSpec{
			Ref:                  v1Ref,
			Scope:                v1alpha1.PluginScope{Type: v1alpha1.PluginScopeProjects, Projects: []string{"upg-proj"}},
			ApprovedCapabilities: []v1alpha1.PluginCapability{v1alpha1.PluginCapabilityComponentRead},
		},
	}
	create(t, plugin)

	pluginNS := v1alpha1.PluginNamespace("upg")
	eventually(t, func() error {
		if err := k8s.Get(ctx, client.ObjectKeyFromObject(plugin), plugin); err != nil {
			return err
		}
		if plugin.Status.Phase != v1alpha1.PluginPhaseReady || plugin.Status.Version != "1.0.0" {
			return fmt.Errorf("phase=%s version=%s", plugin.Status.Phase, plugin.Status.Version)
		}
		return nil
	})

	// Upgrade to v2.0.0 requesting extra capability jobs:run and moving action from viewer -> admin.
	v2Ref, v2Digest := pushTestPlugin(t, "plugins/upg:2.0.0", &oci.Manifest{
		Name:             "upg",
		Version:          "2.0.0",
		PluginAPIVersion: "1.0",
		Backend: &oci.BackendManifest{
			Image:      "ghcr.io/moonrakeproject/plugin-upg:2.0.0",
			Port:       9000,
			HealthPath: "/readyz",
		},
		Actions: []oci.ActionManifest{
			{ID: "administer", Role: spec.PluginActionRoleAdmin, Mutating: true},
		},
		Capabilities: []spec.PluginCapability{
			spec.PluginCapabilityComponentRead,
			spec.PluginCapabilityJobsRun,
		},
	})

	patchPlugin(t, plugin, func(p *v1alpha1.Plugin) {
		p.Spec.Ref = v2Ref
	})

	eventually(t, func() error {
		if err := k8s.Get(ctx, client.ObjectKeyFromObject(plugin), plugin); err != nil {
			return err
		}
		if plugin.Status.Phase != v1alpha1.PluginPhasePendingApproval {
			return fmt.Errorf("phase = %s, want PendingApproval", plugin.Status.Phase)
		}
		cond := meta.FindStatusCondition(plugin.Status.Conditions, v1alpha1.ConditionPermissionsApproved)
		if cond == nil || cond.Status != metav1.ConditionFalse || !strings.Contains(cond.Message, "jobs:run") {
			return fmt.Errorf("PermissionsApproved = %+v", cond)
		}
		return nil
	})

	// Prior version and backend Deployment must remain untouched while awaiting approval.
	if plugin.Status.Version != "1.0.0" || plugin.Status.ResolvedDigest != v1Digest {
		t.Fatalf("running version changed before approval: %q / %q", plugin.Status.Version, plugin.Status.ResolvedDigest)
	}
	var deploy appsv1.Deployment
	if err := k8s.Get(ctx, client.ObjectKey{Namespace: pluginNS, Name: "upg"}, &deploy); err != nil {
		t.Fatal(err)
	}
	if deploy.Spec.Template.Spec.Containers[0].Image != "ghcr.io/moonrakeproject/plugin-upg:1.0.0" {
		t.Fatalf("backend deployment upgraded to %q before approval", deploy.Spec.Template.Spec.Containers[0].Image)
	}

	// Approve expanded capability -> rollout completes to v2.0.0.
	patchPlugin(t, plugin, func(p *v1alpha1.Plugin) {
		p.Spec.ApprovedCapabilities = append(p.Spec.ApprovedCapabilities, v1alpha1.PluginCapabilityJobsRun)
	})

	eventually(t, func() error {
		if err := k8s.Get(ctx, client.ObjectKeyFromObject(plugin), plugin); err != nil {
			return err
		}
		if plugin.Status.Phase != v1alpha1.PluginPhaseReady || plugin.Status.Version != "2.0.0" || plugin.Status.ResolvedDigest != v2Digest {
			return fmt.Errorf("phase=%s version=%s digest=%s", plugin.Status.Phase, plugin.Status.Version, plugin.Status.ResolvedDigest)
		}
		return nil
	})

	if err := k8s.Get(ctx, client.ObjectKey{Namespace: pluginNS, Name: "upg"}, &deploy); err != nil {
		t.Fatal(err)
	}
	c := deploy.Spec.Template.Spec.Containers[0]
	if c.Image != "ghcr.io/moonrakeproject/plugin-upg:2.0.0" ||
		c.ReadinessProbe.HTTPGet.Path != "/readyz" ||
		c.ReadinessProbe.HTTPGet.Port.IntVal != 9000 {
		t.Fatalf("expected backend deployment updated to v2, got image=%q probe=%+v", c.Image, c.ReadinessProbe)
	}
	var adminCR rbacv1.ClusterRole
	if err := k8s.Get(ctx, client.ObjectKey{Name: "moonrake-plugin-upg-admin"}, &adminCR); err != nil {
		t.Fatalf("expected admin clusterrole: %v", err)
	}
	var viewerCR rbacv1.ClusterRole
	if err := k8s.Get(ctx, client.ObjectKey{Name: "moonrake-plugin-upg-viewer"}, &viewerCR); !apierrors.IsNotFound(err) {
		t.Fatalf("expected stale viewer clusterrole removed, got err=%v", err)
	}
}

func TestPluginSafeRemovalAndForceRemove(t *testing.T) {
	ctx := t.Context()
	newProject(t, "rem-proj", "prod")

	ref, _ := pushTestPlugin(t, "plugins/rem:1.0.0", &oci.Manifest{
		Name:             "rem",
		Version:          "1.0.0",
		PluginAPIVersion: "1.0",
		Backend:          &oci.BackendManifest{Image: "ghcr.io/moonrakeproject/plugin-rem:1.0.0"},
		Actions: []oci.ActionManifest{
			{ID: "status", Role: spec.PluginActionRoleViewer},
		},
		Capabilities: []spec.PluginCapability{spec.PluginCapabilityComponentRead},
	})

	plugin := &v1alpha1.Plugin{
		ObjectMeta: metav1.ObjectMeta{Name: "rem"},
		Spec: v1alpha1.PluginSpec{
			Ref:                  ref,
			Scope:                v1alpha1.PluginScope{Type: v1alpha1.PluginScopeProjects, Projects: []string{"rem-proj"}},
			ApprovedCapabilities: []v1alpha1.PluginCapability{v1alpha1.PluginCapabilityComponentRead},
		},
	}
	create(t, plugin)

	pluginNS := v1alpha1.PluginNamespace("rem")
	eventually(t, func() error {
		if err := k8s.Get(ctx, client.ObjectKeyFromObject(plugin), plugin); err != nil {
			return err
		}
		if plugin.Status.Phase != v1alpha1.PluginPhaseReady {
			return fmt.Errorf("phase = %s", plugin.Status.Phase)
		}
		return nil
	})

	// Create a dependent Component labelled moonrake.io/plugin=rem and a user workload object in rem-proj-prod.
	depComp := &v1alpha1.Component{
		ObjectMeta: metav1.ObjectMeta{
			Namespace: "rem-proj",
			Name:      "db",
			Labels:    map[string]string{v1alpha1.LabelPlugin: "rem"},
		},
		Spec: v1alpha1.ComponentSpec{
			Port: 5432,
			Source: v1alpha1.Source{
				Type:   v1alpha1.SourceGitHub,
				Config: v1alpha1.SourceConfig{Repo: "acme/db", Image: registryHost + "/acme/db", Tag: "1.0"},
			},
		},
	}
	create(t, depComp)

	userWorkload := &corev1.ConfigMap{
		ObjectMeta: metav1.ObjectMeta{
			Namespace: "rem-proj-prod",
			Name:      "user-data",
		},
		Data: map[string]string{"keep": "true"},
	}
	create(t, userWorkload)

	// Attempt normal deletion -> must block with DependentsClear=False.
	if err := k8s.Delete(ctx, plugin); err != nil {
		t.Fatal(err)
	}
	eventually(t, func() error {
		if err := k8s.Get(ctx, client.ObjectKeyFromObject(plugin), plugin); err != nil {
			return err
		}
		if plugin.Status.Phase != v1alpha1.PluginPhaseRemoving {
			return fmt.Errorf("phase = %s, want Removing", plugin.Status.Phase)
		}
		if !controllerutil.ContainsFinalizer(plugin, v1alpha1.FinalizerPlugin) {
			return errors.New("finalizer should still be present while dependents exist")
		}
		cond := meta.FindStatusCondition(plugin.Status.Conditions, v1alpha1.ConditionDependentsClear)
		if cond == nil || cond.Status != metav1.ConditionFalse || !strings.Contains(cond.Message, "1 dependent") {
			return fmt.Errorf("DependentsClear = %+v", cond)
		}
		return nil
	})

	// Set force-remove annotation -> cleanup runs, user workload stays untouched.
	patchPlugin(t, plugin, func(p *v1alpha1.Plugin) {
		if p.Annotations == nil {
			p.Annotations = map[string]string{}
		}
		p.Annotations[v1alpha1.AnnotationForceRemove] = "true"
	})

	eventually(t, func() error {
		var deploy appsv1.Deployment
		if err := k8s.Get(ctx, client.ObjectKey{Namespace: pluginNS, Name: "rem"}, &deploy); !apierrors.IsNotFound(err) {
			return fmt.Errorf("backend deployment still exists: %w", err)
		}
		var cr rbacv1.ClusterRole
		if err := k8s.Get(ctx, client.ObjectKey{Name: "moonrake-plugin-rem-viewer"}, &cr); !apierrors.IsNotFound(err) {
			return fmt.Errorf("clusterrole still exists: %w", err)
		}
		var ns corev1.Namespace
		if err := k8s.Get(ctx, client.ObjectKey{Name: pluginNS}, &ns); err != nil {
			return err
		}
		if ns.DeletionTimestamp.IsZero() {
			return errors.New("plugin namespace not being deleted")
		}
		return nil
	})

	finishNamespaceDeletion(t, pluginNS)
	eventually(t, gone(plugin))

	// User Component and workload in rem-proj-prod MUST remain untouched.
	if err := k8s.Get(ctx, client.ObjectKeyFromObject(depComp), depComp); err != nil {
		t.Fatalf("dependent component should remain untouched: %v", err)
	}
	if err := k8s.Get(ctx, client.ObjectKeyFromObject(userWorkload), userWorkload); err != nil {
		t.Fatalf("user workload should remain untouched: %v", err)
	}
}

func TestPluginNamespaceConflict(t *testing.T) {
	ctx := t.Context()

	foreignNS := v1alpha1.PluginNamespace("conflict")
	create(t, &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: foreignNS}})
	conflictRef, _ := pushTestPlugin(t, "plugins/conflict:1.0.0", &oci.Manifest{
		Name:             "conflict",
		Version:          "1.0.0",
		PluginAPIVersion: "1.0",
	})
	conflictPlugin := &v1alpha1.Plugin{
		ObjectMeta: metav1.ObjectMeta{Name: "conflict"},
		Spec:       v1alpha1.PluginSpec{Ref: conflictRef},
	}
	create(t, conflictPlugin)

	eventually(t, func() error {
		if err := k8s.Get(ctx, client.ObjectKeyFromObject(conflictPlugin), conflictPlugin); err != nil {
			return err
		}
		return readyIs(conflictPlugin.Status.Conditions, metav1.ConditionFalse, v1alpha1.ReasonNamespaceConflict)
	})

	if err := k8s.Delete(ctx, conflictPlugin); err != nil {
		t.Fatal(err)
	}
	eventually(t, gone(conflictPlugin))

	var ns corev1.Namespace
	if err := k8s.Get(ctx, client.ObjectKey{Name: foreignNS}, &ns); err != nil || !ns.DeletionTimestamp.IsZero() {
		t.Fatalf("foreign namespace must stay untouched, err=%v", err)
	}
}

func TestPluginZeroCapabilitiesPullSecretDisableAndRemoveBackend(t *testing.T) {
	ctx := t.Context()

	pullSec := &corev1.Secret{
		ObjectMeta: metav1.ObjectMeta{
			Namespace: testOptions.OperatorNamespace,
			Name:      "plugin-reg-creds",
		},
		Type: corev1.SecretTypeDockerConfigJson,
		Data: map[string][]byte{
			corev1.DockerConfigJsonKey: []byte(`{"auths":{}}`),
		},
	}
	create(t, pullSec)

	v1Ref, _ := pushTestPlugin(t, "plugins/toggle:1.0.0", &oci.Manifest{
		Name:             "toggle",
		Version:          "1.0.0",
		PluginAPIVersion: "1.0",
		Backend: &oci.BackendManifest{
			Image: "ghcr.io/moonrakeproject/plugin-toggle:1.0.0",
		},
	})
	v2NoBackendRef, _ := pushTestPlugin(t, "plugins/toggle:2.0.0", &oci.Manifest{
		Name:             "toggle",
		Version:          "2.0.0",
		PluginAPIVersion: "1.0",
	})

	plugin := &v1alpha1.Plugin{
		ObjectMeta: metav1.ObjectMeta{Name: "toggle"},
		Spec: v1alpha1.PluginSpec{
			Ref:           v1Ref,
			PullSecretRef: &v1alpha1.LocalObjectReference{Name: "plugin-reg-creds"},
		},
	}
	create(t, plugin)

	pluginNS := v1alpha1.PluginNamespace("toggle")
	eventually(t, func() error {
		if err := k8s.Get(ctx, client.ObjectKeyFromObject(plugin), plugin); err != nil {
			return err
		}
		if plugin.Status.Phase != v1alpha1.PluginPhaseReady {
			return fmt.Errorf("phase=%s conditions=%+v", plugin.Status.Phase, plugin.Status.Conditions)
		}
		return nil
	})

	var deploy appsv1.Deployment
	if err := k8s.Get(ctx, client.ObjectKey{Namespace: pluginNS, Name: "toggle"}, &deploy); err != nil {
		t.Fatalf("get backend deployment: %v", err)
	}
	if ptr.Deref(deploy.Spec.Template.Spec.AutomountServiceAccountToken, true) {
		t.Fatalf("expected AutomountServiceAccountToken=false, got %v", deploy.Spec.Template.Spec.AutomountServiceAccountToken)
	}
	if len(deploy.Spec.Template.Spec.ImagePullSecrets) != 1 ||
		deploy.Spec.Template.Spec.ImagePullSecrets[0].Name != controller.PluginPullSecretName {
		t.Fatalf("unexpected imagePullSecrets: %+v", deploy.Spec.Template.Spec.ImagePullSecrets)
	}

	// Zero-capability plugin NetworkPolicy must NOT allow port 8080 UI callback or 443/6443 K8s API egress.
	var zeroCapNP networkingv1.NetworkPolicy
	if err := k8s.Get(ctx, client.ObjectKey{Namespace: pluginNS, Name: controller.PluginIsolationNetworkPolicyName}, &zeroCapNP); err != nil {
		t.Fatalf("get networkpolicy: %v", err)
	}
	for _, rule := range zeroCapNP.Spec.Egress {
		for _, p := range rule.Ports {
			if p.Port != nil && (p.Port.IntVal == 443 || p.Port.IntVal == 6443 || p.Port.IntVal == 8080) {
				t.Fatalf("0-capability plugin must not allow port %d egress: %+v", p.Port.IntVal, zeroCapNP.Spec.Egress)
			}
		}
	}

	// Disable plugin -> backend Deployment, Service, UI token RBAC, and synced pull Secret removed.
	patchPlugin(t, plugin, func(p *v1alpha1.Plugin) {
		p.Spec.Enabled = ptr.To(false)
	})
	eventually(t, func() error {
		if err := k8s.Get(ctx, client.ObjectKeyFromObject(plugin), plugin); err != nil {
			return err
		}
		if plugin.Status.BackendEndpoint != "" {
			return fmt.Errorf("expected empty backendEndpoint when disabled, got %q", plugin.Status.BackendEndpoint)
		}
		if err := k8s.Get(ctx, client.ObjectKey{Namespace: pluginNS, Name: "toggle"}, &deploy); !apierrors.IsNotFound(err) {
			return fmt.Errorf("expected deployment deleted when disabled, err=%w", err)
		}
		var tokenRole rbacv1.Role
		if err := k8s.Get(ctx, client.ObjectKey{Namespace: pluginNS, Name: controller.PluginUITokenRBACName}, &tokenRole); !apierrors.IsNotFound(err) {
			return fmt.Errorf("expected ui token role deleted when disabled, err=%w", err)
		}
		return readyIs(plugin.Status.Conditions, metav1.ConditionFalse, v1alpha1.ReasonPluginDisabled)
	})

	// Re-enable and upgrade to v2 with Backend == nil -> Ready, no backend Deployment/Service.
	patchPlugin(t, plugin, func(p *v1alpha1.Plugin) {
		p.Spec.Enabled = ptr.To(true)
		p.Spec.Ref = v2NoBackendRef
	})
	eventually(t, func() error {
		if err := k8s.Get(ctx, client.ObjectKeyFromObject(plugin), plugin); err != nil {
			return err
		}
		if plugin.Status.Phase != v1alpha1.PluginPhaseReady || plugin.Status.Version != "2.0.0" {
			return fmt.Errorf("phase=%s version=%s", plugin.Status.Phase, plugin.Status.Version)
		}
		if plugin.Status.BackendEndpoint != "" {
			return fmt.Errorf("expected empty backendEndpoint for backend-less v2, got %q", plugin.Status.BackendEndpoint)
		}
		return nil
	})
}

func TestPluginRevokeCapabilitiesAndDisableUnreachable(t *testing.T) {
	ctx := t.Context()
	newProject(t, "rev-proj", "prod")

	ref, _ := pushTestPlugin(t, "plugins/revoke:1.0.0", &oci.Manifest{
		Name:             "revoke",
		Version:          "1.0.0",
		PluginAPIVersion: "1.0",
		Backend:          &oci.BackendManifest{Image: "ghcr.io/moonrakeproject/plugin-revoke:1.0.0"},
		Actions: []oci.ActionManifest{
			{ID: "run", Role: spec.PluginActionRoleEditor},
		},
		Capabilities: []spec.PluginCapability{
			spec.PluginCapabilityComponentRead,
			spec.PluginCapabilityJobsRun,
		},
	})

	plugin := &v1alpha1.Plugin{
		ObjectMeta: metav1.ObjectMeta{Name: "revoke"},
		Spec: v1alpha1.PluginSpec{
			Ref:   ref,
			Scope: v1alpha1.PluginScope{Type: v1alpha1.PluginScopeProjects, Projects: []string{"rev-proj"}},
			ApprovedCapabilities: []v1alpha1.PluginCapability{
				v1alpha1.PluginCapabilityComponentRead,
				v1alpha1.PluginCapabilityJobsRun,
			},
		},
	}
	create(t, plugin)

	pluginNS := v1alpha1.PluginNamespace("revoke")
	eventually(t, func() error {
		if err := k8s.Get(ctx, client.ObjectKeyFromObject(plugin), plugin); err != nil {
			return err
		}
		if plugin.Status.Phase != v1alpha1.PluginPhaseReady {
			return fmt.Errorf("phase=%s", plugin.Status.Phase)
		}
		return nil
	})

	// Revoke one capability -> phase transitions to PendingApproval.
	patchPlugin(t, plugin, func(p *v1alpha1.Plugin) {
		p.Spec.ApprovedCapabilities = []v1alpha1.PluginCapability{v1alpha1.PluginCapabilityComponentRead}
	})
	eventually(t, func() error {
		if err := k8s.Get(ctx, client.ObjectKeyFromObject(plugin), plugin); err != nil {
			return err
		}
		if plugin.Status.Phase != v1alpha1.PluginPhasePendingApproval {
			return fmt.Errorf("phase=%s, want PendingApproval", plugin.Status.Phase)
		}
		return nil
	})

	// Disable with unreachable ref + missing pullSecret -> tears down cleanly BEFORE OCI inspect.
	patchPlugin(t, plugin, func(p *v1alpha1.Plugin) {
		p.Spec.Ref = "127.0.0.1:1/plugins/unreachable:9.9.9"
		p.Spec.PullSecretRef = &v1alpha1.LocalObjectReference{Name: "missing-secret"}
		p.Spec.Enabled = ptr.To(false)
	})
	eventually(t, func() error {
		if err := k8s.Get(ctx, client.ObjectKeyFromObject(plugin), plugin); err != nil {
			return err
		}
		if err := readyIs(plugin.Status.Conditions, metav1.ConditionFalse, v1alpha1.ReasonPluginDisabled); err != nil {
			return err
		}
		var deploy appsv1.Deployment
		if err := k8s.Get(ctx, client.ObjectKey{Namespace: pluginNS, Name: "revoke"}, &deploy); !apierrors.IsNotFound(err) {
			return fmt.Errorf("expected deployment deleted, err=%w", err)
		}
		var cr rbacv1.ClusterRole
		if err := k8s.Get(ctx, client.ObjectKey{Name: "moonrake-plugin-revoke-editor"}, &cr); !apierrors.IsNotFound(err) {
			return fmt.Errorf("expected action clusterrole deleted, err=%w", err)
		}
		return nil
	})
}
