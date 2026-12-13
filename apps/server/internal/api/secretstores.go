package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/moonrakeproject/moonrake/apps/server/internal/platform/apierr"
	"github.com/moonrakeproject/moonrake/apps/server/internal/platform/httpx"
	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
)

var (
	validSecretStoreNameRe = regexp.MustCompile(`^[a-z]([-a-z0-9]*[a-z0-9])?$`)
	validLabelKeyRe        = regexp.MustCompile(`^[A-Za-z0-9]([-A-Za-z0-9_./]*[A-Za-z0-9])?$`)
	validLabelValRe        = regexp.MustCompile(`^([A-Za-z0-9]([-A-Za-z0-9_.]*[A-Za-z0-9])?)?$`)
)

// SecretStoreResponse is the JSON view of a cluster-scoped SecretStore.
type SecretStoreResponse struct {
	Name      string                 `json:"name"`
	CreatedAt time.Time              `json:"createdAt"`
	Spec      spec.SecretStoreSpec   `json:"spec"`
	Status    spec.SecretStoreStatus `json:"status"`
}

// SharedSecretKeyResponse represents one secret key accessible to an
// Environment from a matching cluster-scoped SecretStore (never exposes values).
type SharedSecretKeyResponse struct {
	Key              string    `json:"key"`
	Store            string    `json:"store"`
	StoreDisplayName string    `json:"storeDisplayName,omitempty"`
	UpdatedAt        time.Time `json:"updatedAt,omitempty"`
}

// SecretStorePreviewProject describes one Project matched by a previewed access policy.
type SecretStorePreviewProject struct {
	Name                string   `json:"name"`
	DisplayName         string   `json:"displayName,omitempty"`
	MatchedEnvironments []string `json:"matchedEnvironments"`
}

// SecretStorePreviewResponse is returned by POST /api/secret-stores/preview.
type SecretStorePreviewResponse struct {
	MatchedProjects   []SecretStorePreviewProject `json:"matchedProjects"`
	TotalProjects     int                         `json:"totalProjects"`
	TotalEnvironments int                         `json:"totalEnvironments"`
}

func toSecretStoreResponse(s spec.SecretStore) SecretStoreResponse {
	return SecretStoreResponse{
		Name:      s.Name,
		CreatedAt: s.CreatedAt,
		Spec:      s.Spec,
		Status:    s.Status,
	}
}

func isSystemLabelKey(k string) bool {
	return strings.HasPrefix(k, "moonrake.io/") || strings.HasPrefix(k, "app.kubernetes.io/")
}

