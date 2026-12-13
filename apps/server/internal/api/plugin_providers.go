package api

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"

	"github.com/moonrakeproject/moonrake/apps/server/internal/platform/apierr"
	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/packages/core/oci"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
)

func cloneRuntimePerms(in map[string][]string) map[string][]string {
	if len(in) == 0 {
		return nil
	}
	out := make(map[string][]string, len(in))
	for k, v := range in {
		out[k] = slices.Clone(v)
	}
	return out
}

func normalizeRuntimePerms(in map[string][]string) map[string][]string {
	if len(in) == 0 {
		return nil
	}
	out := make(map[string][]string, len(in))
	for rt, perms := range in {
		rt = strings.TrimSpace(strings.ToLower(rt))
		if rt == "" || len(perms) == 0 {
			continue
		}
		seen := make(map[string]struct{}, len(perms))
		cleaned := make([]string, 0, len(perms))
		for _, p := range perms {
			p = strings.TrimSpace(p)
			if p == "" {
				continue
			}
			if _, dup := seen[p]; dup {
				continue
			}
			seen[p] = struct{}{}
			cleaned = append(cleaned, p)
		}
		if len(cleaned) > 0 {
			slices.Sort(cleaned)
			out[rt] = cleaned
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func diffRuntimePermissions(declared, approved map[string][]string) map[string][]string {
	if len(declared) == 0 {
		return nil
	}
	out := make(map[string][]string)
	for rt, dec := range declared {
		app := approved[rt]
		var added []string
		for _, item := range dec {
			if !slices.Contains(app, item) {
				added = append(added, item)
			}
		}
		if len(added) > 0 {
			slices.Sort(added)
			out[rt] = added
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

// extractDeclaredRuntimePermissions inspects opaque runtime provision configs
// in a runtime-agnostic manner for any declared "requiredResources" entries
// ({ apiVersion, kind } or string identifiers) so the inspect UI can surface
// them before install.
func extractDeclaredRuntimePermissions(manifest *oci.Manifest) map[string][]string {
	if manifest == nil {
		return nil
	}
	byRuntime := make(map[string]map[string]struct{})
	for i := range manifest.ComponentTypes {
		provs := manifest.ComponentTypes[i].EffectiveProvisions()
		for j := range provs {
			p := &provs[j]
			if p.Runtime == "" || len(p.Config) == 0 {
				continue
			}
			var probe struct {
				RequiredResources []json.RawMessage `json:"requiredResources"`
			}
			if err := json.Unmarshal(p.Config, &probe); err != nil || len(probe.RequiredResources) == 0 {
				continue
			}
			for _, raw := range probe.RequiredResources {
				var asStr string
				if err := json.Unmarshal(raw, &asStr); err == nil && strings.TrimSpace(asStr) != "" {
					if byRuntime[p.Runtime] == nil {
						byRuntime[p.Runtime] = make(map[string]struct{})
					}
					byRuntime[p.Runtime][strings.TrimSpace(asStr)] = struct{}{}
					continue
				}
				var asRef struct {
					APIVersion string `json:"apiVersion"`
					Kind       string `json:"kind"`
				}
				if err := json.Unmarshal(raw, &asRef); err == nil &&
					strings.TrimSpace(asRef.APIVersion) != "" &&
					strings.TrimSpace(asRef.Kind) != "" {
					if byRuntime[p.Runtime] == nil {
						byRuntime[p.Runtime] = make(map[string]struct{})
					}
					byRuntime[p.Runtime][strings.TrimSpace(asRef.APIVersion)+"/"+strings.TrimSpace(asRef.Kind)] = struct{}{}
				}
			}
		}
	}
	if len(byRuntime) == 0 {
		return nil
	}
	out := make(map[string][]string, len(byRuntime))
	for rt, set := range byRuntime {
		list := make([]string, 0, len(set))
		for item := range set {
			list = append(list, item)
		}
		slices.Sort(list)
		out[rt] = list
	}
	return out
}

func isManifestCompatibleWithRuntime(cts []spec.PluginComponentTypeSummary, runtimeName string) bool {
	if runtimeName == "" || len(cts) == 0 {
		return true
	}
	for _, ct := range cts {
		if len(ct.SupportedRuntimes) == 0 {
			continue
		}
		if !slices.Contains(ct.SupportedRuntimes, runtimeName) {
			return false
		}
	}
	return true
}

func (h *Handler) validatePluginComponentProvider(ctx context.Context, pluginName, componentType, providerID string) error {
	plugin, err := h.requirePlugin(ctx, pluginName)
	if err != nil {
		return err
	}
	for _, ct := range plugin.Status.ComponentTypes {
		if ct.ID != componentType {
			continue
		}
		if len(ct.Providers) == 0 {
			return apierr.BadRequest(fmt.Sprintf("component type %q does not support provider selection", componentType))
		}
		for _, pr := range ct.Providers {
			if pr.ID != providerID {
				continue
			}
			if !pr.Available {
				reason := pr.UnavailableReason
				if reason == "" {
					reason = "provider prerequisites are not met on this cluster"
				}
				return apierr.BadRequest(fmt.Sprintf("provider %q is unavailable: %s", providerID, reason))
			}
			return nil
		}
		return apierr.BadRequest(fmt.Sprintf("unknown provider %q for component type %q", providerID, componentType))
	}
	return apierr.BadRequest(fmt.Sprintf("component type %q not found in plugin %q", componentType, pluginName))
}

func (h *Handler) runtimeTarget(ctx context.Context, project, env, component string) driver.Target {
	target := driver.Target{
		Project:     project,
		Environment: env,
		Component:   component,
	}
	if h.state == nil {
		return target
	}
	inst, err := h.state.Instances().Get(ctx, project, env, component)
	if err == nil && inst.Status.Runtime != nil && len(inst.Status.Runtime.PodSelector) > 0 {
		target.Selector = inst.Status.Runtime.PodSelector
	}
	return target
}
