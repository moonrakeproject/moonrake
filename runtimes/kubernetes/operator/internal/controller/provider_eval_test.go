package controller

import (
	"encoding/json"
	"strings"
	"testing"

	"k8s.io/apimachinery/pkg/api/meta"
	"k8s.io/apimachinery/pkg/runtime/schema"

	"github.com/moonrakeproject/moonrake/packages/core/oci"
	v1alpha1 "github.com/moonrakeproject/moonrake/state/crd/api/v1alpha1"
)

func mapperWithCNPG(includeCNPG bool) meta.RESTMapper {
	gvs := []schema.GroupVersion{{Group: "", Version: "v1"}, {Group: "apps", Version: "v1"}}
	if includeCNPG {
		gvs = append(gvs, schema.GroupVersion{Group: "postgresql.cnpg.io", Version: "v1"})
	}
	m := meta.NewDefaultRESTMapper(gvs)
	m.Add(schema.GroupVersionKind{Group: "apps", Version: "v1", Kind: "Deployment"}, meta.RESTScopeNamespace)
	if includeCNPG {
		m.Add(schema.GroupVersionKind{Group: "postgresql.cnpg.io", Version: "v1", Kind: "Cluster"}, meta.RESTScopeNamespace)
	}
	return m
}

func TestEvaluateManifestProvidersAndSelectProvision(t *testing.T) {
	t.Parallel()

	cnpgOnly := &oci.Manifest{
		Name:             "cnpg",
		Version:          "1.0.0",
		PluginAPIVersion: "1.0",
		ComponentTypes: []oci.ComponentTypeManifest{{
			ID: "cnpg",
			Provisions: []oci.ProvisionSpec{{
				ID:          "cnpg",
				DisplayName: "CloudNativePG",
				Runtime:     "kubernetes",
				Config:      json.RawMessage(`{"type":"manifests","manifests":["cluster.yaml"],"requiredResources":[{"apiVersion":"postgresql.cnpg.io/v1","kind":"Cluster"}]}`),
			}},
		}},
	}

	// 1. Missing CRD blocks CNPG-only plugin.
	res, err := evaluateManifestProviders(cnpgOnly, mapperWithCNPG(false), nil)
	if err != nil {
		t.Fatalf("evaluateManifestProviders: %v", err)
	}
	if len(res.blockingMissingCRDs) != 1 || res.blockingMissingCRDs[0] != "postgresql.cnpg.io/v1/Cluster" {
		t.Errorf("blockingMissingCRDs = %v, want [postgresql.cnpg.io/v1/Cluster]", res.blockingMissingCRDs)
	}
	if res.componentTypes[0].Providers[0].Available {
		t.Error("expected cnpg provider to be unavailable when CRD is missing")
	}

	// 2. Installed but unapproved CRD halts in PendingApproval.
	res, err = evaluateManifestProviders(cnpgOnly, mapperWithCNPG(true), nil)
	if err != nil {
		t.Fatalf("evaluateManifestProviders: %v", err)
	}
	if len(res.blockingMissingCRDs) != 0 {
		t.Errorf("unexpected blockingMissingCRDs: %v", res.blockingMissingCRDs)
	}
	if len(res.blockingUnapprovedCRDs) != 1 || res.blockingUnapprovedCRDs[0] != "postgresql.cnpg.io/v1/Cluster" {
		t.Errorf("blockingUnapprovedCRDs = %v", res.blockingUnapprovedCRDs)
	}

	// 3. Multi-provider with portable fallback stays unblocked when CNPG is missing,
	//    marking CNPG disabled with hint and selecting "core".
	multi := &oci.Manifest{
		Name:             "moonrake",
		Version:          "1.0.0",
		PluginAPIVersion: "1.0",
		ComponentTypes: []oci.ComponentTypeManifest{{
			ID: "postgres",
			Provisions: []oci.ProvisionSpec{
				{
					ID:          "cnpg",
					DisplayName: "CloudNativePG",
					Runtime:     "kubernetes",
					Config:      json.RawMessage(`{"type":"manifests","manifests":["cnpg.yaml"],"requiredResources":[{"apiVersion":"postgresql.cnpg.io/v1","kind":"Cluster"}]}`),
				},
				{
					ID:          "core",
					DisplayName: "Standard",
					Resource: &oci.CoreResourceSpec{
						Kind:     oci.CoreResourceDatabase,
						Database: &oci.DatabaseResourceSpec{Engine: oci.DatabaseEnginePostgres},
					},
				},
			},
		}},
	}
	res, err = evaluateManifestProviders(multi, mapperWithCNPG(false), nil)
	if err != nil {
		t.Fatalf("evaluateManifestProviders(multi): %v", err)
	}
	if len(res.blockingMissingCRDs) != 0 || len(res.blockingUnapprovedCRDs) != 0 {
		t.Errorf("expected no blocking errors when fallback exists, got missing=%v unapproved=%v", res.blockingMissingCRDs, res.blockingUnapprovedCRDs)
	}
	provs := res.componentTypes[0].Providers
	if provs[0].Available || !strings.Contains(provs[0].UnavailableReason, "not installed") {
		t.Errorf("expected cnpg disabled with not-installed hint, got %+v", provs[0])
	}
	if !provs[1].Available {
		t.Errorf("expected core fallback to be available, got %+v", provs[1])
	}

	// Auto-select falls back to "core" when CNPG isn't installed.
	_, id, reason, _, err := selectProvision(&multi.ComponentTypes[0], mapperWithCNPG(false), nil, "", "", "")
	if err != nil || reason != "" || id != "core" {
		t.Fatalf("selectProvision fallback = (%q, %q, %v), want (core, '', nil)", id, reason, err)
	}

	// Auto-select picks "cnpg" when CNPG is installed and approved.
	_, id, reason, _, err = selectProvision(&multi.ComponentTypes[0], mapperWithCNPG(true), []string{"postgresql.cnpg.io/v1/Cluster"}, "", "", "")
	if err != nil || reason != "" || id != "cnpg" {
		t.Fatalf("selectProvision approved = (%q, %q, %v), want (cnpg, '', nil)", id, reason, err)
	}

	// Pinned provider cannot be changed on an existing instance.
	_, _, reason, _, err = selectProvision(&multi.ComponentTypes[0], mapperWithCNPG(true), []string{"postgresql.cnpg.io/v1/Cluster"}, "cnpg", "", "core")
	if err != nil || reason != v1alpha1.ReasonProviderImmutable {
		t.Fatalf("selectProvision immutability = (%q, %v), want %q", reason, err, v1alpha1.ReasonProviderImmutable)
	}
}