func userLabels(in map[string]string) map[string]string {
	if len(in) == 0 {
		return nil
	}
	out := make(map[string]string)
	for k, v := range in {
		if isSystemLabelKey(k) {
			continue
		}
		out[k] = v
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func validateLabelMap(labels map[string]string, allowSystem bool) (map[string]string, error) {
	if len(labels) == 0 {
		return nil, nil
	}
	if len(labels) > 64 {
		return nil, apierr.BadRequest("at most 64 labels are allowed")
	}
	out := make(map[string]string, len(labels))
	for rawK, rawV := range labels {
		k := strings.TrimSpace(rawK)
		v := strings.TrimSpace(rawV)
		if k == "" || len(k) > 128 || !validLabelKeyRe.MatchString(k) {
			return nil, apierr.BadRequest(fmt.Sprintf("invalid label key %q", rawK))
		}
		if !allowSystem && isSystemLabelKey(k) {
			return nil, apierr.BadRequest(fmt.Sprintf("label key %q uses a reserved prefix", k))
		}
		if len(v) > 63 || !validLabelValRe.MatchString(v) {
			return nil, apierr.BadRequest(fmt.Sprintf("invalid label value %q for key %q", rawV, k))
		}
		out[k] = v
	}
	return out, nil
}

func mergeUserLabels(existing, desired map[string]string) (map[string]string, error) {
	cleaned, err := validateLabelMap(desired, false)
	if err != nil {
		return nil, err
	}
	merged := make(map[string]string, len(existing)+len(cleaned))
	for k, v := range existing {
		if isSystemLabelKey(k) {
			merged[k] = v
		}
	}
	for k, v := range cleaned {
		merged[k] = v
	}
	if len(merged) == 0 {
		return nil, nil
	}
	return merged, nil
}

func normalizeSecretStoreAccess(in spec.SecretStoreAccess) (spec.SecretStoreAccess, error) {
	out := spec.SecretStoreAccess{
		AllProjects: in.AllProjects,
	}
	if len(in.Projects) > 0 {
		seen := make(map[string]struct{}, len(in.Projects))
		projects := make([]string, 0, len(in.Projects))
		for _, raw := range in.Projects {
			p := strings.TrimSpace(strings.ToLower(raw))
			if p == "" {
				continue
			}
			if _, ok := seen[p]; ok {
				continue
			}
			seen[p] = struct{}{}
			projects = append(projects, p)
		}
		sort.Strings(projects)
		out.Projects = projects
	}
	var err error
	if len(in.ProjectSelector) > 0 {
		out.ProjectSelector, err = validateLabelMap(in.ProjectSelector, true)
		if err != nil {
			return spec.SecretStoreAccess{}, err
		}
	}
	if len(in.EnvironmentSelector) > 0 {
		out.EnvironmentSelector, err = validateLabelMap(in.EnvironmentSelector, true)
		if err != nil {
			return spec.SecretStoreAccess{}, err
		}
	}
	return out, nil
}

func (h *Handler) secretStoreProviders(ctx context.Context) []spec.SecretStoreProviderSummary {
	if rp, ok := h.runtime.(driver.RuntimeSecretStoreProviders); ok {
		return rp.SecretStoreProviders(ctx)
	}
	return []spec.SecretStoreProviderSummary{
		{
			ID:            "kubernetes",
			DisplayName:   "Kubernetes Vault",
			Description:   "Built-in zero-knowledge sealed secrets decrypted by the Moonrake operator into native Kubernetes Secrets.",
			Delivery:      "k8s-secret",
			Writable:      true,
			ClientSealing: true,
			Available:     true,
		},
	}
}

func (h *Handler) listSecretStoreProviders(w http.ResponseWriter, r *http.Request) error {
	httpx.WriteJSON(w, http.StatusOK, h.secretStoreProviders(r.Context()))
	return nil
}

func (h *Handler) listSecretStores(w http.ResponseWriter, r *http.Request) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	list, err := st.SecretStores().List(r.Context())
	if err != nil {
		return apierr.FromDriver(err)
	}
	out := make([]SecretStoreResponse, 0, len(list))
	for i := range list {
		out = append(out, toSecretStoreResponse(list[i]))
	}
	httpx.WriteJSON(w, http.StatusOK, out)
	return nil
}

func (h *Handler) getSecretStore(w http.ResponseWriter, r *http.Request) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	obj, err := st.SecretStores().Get(r.Context(), r.PathValue("store"))
	if err != nil {
		return apierr.FromDriver(err)
	}
	httpx.WriteJSON(w, http.StatusOK, toSecretStoreResponse(obj))
	return nil
}

type createSecretStoreRequest struct {
	Name        string                 `json:"name"`
	DisplayName string                 `json:"displayName,omitempty"`
	Provider    string                 `json:"provider"`
	Delivery    string                 `json:"delivery,omitempty"`
	Writable    *bool                  `json:"writable,omitempty"`
	Access      spec.SecretStoreAccess `json:"access,omitempty"`
	Config      json.RawMessage        `json:"config,omitempty"`
}

func (h *Handler) createSecretStore(w http.ResponseWriter, r *http.Request) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	var req createSecretStoreRequest
	if err := httpx.DecodeJSON(r, &req); err != nil {
		return err
	}
	name := strings.TrimSpace(strings.ToLower(req.Name))
	if name == "" || len(name) > 32 || !validSecretStoreNameRe.MatchString(name) {
		return apierr.BadRequest("name must be 1-32 lowercase letters, digits, or hyphens")
	}
	if name == driver.DefaultSecretStoreName {
		return apierr.BadRequest("name 'default' is reserved for the built-in scoped secret store")
	}

	providerID := strings.TrimSpace(strings.ToLower(req.Provider))
	if providerID == "" {
		providerID = "kubernetes"
	}
	providers := h.secretStoreProviders(r.Context())
	idx := slices.IndexFunc(providers, func(p spec.SecretStoreProviderSummary) bool { return p.ID == providerID })
	if idx < 0 {
		return apierr.BadRequest(fmt.Sprintf("unknown secret store provider %q", providerID))
	}
	if !providers[idx].Available {
		reason := providers[idx].UnavailableReason
		if reason == "" {
			reason = "provider is not available on this runtime"
		}
		return apierr.BadRequest(fmt.Sprintf("secret store provider %q is unavailable: %s", providerID, reason))
	}

	access, err := normalizeSecretStoreAccess(req.Access)
	if err != nil {
		return err
	}
	delivery := strings.TrimSpace(req.Delivery)
	if delivery == "" {
		delivery = providers[idx].Delivery
	}
	writable := req.Writable
	if writable == nil {
		wVal := providers[idx].Writable
		writable = &wVal
	}

	created, err := st.SecretStores().Create(r.Context(), spec.SecretStore{
		Name: name,
		Spec: spec.SecretStoreSpec{
			DisplayName: strings.TrimSpace(req.DisplayName),
			Provider:    providerID,
			Delivery:    delivery,
			Writable:    writable,
			Access:      access,
			Config:      req.Config,
		},
	})
	if err != nil {
		return apierr.FromDriver(err)
	}
	httpx.WriteJSON(w, http.StatusCreated, toSecretStoreResponse(created))
	return nil
}

