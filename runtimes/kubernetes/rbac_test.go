package kubernetes

import (
	"bytes"
	"os"
	"path/filepath"
	"slices"
	"testing"

	rbacv1 "k8s.io/api/rbac/v1"
	"sigs.k8s.io/yaml"
)

func TestOperatorClusterRoleSyncedAndLeastPrivilege(t *testing.T) {
	rolePath := filepath.Join("operator", "config", "rbac", "role.yaml")
	chartPath := filepath.Join("chart", "files", "clusterrole.yaml")

	roleRaw, err := os.ReadFile(rolePath)
	if err != nil {
		t.Fatalf("read %s: %v", rolePath, err)
	}
	chartRaw, err := os.ReadFile(chartPath)
	if err != nil {
		t.Fatalf("read %s: %v", chartPath, err)
	}

	normRole := bytes.ReplaceAll(roleRaw, []byte("\r\n"), []byte("\n"))
	normChart := bytes.ReplaceAll(chartRaw, []byte("\r\n"), []byte("\n"))
	if !bytes.Equal(normRole, normChart) {
		t.Fatalf("%s and %s are out of sync; run `make manifests` in runtimes/kubernetes", rolePath, chartPath)
	}

	var cr rbacv1.ClusterRole
	if err := yaml.Unmarshal(normRole, &cr); err != nil {
		t.Fatalf("unmarshal %s: %v", rolePath, err)
	}
	if len(cr.Rules) == 0 {
		t.Fatalf("%s has no RBAC rules", rolePath)
	}

	hasPodRead := false
	hasDeploymentsAndStatefulSets := false
	hasEventsK8sIO := false

	for _, rule := range cr.Rules {
		hasCoreGroup := slices.Contains(rule.APIGroups, "") || slices.Contains(rule.APIGroups, "*")
		hasAppsGroup := slices.Contains(rule.APIGroups, "apps") || slices.Contains(rule.APIGroups, "*")
		hasEventsGroup := slices.Contains(rule.APIGroups, "events.k8s.io")

		if hasAppsGroup {
			for _, forbidden := range []string{"daemonsets", "replicasets"} {
				if slices.Contains(rule.Resources, forbidden) {
					t.Errorf("operator ClusterRole must not grant access to apps/%s (rule: %+v)", forbidden, rule)
				}
			}
			if slices.Contains(rule.Resources, "deployments") && slices.Contains(rule.Resources, "statefulsets") {
				hasDeploymentsAndStatefulSets = true
			}
		}

		if hasCoreGroup {
			for _, forbidden := range []string{"pods/log", "events"} {
				if slices.Contains(rule.Resources, forbidden) {
					t.Errorf("operator ClusterRole must not grant access to core %q (rule: %+v)", forbidden, rule)
				}
			}
			if slices.Contains(rule.Resources, "pods") {
				if slices.Contains(rule.Verbs, "delete") || slices.Contains(rule.Verbs, "*") {
					t.Errorf("operator ClusterRole must not grant delete on pods (rule: %+v)", rule)
				}
				if slices.Contains(rule.Verbs, "get") && slices.Contains(rule.Verbs, "list") && slices.Contains(rule.Verbs, "watch") {
					hasPodRead = true
				}
			}
		}

		if hasEventsGroup && slices.Contains(rule.Resources, "events") &&
			slices.Contains(rule.Verbs, "create") && slices.Contains(rule.Verbs, "patch") {
			hasEventsK8sIO = true
		}
	}

	if !hasPodRead {
		t.Error("operator ClusterRole missing get/list/watch on core pods")
	}
	if !hasDeploymentsAndStatefulSets {
		t.Error("operator ClusterRole missing apps deployments and statefulsets rule")
	}
	if !hasEventsK8sIO {
		t.Error("operator ClusterRole missing create/patch on events.k8s.io/events")
	}
}
