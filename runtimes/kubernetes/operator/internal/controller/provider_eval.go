package controller

import (
	"fmt"
	"slices"
	"strings"

	"k8s.io/apimachinery/pkg/api/meta"

	"github.com/moonrakeproject/moonrake/packages/core/oci"
	"github.com/moonrakeproject/moonrake/runtimes/kubernetes/operator/internal/k8sbackend"
	v1alpha1 "github.com/moonrakeproject/moonrake/state/crd/api/v1alpha1"
)

type pluginProviderEvalResult struct {
	componentTypes         []v1alpha1.PluginComponentTypeSummary
	declaredK8sCRDs        []string
	blockingMissingCRDs    []string
	blockingUnapprovedCRDs []string
}

// evaluateManifestProviders inspects every component type's ordered
// EffectiveProvisions against the cluster's RESTMapper and the Plugin's
// approved Kubernetes CRD permissions.
func evaluateManifestProviders(
	manifest *oci.Manifest,
	mapper meta.RESTMapper,
	approvedK8sCRDs []string,
) (pluginProviderEvalResult, error) {
	if manifest == nil {
		return pluginProviderEvalResult{}, nil
	}

	declaredCRDs, err := k8sbackend.CollectRequiredCRDs(manifest)
	if err != nil {
		return pluginProviderEvalResult{}, err
	}

	baseSummaries := toV1Alpha1ComponentTypes(manifest.ToStatusSummaries().ComponentTypes)
	missingSet := make(map[string]struct{})
	unapprovedSet := make(map[string]struct{})

	for i := range manifest.ComponentTypes {
		ct := &manifest.ComponentTypes[i]
		provs := ct.EffectiveProvisions()
		if len(provs) == 0 {
			continue
		}

		providers := make([]v1alpha1.PluginProviderSummary, 0, len(provs))
		hasAvailable := false
		var ctMissing []string
		var ctUnapproved []string

		for j := range provs {
			p := &provs[j]
			avail, reason, miss, unapp, evalErr := evaluateSingleProvision(p, mapper, approvedK8sCRDs)
			if evalErr != nil {
				return pluginProviderEvalResult{}, fmt.Errorf("componentType %q provision %q: %w", ct.ID, p.EffectiveID(j), evalErr)
			}
			if avail {
				hasAvailable = true
			}
			ctMissing = append(ctMissing, miss...)
			ctUnapproved = append(ctUnapproved, unapp...)

			providers = append(providers, v1alpha1.PluginProviderSummary{
				ID:                p.EffectiveID(j),
				DisplayName:       p.DisplayName,
				Description:       p.Description,
				Runtime:           p.Runtime,
				Available:         avail,
				UnavailableReason: reason,
			})
		}

		if i < len(baseSummaries) {
			baseSummaries[i].Providers = providers
		}

		// Only block Plugin readiness when a component type has ZERO viable
		// options on Kubernetes. If a portable fallback exists, unavailable
		// options remain disabled with their hint while the plugin stays Ready.
		if !hasAvailable {
			for _, m := range ctMissing {
				missingSet[m] = struct{}{}
			}
			for _, u := range ctUnapproved {
				unapprovedSet[u] = struct{}{}
			}
		}
	}

	return pluginProviderEvalResult{
		componentTypes:         baseSummaries,
		declaredK8sCRDs:        declaredCRDs,
		blockingMissingCRDs:    sortedKeys(missingSet),
		blockingUnapprovedCRDs: sortedKeys(unapprovedSet),
	}, nil
}