type patchSecretStoreRequest struct {
	DisplayName *string                 `json:"displayName,omitempty"`
	Access      *spec.SecretStoreAccess `json:"access,omitempty"`
	Writable    *bool                   `json:"writable,omitempty"`
	Config      *json.RawMessage        `json:"config,omitempty"`
}

func (h *Handler) patchSecretStore(w http.ResponseWriter, r *http.Request) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	var req patchSecretStoreRequest
	if err := httpx.DecodeJSON(r, &req); err != nil {
		return err
	}
	existing, err := st.SecretStores().Get(r.Context(), r.PathValue("store"))
	if err != nil {
		return apierr.FromDriver(err)
	}
	if req.DisplayName != nil {
		existing.Spec.DisplayName = strings.TrimSpace(*req.DisplayName)
	}
	if req.Access != nil {
		access, err := normalizeSecretStoreAccess(*req.Access)
		if err != nil {
			return err
		}
		existing.Spec.Access = access
	}
	if req.Writable != nil {
		wVal := *req.Writable
		existing.Spec.Writable = &wVal
	}
	if req.Config != nil {
		existing.Spec.Config = *req.Config
	}
	updated, err := st.SecretStores().Update(r.Context(), existing)
	if err != nil {
		return apierr.FromDriver(err)
	}
	httpx.WriteJSON(w, http.StatusOK, toSecretStoreResponse(updated))
	return nil
}

func (h *Handler) deleteSecretStore(w http.ResponseWriter, r *http.Request) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	ctx := r.Context()
	storeName := r.PathValue("store")
	if _, err := st.SecretStores().Get(ctx, storeName); err != nil {
		return apierr.FromDriver(err)
	}
	// Clean up sealed keys bucket best-effort before deleting the SecretStore CR.
	scope := driver.StoreSecretScope(storeName)
	if keys, err := st.Secrets().ListKeys(ctx, scope); err == nil && len(keys) > 0 {
		names := make([]string, len(keys))
		for i, k := range keys {
			names[i] = k.Key
		}
		_ = st.Secrets().DeleteKeys(ctx, scope, names)
	}
	if err := st.SecretStores().Delete(ctx, storeName); err != nil {
		return apierr.FromDriver(err)
	}
	httpx.NoContent(w)
	return nil
}

func (h *Handler) previewSecretStoreAccess(w http.ResponseWriter, r *http.Request) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	var req spec.SecretStoreAccess
	if err := httpx.DecodeJSON(r, &req); err != nil {
		return err
	}
	access, err := normalizeSecretStoreAccess(req)
	if err != nil {
		return err
	}
	ctx := r.Context()
	projects, err := st.Projects().List(ctx)
	if err != nil {
		return apierr.FromDriver(err)
	}

	matchedProjects := make([]SecretStorePreviewProject, 0)
	totalEnvs := 0
	for i := range projects {
		p := &projects[i]
		if !access.MatchesProject(p.Name, p.Labels) {
			continue
		}
		envs, err := st.Environments().List(ctx, p.Name)
		if err != nil && !errors.Is(err, driver.ErrNotFound) {
			return apierr.FromDriver(err)
		}
		matchedEnvNames := make([]string, 0, len(envs))
		for j := range envs {
			if access.MatchesEnvironment(p.Name, p.Labels, envs[j].Labels) {
				matchedEnvNames = append(matchedEnvNames, envs[j].Name)
			}
		}
		sort.Strings(matchedEnvNames)
		totalEnvs += len(matchedEnvNames)
		matchedProjects = append(matchedProjects, SecretStorePreviewProject{
			Name:                p.Name,
			DisplayName:         p.Spec.DisplayName,
			MatchedEnvironments: matchedEnvNames,
		})
	}
	sort.Slice(matchedProjects, func(i, j int) bool { return matchedProjects[i].Name < matchedProjects[j].Name })
	httpx.WriteJSON(w, http.StatusOK, SecretStorePreviewResponse{
		MatchedProjects:   matchedProjects,
		TotalProjects:     len(matchedProjects),
		TotalEnvironments: totalEnvs,
	})
	return nil
}

// ─── Shared SecretStore keys (admin write-only) ─────────────────────

func (h *Handler) listSecretStoreKeys(w http.ResponseWriter, r *http.Request) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	ctx := r.Context()
	storeName := r.PathValue("store")
	storeObj, err := st.SecretStores().Get(ctx, storeName)
	if err != nil {
		return apierr.FromDriver(err)
	}
	keys, err := st.Secrets().ListKeys(ctx, driver.StoreSecretScope(storeName))
	if err != nil {
		return apierr.FromDriver(err)
	}
	if len(keys) == 0 && len(storeObj.Status.Keys) > 0 {
		keys = storeObj.Status.Keys
	}
	httpx.WriteJSON(w, http.StatusOK, toSecretKeyResponses(keys, string(driver.ScopeStore), nil))
	return nil
}

func (h *Handler) upsertSecretStoreKeys(w http.ResponseWriter, r *http.Request) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	ctx := r.Context()
	storeName := r.PathValue("store")
	storeObj, err := st.SecretStores().Get(ctx, storeName)
	if err != nil {
		return apierr.FromDriver(err)
	}
	if !storeObj.Spec.IsWritable() {
		return apierr.BadRequest(fmt.Sprintf("secret store %q is read-only", storeName))
	}
	var req upsertSecretsRequest
	if err := httpx.DecodeJSON(r, &req); err != nil {
		return err
	}
	scope := driver.StoreSecretScope(storeName)
	if err := h.upsertScopedSecrets(ctx, st, scope, req); err != nil {
		return err
	}
	keys, err := st.Secrets().ListKeys(ctx, scope)
	if err != nil {
		return apierr.FromDriver(err)
	}
	httpx.WriteJSON(w, http.StatusOK, toSecretKeyResponses(keys, string(driver.ScopeStore), nil))
	return nil
}

func (h *Handler) deleteSecretStoreKey(w http.ResponseWriter, r *http.Request) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	ctx := r.Context()
	storeName, key := r.PathValue("store"), r.PathValue("key")
	storeObj, err := st.SecretStores().Get(ctx, storeName)
	if err != nil {
		return apierr.FromDriver(err)
	}
	if !storeObj.Spec.IsWritable() {
		return apierr.BadRequest(fmt.Sprintf("secret store %q is read-only", storeName))
	}
	if !validAPIKeyRe.MatchString(key) {
		return apierr.BadRequest("invalid secret key")
	}
	if err := st.Secrets().DeleteKeys(ctx, driver.StoreSecretScope(storeName), []string{key}); err != nil {
		return apierr.FromDriver(err)
	}
	httpx.NoContent(w)
	return nil
}

// ─── Environment-visible shared secret keys ─────────────────────────

func (h *Handler) listSharedEnvSecrets(w http.ResponseWriter, r *http.Request) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	ctx := r.Context()
	projectName, envName := r.PathValue("project"), r.PathValue("env")
	proj, err := h.requireProject(ctx, projectName)
	if err != nil {
		return err
	}
	envObj, err := h.requireEnvironment(ctx, projectName, envName)
	if err != nil {
		return err
	}

	// Route authorization already verified secrets.read on (project, env).
	// Read cluster-scoped SecretStore discovery metadata without requiring
	// cluster-admin RBAC for project/environment users.
	sysCtx := spec.WithoutIdentity(ctx)
	stores, err := st.SecretStores().List(sysCtx)
	if err != nil {
		return apierr.FromDriver(err)
	}

	out := make([]SharedSecretKeyResponse, 0)
	for i := range stores {
		storeObj := &stores[i]
		if !storeObj.Spec.Access.MatchesEnvironment(proj.Name, proj.Labels, envObj.Labels) {
			continue
		}
		keys := storeObj.Status.Keys
		if len(keys) == 0 && storeObj.Status.ObservedGeneration == 0 {
			if listed, err := st.Secrets().ListKeys(sysCtx, driver.StoreSecretScope(storeObj.Name)); err == nil {
				keys = listed
			}
		}
		for _, k := range keys {
			out = append(out, SharedSecretKeyResponse{
				Key:              k.Key,
				Store:            storeObj.Name,
				StoreDisplayName: storeObj.Spec.DisplayName,
				UpdatedAt:        k.UpdatedAt,
			})
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Key != out[j].Key {
			return out[i].Key < out[j].Key
		}
		return out[i].Store < out[j].Store
	})
	httpx.WriteJSON(w, http.StatusOK, out)
	return nil
}