func evaluateSingleProvision(
	p *oci.ProvisionSpec,
	mapper meta.RESTMapper,
	approvedK8sCRDs []string,
) (available bool, unavailableReason string, missingCRDs, unapprovedCRDs []string, err error) {
	if p == nil {
		return false, "invalid empty provision option", nil, nil, nil
	}
	if p.Runtime == "" {
		return true, "", nil, nil, nil
	}
	if p.Runtime != k8sbackend.RuntimeName {
		return false, fmt.Sprintf("only available on runtime %q", p.Runtime), nil, nil, nil
	}

	cfg, err := k8sbackend.ParseConfig(p.Config)
	if err != nil {
		return false, "", nil, nil, err
	}

	for _, rr := range cfg.RequiredResources {
		gvk, gvkErr := rr.GVK()
		if gvkErr != nil {
			return false, "", nil, nil, gvkErr
		}
		if k8sbackend.IsDefaultAllowed(gvk) {
			continue
		}
		canonical := rr.String()
		if mapper != nil {
			if _, mapErr := mapper.RESTMapping(gvk.GroupKind(), gvk.Version); mapErr != nil {
				if meta.IsNoMatchError(mapErr) {
					missingCRDs = append(missingCRDs, canonical)
					continue
				}
				return false, "", nil, nil, fmt.Errorf("check CRD %s: %w", canonical, mapErr)
			}
		}
		if !slices.Contains(approvedK8sCRDs, canonical) {
			unapprovedCRDs = append(unapprovedCRDs, canonical)
		}
	}

	if len(missingCRDs) > 0 {
		slices.Sort(missingCRDs)
		return false, fmt.Sprintf("required Kubernetes CRD not installed: %s", strings.Join(missingCRDs, ", ")), missingCRDs, unapprovedCRDs, nil
	}
	if len(unapprovedCRDs) > 0 {
		slices.Sort(unapprovedCRDs)
		return false, fmt.Sprintf("requires cluster admin approval for CRD: %s", strings.Join(unapprovedCRDs, ", ")), nil, unapprovedCRDs, nil
	}
	return true, "", nil, nil, nil
}

// selectProvision resolves which ProvisionSpec an Instance should reconcile,
// enforcing immutability once an Instance has a pinned Status.Provider.
func selectProvision(
	ct *oci.ComponentTypeManifest,
	mapper meta.RESTMapper,
	approvedK8sCRDs []string,
	instProvider, compProvider, pinnedProvider string,
) (prov *oci.ProvisionSpec, providerID, failReason, failMessage string, err error) {
	provs := ct.EffectiveProvisions()
	if len(provs) == 0 {
		return nil, "", v1alpha1.ReasonProviderUnavailable,
			fmt.Sprintf("component type %q declares no provisioning options", ct.ID), nil
	}

	requested := strings.TrimSpace(instProvider)
	if requested == "" {
		requested = strings.TrimSpace(compProvider)
	}

	// Enforce provider immutability on already-provisioned instances so
	// live stateful workloads are never silently replaced.
	if pinnedProvider != "" {
		if requested != "" && requested != pinnedProvider {
			return nil, "", v1alpha1.ReasonProviderImmutable,
				fmt.Sprintf("provider is pinned to %q and cannot be changed to %q on an existing instance", pinnedProvider, requested), nil
		}
		requested = pinnedProvider
	}

	if requested != "" {
		for idx := range provs {
			p := &provs[idx]
			if p.EffectiveID(idx) != requested {
				continue
			}
			avail, reason, _, _, evalErr := evaluateSingleProvision(p, mapper, approvedK8sCRDs)
			if evalErr != nil {
				return nil, "", "", "", evalErr
			}
			if !avail {
				return nil, "", v1alpha1.ReasonProviderUnavailable,
					fmt.Sprintf("provider %q is unavailable: %s", requested, reason), nil
			}
			return p, requested, "", "", nil
		}
		return nil, "", v1alpha1.ReasonProviderUnavailable,
			fmt.Sprintf("provider %q is not declared by component type %q", requested, ct.ID), nil
	}

	// Auto-select the first available option in declaration order.
	var reasons []string
	for idx := range provs {
		p := &provs[idx]
		avail, reason, _, _, evalErr := evaluateSingleProvision(p, mapper, approvedK8sCRDs)
		if evalErr != nil {
			return nil, "", "", "", evalErr
		}
		if avail {
			return p, p.EffectiveID(idx), "", "", nil
		}
		reasons = append(reasons, fmt.Sprintf("%s (%s)", p.EffectiveID(idx), reason))
	}

	return nil, "", v1alpha1.ReasonProviderUnavailable,
		fmt.Sprintf("no compatible provider available for component type %q: %s", ct.ID, strings.Join(reasons, "; ")), nil
}

func sortedKeys(set map[string]struct{}) []string {
	if len(set) == 0 {
		return nil
	}
	out := make([]string, 0, len(set))
	for k := range set {
		out = append(out, k)
	}
	slices.Sort(out)
	return out
}
