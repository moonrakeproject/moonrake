package api

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/moonrakeproject/moonrake/apps/server/internal/platform/apierr"
	"github.com/moonrakeproject/moonrake/apps/server/internal/platform/httpx"
	"github.com/moonrakeproject/moonrake/packages/core/bus"
	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/packages/core/rbac"
	"github.com/moonrakeproject/moonrake/packages/core/schema"
	"github.com/moonrakeproject/moonrake/packages/core/seal"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
)

const (
	changesetSealedSecretsName = "changeset-pending-sealed-secrets"
	legacyEnvVarsSecretName    = "moonrake-env-vars"
)

var (
	instanceReadyTimeout  = 10 * time.Second
	instanceReadyInterval = 200 * time.Millisecond
)

// ChangesetResponse is returned by the Changeset GET, stage, discard, and SSE endpoints.
type ChangesetResponse struct {
	Name            string              `json:"name"`
	Project         string              `json:"project"`
	Environment     string              `json:"environment"`
	ResourceVersion string              `json:"resourceVersion,omitempty"`
	Changes         []spec.StagedChange `json:"changes"`
	CreatedAt       *time.Time          `json:"createdAt,omitempty"`
	UpdatedAt       *time.Time          `json:"updatedAt,omitempty"`
}

// DeployChangesetResponse is returned by POST .../changeset/deploy on success.
type DeployChangesetResponse struct {
	Applied   int `json:"applied"`
	Remaining int `json:"remaining,omitempty"`
}

type deployChangeSelector struct {
	Kind string `json:"kind"`
	Name string `json:"name"`
}

type deployChangesetRequest struct {
	Changes []deployChangeSelector `json:"changes,omitempty"`
}

// DeployChangeRef identifies one staged change in deploy failure details.
type DeployChangeRef struct {
	Kind      string              `json:"kind"`
	Name      string              `json:"name"`
	Operation spec.StagedChangeOp `json:"operation"`
}

// DeployChangesetFailure is attached as APIError.Details when deploy fails partway through.
type DeployChangesetFailure struct {
	Applied   []DeployChangeRef `json:"applied"`
	Failed    DeployChangeRef   `json:"failed"`
	Remaining []DeployChangeRef `json:"remaining"`
}

type stageChangeRequest struct {
	Operation spec.StagedChangeOp `json:"operation"`
	Patch     json.RawMessage     `json:"patch,omitempty"`
	Sealed    string              `json:"sealed,omitempty"`
	Value     *string             `json:"value,omitempty"`
}

func emptyChangesetResponse(project, env string) ChangesetResponse {
	return ChangesetResponse{
		Name:        spec.PendingChangesetName,
		Project:     project,
		Environment: env,
		Changes:     make([]spec.StagedChange, 0),
	}
}

func toChangesetResponse(cs spec.Changeset) ChangesetResponse {
	name := cs.Name
	if name == "" {
		name = spec.PendingChangesetName
	}
	changes := make([]spec.StagedChange, 0, len(cs.Changes))
	for _, ch := range cs.Changes {
		ch.Patch = cloneRawJSON(ch.Patch)
		changes = append(changes, ch)
	}
	resp := ChangesetResponse{
		Name:            name,
		Project:         cs.Project,
		Environment:     cs.Environment,
		ResourceVersion: cs.ResourceVersion,
		Changes:         changes,
	}
	if !cs.CreatedAt.IsZero() {
		t := cs.CreatedAt
		resp.CreatedAt = &t
	}
	if !cs.UpdatedAt.IsZero() {
		t := cs.UpdatedAt
		resp.UpdatedAt = &t
	}
	return resp
}

func normalizeStagedKindAndName(rawKind, rawName string) (string, string, bool) {
	k := strings.TrimSpace(rawKind)
	n := strings.TrimSpace(rawName)
	switch strings.ToLower(k) {
	case spec.StagedKindComponent:
		return spec.StagedKindComponent, strings.ToLower(n), true
	case spec.StagedKindInstance:
		return spec.StagedKindInstance, strings.ToLower(n), true
	case spec.StagedKindEnvironment:
		return spec.StagedKindEnvironment, strings.ToLower(n), true
	case spec.StagedKindSecret:
		return spec.StagedKindSecret, n, true
	case strings.ToLower(spec.StagedKindInstanceSecret):
		inst, key, ok := strings.Cut(n, ":")
		if !ok {
			return spec.StagedKindInstanceSecret, n, true
		}
		return spec.StagedKindInstanceSecret, strings.ToLower(strings.TrimSpace(inst)) + ":" + strings.TrimSpace(key), true
	default:
		return k, n, false
	}
}

func isSecretStagedKind(kind string) bool {
	return kind == spec.StagedKindSecret || kind == spec.StagedKindInstanceSecret
}

func parseInstanceSecretName(name string) (instance, key string, err error) {
	inst, k, ok := strings.Cut(name, ":")
	if !ok || inst == "" || k == "" {
		return "", "", apierr.BadRequest("instanceSecret name must be <instance>:<KEY>")
	}
	if strings.ContainsAny(inst, "/:_") {
		return "", "", apierr.BadRequest("invalid instance name in instanceSecret")
	}
	if !validAPIKeyRe.MatchString(k) {
		return "", "", apierr.BadRequest("invalid secret key: " + k)
	}
	return inst, k, nil
}

func stagedSecretStorageKey(kind, name string) (string, error) {
	switch kind {
	case spec.StagedKindSecret:
		if !validAPIKeyRe.MatchString(name) {
			return "", apierr.BadRequest("invalid secret key: " + name)
		}
		return "env__" + name, nil
	case spec.StagedKindInstanceSecret:
		inst, key, err := parseInstanceSecretName(name)
		if err != nil {
			return "", err
		}
		return "inst__" + inst + "__" + key, nil
	default:
		return "", apierr.BadRequest("unsupported secret staged kind")
	}
}

func stagedSecretScopeAndKey(project, env, kind, name string) (driver.SecretScope, string, error) {
	switch kind {
	case spec.StagedKindSecret:
		if !validAPIKeyRe.MatchString(name) {
			return driver.SecretScope{}, "", apierr.BadRequest("invalid secret key: " + name)
		}
		return driver.EnvSecretScope(project, env), name, nil
	case spec.StagedKindInstanceSecret:
		inst, key, err := parseInstanceSecretName(name)
		if err != nil {
			return driver.SecretScope{}, "", err
		}
		return driver.InstanceSecretScope(project, env, inst), key, nil
	default:
		return driver.SecretScope{}, "", apierr.BadRequest("unsupported secret staged kind")
	}
}

func isValidStagedOp(op spec.StagedChangeOp) bool {
	switch op {
	case spec.StagedChangeCreate, spec.StagedChangeUpdate, spec.StagedChangeDelete:
		return true
	default:
		return false
	}
}

func decodeStrictJSON(raw json.RawMessage, dst any) error {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return apierr.BadRequest("patch is required")
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return apierr.BadRequest("invalid patch JSON: " + err.Error())
	}
	if err := dec.Decode(&struct{}{}); err != io.EOF {
		return apierr.BadRequest("invalid patch JSON: unexpected trailing data")
	}
	return nil
}

func findStagedChange(changes []spec.StagedChange, kind, name string) int {
	for i := range changes {
		if changes[i].Kind == kind && changes[i].Name == name {
			return i
		}
	}
	return -1
}

func removeStagedChange(changes []spec.StagedChange, kind, name string) []spec.StagedChange {
	idx := findStagedChange(changes, kind, name)
	if idx < 0 {
		return changes
	}
	return append(changes[:idx], changes[idx+1:]...)
}

func (h *Handler) getEnvChangeset(w http.ResponseWriter, r *http.Request) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	project, env := r.PathValue("project"), r.PathValue("env")
	if _, err := h.requireEnvironment(r.Context(), project, env); err != nil {
		return err
	}
	cs, err := st.Changesets().Get(r.Context(), project, env)
	if err != nil {
		if errors.Is(err, driver.ErrNotFound) {
			httpx.WriteJSON(w, http.StatusOK, emptyChangesetResponse(project, env))
			return nil
		}
		return apierr.FromDriver(err)
	}
	httpx.WriteJSON(w, http.StatusOK, toChangesetResponse(cs))
	return nil
}

func (h *Handler) stageEnvChange(w http.ResponseWriter, r *http.Request) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	ctx := r.Context()
	project, env := r.PathValue("project"), r.PathValue("env")
	kind, name, validKind := normalizeStagedKindAndName(r.PathValue("kind"), r.PathValue("name"))

	if !validKind {
		return apierr.BadRequest(fmt.Sprintf("invalid change kind %q", kind))
	}
	if name == "" {
		return apierr.BadRequest("name is required")
	}
	if kind == spec.StagedKindEnvironment && name != strings.TrimSpace(strings.ToLower(env)) {
		return apierr.BadRequest(fmt.Sprintf("environment change name %q must match environment %q", name, env))
	}

	var req stageChangeRequest
	if err := httpx.DecodeJSON(r, &req); err != nil {
		return err
	}
	op := spec.StagedChangeOp(strings.TrimSpace(strings.ToLower(string(req.Operation))))
	if !isValidStagedOp(op) {
		return apierr.BadRequest(fmt.Sprintf("invalid operation %q", req.Operation))
	}

	// Staging a secret additionally requires secrets.write in this environment so
	// custom roles with changesets.write alone cannot stage secret values.
	if isSecretStagedKind(kind) {
		if err := h.require(ctx, driver.Permission{
			Action: rbac.ActionSecretsWrite,
			Scope:  driver.Scope{Level: driver.ScopeEnvironment, Project: project, Environment: env},
		}); err != nil {
			return err
		}
		if _, _, err := stagedSecretScopeAndKey(project, env, kind, name); err != nil {
			return err
		}
	}

	if _, err := h.requireEnvironment(ctx, project, env); err != nil {
		return err
	}

	cs, err := st.Changesets().Get(ctx, project, env)
	if err != nil {
		if errors.Is(err, driver.ErrNotFound) {
			cs = spec.Changeset{
				Name:        spec.PendingChangesetName,
				Project:     project,
				Environment: env,
			}
		} else {
			return apierr.FromDriver(err)
		}
	}

	id := identity(ctx)
	now := time.Now().UTC()
	var secretsToSync map[string]string

	switch kind {
	case spec.StagedKindSecret, spec.StagedKindInstanceSecret:
		stagedSecrets, err := st.Changesets().GetStagedSecrets(ctx, project, env)
		if err != nil {
			return apierr.FromDriver(err)
		}
		if stagedSecrets == nil {
			stagedSecrets = map[string]string{}
		}
		if err := h.stageSecretChange(ctx, st, project, env, kind, name, op, req, &cs, stagedSecrets, id.User, now); err != nil {
			return err
		}
		secretsToSync = stagedSecrets

	case spec.StagedKindComponent:
		if err := h.stageComponentChange(ctx, st, project, name, op, req, &cs, id.User, now); err != nil {
			return err
		}

	case spec.StagedKindInstance:
		if err := h.stageInstanceChange(ctx, st, project, env, name, op, req, &cs, id.User, now); err != nil {
			return err
		}

	case spec.StagedKindEnvironment:
		if err := h.stageEnvironmentChange(name, op, req, &cs, id.User, now); err != nil {
			return err
		}
	}

	if len(cs.Changes) == 0 {
		if err := st.Changesets().Delete(ctx, project, env); err != nil && !errors.Is(err, driver.ErrNotFound) {
			return apierr.FromDriver(err)
		}
		resp := emptyChangesetResponse(project, env)
		h.publishChangeset(ctx, resp)
		httpx.WriteJSON(w, http.StatusOK, resp)
		return nil
	}

	cs.Name = spec.PendingChangesetName
	cs.Project = project
	cs.Environment = env
	cs.UpdatedAt = now

	saved, err := st.Changesets().Upsert(ctx, cs, secretsToSync)
	if err != nil {
		return apierr.FromDriver(err)
	}
	resp := toChangesetResponse(saved)
	h.publishChangeset(ctx, resp)
	httpx.WriteJSON(w, http.StatusOK, resp)
	return nil
}

func (h *Handler) resolveStagedCiphertext(
	ctx context.Context,
	st driver.State,
	scope driver.SecretScope,
	key string,
	req stageChangeRequest,
) (string, error) {
	sealedStore, supportsSealing := st.Secrets().(driver.SealedSecretStore)
	if req.Sealed != "" {
		if req.Value != nil {
			return "", apierr.BadRequest("provide either sealed or value, not both")
		}
		env, err := seal.ParseEnvelope(req.Sealed)
		if err != nil {
			return "", apierr.BadRequest("invalid sealed secret: " + err.Error())
		}
		if supportsSealing {
			pub, err := sealedStore.GetPublicKey(ctx, scope)
			if err != nil {
				return "", apierr.FromDriver(err)
			}
			if env.KeyID != pub.KeyID {
				return "", apierr.Conflict("secret sealed with stale public key; refresh and retry")
			}
		}
		return req.Sealed, nil
	}
	if req.Value == nil {
		return "", apierr.BadRequest("sealed or value is required")
	}
	if !supportsSealing {
		return *req.Value, nil
	}
	sealingKey, err := sealedStore.GetPublicKey(ctx, scope)
	if err != nil {
		return "", apierr.FromDriver(err)
	}
	pub, err := seal.ParsePublicKey(sealingKey.KeyID, sealingKey.Algorithm, sealingKey.PublicKey)
	if err != nil {
		return "", apierr.Internal(err)
	}
	ct, err := seal.Seal(pub, scope.AAD(key), []byte(*req.Value))
	if err != nil {
		return "", apierr.Internal(err)
	}
	return ct, nil
}

func (h *Handler) stageSecretChange(
	ctx context.Context,
	st driver.State,
	project, env, kind, name string,
	op spec.StagedChangeOp,
	req stageChangeRequest,
	cs *spec.Changeset,
	stagedSecrets map[string]string,
	actor string,
	now time.Time,
) error {
	scope, key, err := stagedSecretScopeAndKey(project, env, kind, name)
	if err != nil {
		return err
	}
	storageKey, err := stagedSecretStorageKey(kind, name)
	if err != nil {
		return err
	}

	var ciphertext string
	if op == spec.StagedChangeCreate || op == spec.StagedChangeUpdate {
		ciphertext, err = h.resolveStagedCiphertext(ctx, st, scope, key, req)
		if err != nil {
			return err
		}
	}

	idx := findStagedChange(cs.Changes, kind, name)
	if idx < 0 {
		if op == spec.StagedChangeDelete {
			delete(stagedSecrets, storageKey)
			cs.Changes = append(cs.Changes, spec.StagedChange{
				Kind:      kind,
				Name:      name,
				Operation: spec.StagedChangeDelete,
				Actor:     actor,
				UpdatedAt: now,
			})
			return nil
		}
		stagedSecrets[storageKey] = ciphertext
		cs.Changes = append(cs.Changes, spec.StagedChange{
			Kind:      kind,
			Name:      name,
			Operation: op,
			SecretRef: changesetSealedSecretsName,
			Actor:     actor,
			UpdatedAt: now,
		})
		return nil
	}

	existing := cs.Changes[idx]
	switch existing.Operation {
	case spec.StagedChangeCreate:
		if op == spec.StagedChangeDelete {
			cs.Changes = append(cs.Changes[:idx], cs.Changes[idx+1:]...)
			delete(stagedSecrets, storageKey)
			return nil
		}
		stagedSecrets[storageKey] = ciphertext
		cs.Changes[idx] = spec.StagedChange{
			Kind:      kind,
			Name:      name,
			Operation: spec.StagedChangeCreate,
			SecretRef: changesetSealedSecretsName,
			Actor:     actor,
			UpdatedAt: now,
		}
		return nil

	case spec.StagedChangeUpdate:
		if op == spec.StagedChangeDelete {
			delete(stagedSecrets, storageKey)
			cs.Changes[idx] = spec.StagedChange{
				Kind:      kind,
				Name:      name,
				Operation: spec.StagedChangeDelete,
				Actor:     actor,
				UpdatedAt: now,
			}
			return nil
		}
		stagedSecrets[storageKey] = ciphertext
		cs.Changes[idx] = spec.StagedChange{
			Kind:      kind,
			Name:      name,
			Operation: spec.StagedChangeUpdate,
			SecretRef: changesetSealedSecretsName,
			Actor:     actor,
			UpdatedAt: now,
		}
		return nil

	case spec.StagedChangeDelete:
		if op == spec.StagedChangeDelete {
			delete(stagedSecrets, storageKey)
			cs.Changes[idx] = spec.StagedChange{
				Kind:      kind,
				Name:      name,
				Operation: spec.StagedChangeDelete,
				Actor:     actor,
				UpdatedAt: now,
			}
			return nil
		}
		newOp := spec.StagedChangeCreate
		if liveKeys, err := st.Secrets().ListKeys(ctx, scope); err == nil {
			for _, lk := range liveKeys {
				if lk.Key == key {
					newOp = spec.StagedChangeUpdate
					break
				}
			}
		}
		stagedSecrets[storageKey] = ciphertext
		cs.Changes[idx] = spec.StagedChange{
			Kind:      kind,
			Name:      name,
			Operation: newOp,
			SecretRef: changesetSealedSecretsName,
			Actor:     actor,
			UpdatedAt: now,
		}
		return nil
	}
	return nil
}

func (h *Handler) stageComponentChange(
	ctx context.Context,
	st driver.State,
	project, name string,
	op spec.StagedChangeOp,
	req stageChangeRequest,
	cs *spec.Changeset,
	actor string,
	now time.Time,
) error {
	idx := findStagedChange(cs.Changes, spec.StagedKindComponent, name)

	// Delete handling.
	if op == spec.StagedChangeDelete {
		if idx >= 0 && cs.Changes[idx].Operation == spec.StagedChangeCreate {
			cs.Changes = append(cs.Changes[:idx], cs.Changes[idx+1:]...)
			cs.Changes = removeStagedChange(cs.Changes, spec.StagedKindInstance, name)
			return nil
		}
		if _, err := h.requireComponent(ctx, project, name); err != nil {
			return err
		}
		entry := spec.StagedChange{
			Kind:      spec.StagedKindComponent,
			Name:      name,
			Operation: spec.StagedChangeDelete,
			Actor:     actor,
			UpdatedAt: now,
		}
		if idx < 0 {
			cs.Changes = append(cs.Changes, entry)
		} else {
			cs.Changes[idx] = entry
		}
		return nil
	}

	// Create handling.
	if op == spec.StagedChangeCreate {
		var createReq createComponentRequest
		if err := decodeStrictJSON(req.Patch, &createReq); err != nil {
			return err
		}
		if trimmed := strings.TrimSpace(strings.ToLower(createReq.Name)); trimmed != "" && trimmed != name {
			return apierr.BadRequest(fmt.Sprintf("component patch name %q does not match path %q", createReq.Name, name))
		}
		createReq.Name = name

		// If replacing a staged delete (or update) on a still-existing live component,
		// coalesce into an update patch instead of a conflicting create.
		if idx >= 0 && (cs.Changes[idx].Operation == spec.StagedChangeDelete || cs.Changes[idx].Operation == spec.StagedChangeUpdate) {
			liveComp, getErr := st.Components().Get(ctx, project, name)
			switch {
			case getErr == nil:
				patchReq := createToPatchComponent(createReq)
				if cs.Changes[idx].Operation == spec.StagedChangeUpdate {
					var existingPatch patchComponentRequest
					if err := decodeStrictJSON(cs.Changes[idx].Patch, &existingPatch); err != nil {
						return err
					}
					var mergeErr error
					patchReq, mergeErr = mergeComponentPatches(existingPatch, patchReq)
					if mergeErr != nil {
						return mergeErr
					}
				}
				if _, err := h.applyComponentPatch(ctx, project, liveComp, patchReq); err != nil {
					return err
				}
				raw, err := json.Marshal(patchReq)
				if err != nil {
					return apierr.Internal(err)
				}
				cs.Changes[idx] = spec.StagedChange{
					Kind:      spec.StagedKindComponent,
					Name:      name,
					Operation: spec.StagedChangeUpdate,
					Patch:     raw,
					Actor:     actor,
					UpdatedAt: now,
				}
				return nil
			case !errors.Is(getErr, driver.ErrNotFound):
				return apierr.FromDriver(getErr)
			}
		}

		_, normalizedReq, err := h.buildComponentFromCreate(ctx, project, createReq)
		if err != nil {
			return err
		}
		raw, err := json.Marshal(normalizedReq)
		if err != nil {
			return apierr.Internal(err)
		}
		entry := spec.StagedChange{
			Kind:      spec.StagedKindComponent,
			Name:      name,
			Operation: spec.StagedChangeCreate,
			Patch:     raw,
			Actor:     actor,
			UpdatedAt: now,
		}
		if idx < 0 {
			cs.Changes = append(cs.Changes, entry)
		} else {
			cs.Changes[idx] = entry
		}
		return nil
	}

	// Update handling.
	var incomingPatch patchComponentRequest
	if err := decodeStrictJSON(req.Patch, &incomingPatch); err != nil {
		return err
	}

	// Existing create + incoming update => merge into create patch and keep operation=create.
	if idx >= 0 && cs.Changes[idx].Operation == spec.StagedChangeCreate {
		var existingCreate createComponentRequest
		if err := decodeStrictJSON(cs.Changes[idx].Patch, &existingCreate); err != nil {
			return err
		}
		existingCreate.Name = name
		mergedCreate, err := mergePatchIntoCreateComponent(existingCreate, incomingPatch)
		if err != nil {
			return err
		}
		_, normalizedReq, err := h.buildComponentFromCreate(ctx, project, mergedCreate)
		if err != nil {
			return err
		}
		raw, err := json.Marshal(normalizedReq)
		if err != nil {
			return apierr.Internal(err)
		}
		cs.Changes[idx] = spec.StagedChange{
			Kind:      spec.StagedKindComponent,
			Name:      name,
			Operation: spec.StagedChangeCreate,
			Patch:     raw,
			Actor:     actor,
			UpdatedAt: now,
		}
		return nil
	}

	mergedPatch := incomingPatch
	if idx >= 0 && cs.Changes[idx].Operation == spec.StagedChangeUpdate {
		var existingPatch patchComponentRequest
		if err := decodeStrictJSON(cs.Changes[idx].Patch, &existingPatch); err != nil {
			return err
		}
		var err error
		mergedPatch, err = mergeComponentPatches(existingPatch, incomingPatch)
		if err != nil {
			return err
		}
	}

	liveComp, err := h.requireComponent(ctx, project, name)
	if err != nil {
		return err
	}
	if mergedPatch.Settings != nil {
		if liveComp.Spec.Plugin == "" || liveComp.Spec.ComponentType == "" {
			return apierr.BadRequest("settings can only be updated on plugin-backed components")
		}
		normalizedSettings, err := schema.NormalizeObject(*mergedPatch.Settings)
		if err != nil {
			return apierr.BadRequest("invalid settings: " + err.Error())
		}
		normRaw := json.RawMessage(normalizedSettings)
		mergedPatch.Settings = &normRaw
	}
	if _, err := h.applyComponentPatch(ctx, project, liveComp, mergedPatch); err != nil {
		return err
	}

	raw, err := json.Marshal(mergedPatch)
	if err != nil {
		return apierr.Internal(err)
	}
	entry := spec.StagedChange{
		Kind:      spec.StagedKindComponent,
		Name:      name,
		Operation: spec.StagedChangeUpdate,
		Patch:     raw,
		Actor:     actor,
		UpdatedAt: now,
	}
	if idx < 0 {
		cs.Changes = append(cs.Changes, entry)
	} else {
		cs.Changes[idx] = entry
	}
	return nil
}

func (h *Handler) stageInstanceChange(
	ctx context.Context,
	st driver.State,
	project, env, name string,
	op spec.StagedChangeOp,
	req stageChangeRequest,
	cs *spec.Changeset,
	actor string,
	now time.Time,
) error {
	if op != spec.StagedChangeUpdate {
		return apierr.BadRequest("instance changes only support update operation")
	}
	var incomingPatch patchInstanceRequest
	if err := decodeStrictJSON(req.Patch, &incomingPatch); err != nil {
		return err
	}

	idx := findStagedChange(cs.Changes, spec.StagedKindInstance, name)
	mergedPatch := incomingPatch
	if idx >= 0 {
		var existingPatch patchInstanceRequest
		if err := decodeStrictJSON(cs.Changes[idx].Patch, &existingPatch); err != nil {
			return err
		}
		var err error
		mergedPatch, err = mergeInstancePatches(existingPatch, incomingPatch)
		if err != nil {
			return err
		}
	} else if mergedPatch.Provider != nil {
		p := strings.TrimSpace(*mergedPatch.Provider)
		mergedPatch.Provider = &p
	}

	if mergedPatch.Settings != nil && !mergedPatch.ClearSettings {
		pluginName, componentType, compProvider, baseSettings, err := h.resolveEffectiveComponentForInstance(ctx, project, name, cs.Changes)
		if err != nil {
			return err
		}
		if pluginName == "" || componentType == "" {
			return apierr.BadRequest("settings can only be updated on plugin-backed components")
		}
		normalizedOverride, err := schema.NormalizeObject(*mergedPatch.Settings)
		if err != nil {
			return apierr.BadRequest("invalid settings: " + err.Error())
		}
		mergedSettings, err := schema.DeepMergeObjects(baseSettings, normalizedOverride)
		if err != nil {
			return apierr.BadRequest("invalid settings: " + err.Error())
		}
		var instStatusProvider, instSpecProvider string
		if inst, err := st.Instances().Get(ctx, project, env, name); err == nil {
			instStatusProvider = strings.TrimSpace(inst.Status.Provider)
			instSpecProvider = strings.TrimSpace(inst.Spec.Provider)
		} else if !errors.Is(err, driver.ErrNotFound) && !errors.Is(err, driver.ErrForbidden) {
			return apierr.FromDriver(err)
		}
		if mergedPatch.Provider != nil {
			instSpecProvider = strings.TrimSpace(*mergedPatch.Provider)
		}
		effectiveProvider := firstNonEmpty(instStatusProvider, instSpecProvider, compProvider)
		if _, err := h.validatePluginComponentSettings(ctx, project, pluginName, componentType, effectiveProvider, mergedSettings); err != nil {
			return err
		}
		normRaw := json.RawMessage(normalizedOverride)
		mergedPatch.Settings = &normRaw
	}

	raw, err := json.Marshal(mergedPatch)
	if err != nil {
		return apierr.Internal(err)
	}
	entry := spec.StagedChange{
		Kind:      spec.StagedKindInstance,
		Name:      name,
		Operation: spec.StagedChangeUpdate,
		Patch:     raw,
		Actor:     actor,
		UpdatedAt: now,
	}
	if idx < 0 {
		cs.Changes = append(cs.Changes, entry)
	} else {
		cs.Changes[idx] = entry
	}
	return nil
}

func (h *Handler) resolveEffectiveComponentForInstance(
	ctx context.Context,
	project, name string,
	changes []spec.StagedChange,
) (pluginName, componentType, provider string, baseSettings json.RawMessage, err error) {
	if compIdx := findStagedChange(changes, spec.StagedKindComponent, name); compIdx >= 0 {
		stagedComp := changes[compIdx]
		if stagedComp.Operation == spec.StagedChangeCreate {
			var createReq createComponentRequest
			if err := decodeStrictJSON(stagedComp.Patch, &createReq); err != nil {
				return "", "", "", nil, err
			}
			return createReq.Plugin, firstNonEmpty(createReq.ComponentType, createReq.Type), strings.TrimSpace(createReq.Provider), createReq.Settings, nil
		}
	}

	comp, err := h.requireComponent(ctx, project, name)
	if err != nil {
		return "", "", "", nil, err
	}
	settings := comp.Spec.Settings
	if compIdx := findStagedChange(changes, spec.StagedKindComponent, name); compIdx >= 0 && changes[compIdx].Operation == spec.StagedChangeUpdate {
		var patchReq patchComponentRequest
		if err := decodeStrictJSON(changes[compIdx].Patch, &patchReq); err == nil && patchReq.Settings != nil {
			settings = *patchReq.Settings
		}
	}
	return comp.Spec.Plugin, comp.Spec.ComponentType, strings.TrimSpace(comp.Spec.Provider), settings, nil
}

func (h *Handler) stageEnvironmentChange(
	name string,
	op spec.StagedChangeOp,
	req stageChangeRequest,
	cs *spec.Changeset,
	actor string,
	now time.Time,
) error {
	if op != spec.StagedChangeUpdate {
		return apierr.BadRequest("environment changes only support update operation")
	}
	var incomingPatch patchEnvironmentRequest
	if err := decodeStrictJSON(req.Patch, &incomingPatch); err != nil {
		return err
	}

	idx := findStagedChange(cs.Changes, spec.StagedKindEnvironment, name)
	mergedPatch := incomingPatch
	if idx >= 0 {
		var existingPatch patchEnvironmentRequest
		if err := decodeStrictJSON(cs.Changes[idx].Patch, &existingPatch); err != nil {
			return err
		}
		if incomingPatch.DisplayName != nil {
			dn := strings.TrimSpace(*incomingPatch.DisplayName)
			existingPatch.DisplayName = &dn
		}
		if incomingPatch.Variables != nil {
			vars := slices.Clone(*incomingPatch.Variables)
			existingPatch.Variables = &vars
		}
		mergedPatch = existingPatch
	} else if mergedPatch.DisplayName != nil {
		dn := strings.TrimSpace(*mergedPatch.DisplayName)
		mergedPatch.DisplayName = &dn
	}

	raw, err := json.Marshal(mergedPatch)
	if err != nil {
		return apierr.Internal(err)
	}
	entry := spec.StagedChange{
		Kind:      spec.StagedKindEnvironment,
		Name:      name,
		Operation: spec.StagedChangeUpdate,
		Patch:     raw,
		Actor:     actor,
		UpdatedAt: now,
	}
	if idx < 0 {
		cs.Changes = append(cs.Changes, entry)
	} else {
		cs.Changes[idx] = entry
	}
	return nil
}

func (h *Handler) discardEnvChange(w http.ResponseWriter, r *http.Request) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	ctx := r.Context()
	project, env := r.PathValue("project"), r.PathValue("env")
	kind, name, validKind := normalizeStagedKindAndName(r.PathValue("kind"), r.PathValue("name"))

	if !validKind {
		return apierr.BadRequest(fmt.Sprintf("invalid change kind %q", kind))
	}
	if name == "" {
		return apierr.BadRequest("name is required")
	}
	if _, err := h.requireEnvironment(ctx, project, env); err != nil {
		return err
	}

	cs, err := st.Changesets().Get(ctx, project, env)
	if err != nil {
		if errors.Is(err, driver.ErrNotFound) {
			httpx.WriteJSON(w, http.StatusOK, emptyChangesetResponse(project, env))
			return nil
		}
		return apierr.FromDriver(err)
	}

	idx := findStagedChange(cs.Changes, kind, name)
	if idx < 0 {
		httpx.WriteJSON(w, http.StatusOK, toChangesetResponse(cs))
		return nil
	}

	removedOp := cs.Changes[idx].Operation
	cs.Changes = append(cs.Changes[:idx], cs.Changes[idx+1:]...)
	if kind == spec.StagedKindComponent && removedOp == spec.StagedChangeCreate {
		cs.Changes = removeStagedChange(cs.Changes, spec.StagedKindInstance, name)
	}

	if len(cs.Changes) == 0 {
		if err := st.Changesets().Delete(ctx, project, env); err != nil && !errors.Is(err, driver.ErrNotFound) {
			return apierr.FromDriver(err)
		}
		resp := emptyChangesetResponse(project, env)
		h.publishChangeset(ctx, resp)
		httpx.WriteJSON(w, http.StatusOK, resp)
		return nil
	}

	var secretsToSync map[string]string
	if isSecretStagedKind(kind) {
		stagedSecrets, err := st.Changesets().GetStagedSecrets(ctx, project, env)
		if err != nil {
			return apierr.FromDriver(err)
		}
		if stagedSecrets == nil {
			stagedSecrets = map[string]string{}
		}
		if storageKey, err := stagedSecretStorageKey(kind, name); err == nil {
			delete(stagedSecrets, storageKey)
		}
		secretsToSync = stagedSecrets
	}

	cs.UpdatedAt = time.Now().UTC()
	saved, err := st.Changesets().Upsert(ctx, cs, secretsToSync)
	if err != nil {
		return apierr.FromDriver(err)
	}
	resp := toChangesetResponse(saved)
	h.publishChangeset(ctx, resp)
	httpx.WriteJSON(w, http.StatusOK, resp)
	return nil
}

func (h *Handler) discardEnvChangeset(w http.ResponseWriter, r *http.Request) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	ctx := r.Context()
	project, env := r.PathValue("project"), r.PathValue("env")
	if _, err := h.requireEnvironment(ctx, project, env); err != nil {
		return err
	}
	if err := st.Changesets().Delete(ctx, project, env); err != nil && !errors.Is(err, driver.ErrNotFound) {
		return apierr.FromDriver(err)
	}
	h.publishChangeset(ctx, emptyChangesetResponse(project, env))
	httpx.NoContent(w)
	return nil
}

func changeDeployPriority(ch spec.StagedChange) int {
	switch ch.Kind {
	case spec.StagedKindEnvironment:
		return 1
	case spec.StagedKindSecret:
		if ch.Operation == spec.StagedChangeDelete {
			return 3
		}
		return 2
	case spec.StagedKindComponent:
		switch ch.Operation {
		case spec.StagedChangeCreate:
			return 4
		case spec.StagedChangeUpdate:
			return 5
		default:
			return 8
		}
	case spec.StagedKindInstance:
		return 6
	case spec.StagedKindInstanceSecret:
		return 7
	default:
		return 9
	}
}

func sortChangesForDeploy(changes []spec.StagedChange) []spec.StagedChange {
	ordered := slices.Clone(changes)
	sort.SliceStable(ordered, func(i, j int) bool {
		pi, pj := changeDeployPriority(ordered[i]), changeDeployPriority(ordered[j])
		if pi != pj {
			return pi < pj
		}
		return ordered[i].Name < ordered[j].Name
	})
	return ordered
}

func toDeployChangeRef(ch spec.StagedChange) DeployChangeRef {
	return DeployChangeRef{
		Kind:      ch.Kind,
		Name:      ch.Name,
		Operation: ch.Operation,
	}
}

func toDeployChangeRefs(changes []spec.StagedChange) []DeployChangeRef {
	out := make([]DeployChangeRef, 0, len(changes))
	for _, ch := range changes {
		out = append(out, toDeployChangeRef(ch))
	}
	return out
}

func collectRemainingStagedSecrets(
	remaining []spec.StagedChange,
	stagedSecrets map[string]string,
) map[string]string {
	if stagedSecrets == nil {
		return nil
	}
	out := make(map[string]string)
	for _, rem := range remaining {
		if isSecretStagedKind(rem.Kind) && rem.Operation != spec.StagedChangeDelete {
			if storageKey, err := stagedSecretStorageKey(rem.Kind, rem.Name); err == nil {
				if ct, ok := stagedSecrets[storageKey]; ok {
					out[storageKey] = ct
				}
			}
		}
	}
	return out
}

func partitionChangesForDeploy(
	all []spec.StagedChange,
	selectors []deployChangeSelector,
) (selected []spec.StagedChange, deferred []spec.StagedChange, err error) {
	if selectors == nil {
		return all, nil, nil
	}
	if len(selectors) == 0 {
		return nil, nil, apierr.BadRequest("at least one change must be selected")
	}

	wanted := make(map[string]bool, len(selectors))
	for _, sel := range selectors {
		kind := strings.TrimSpace(sel.Kind)
		name := strings.TrimSpace(sel.Name)
		if kind == "" || name == "" {
			return nil, nil, apierr.BadRequest("each selected change must specify kind and name")
		}
		wanted[kind+":"+name] = true
	}

	matched := make(map[string]bool, len(wanted))
	for _, ch := range all {
		key := ch.Kind + ":" + ch.Name
		if wanted[key] {
			selected = append(selected, ch)
			matched[key] = true
		} else {
			deferred = append(deferred, ch)
		}
	}

	for key := range wanted {
		if !matched[key] {
			return nil, nil, apierr.BadRequest(fmt.Sprintf("staged change %q not found", key))
		}
	}

	deferredNewComponents := make(map[string]bool)
	for _, ch := range deferred {
		if ch.Kind == spec.StagedKindComponent && ch.Operation == spec.StagedChangeCreate {
			deferredNewComponents[ch.Name] = true
		}
	}
	for _, ch := range selected {
		if ch.Kind == spec.StagedKindInstance && deferredNewComponents[ch.Name] {
			return nil, nil, apierr.BadRequest(
				fmt.Sprintf("instance %q depends on staged component %q", ch.Name, ch.Name),
			)
		}
		if ch.Kind == spec.StagedKindInstanceSecret {
			if comp, _, err := parseInstanceSecretName(ch.Name); err == nil && deferredNewComponents[comp] {
				return nil, nil, apierr.BadRequest(
					fmt.Sprintf("instance secret %q depends on staged component %q", ch.Name, comp),
				)
			}
		}
	}

	return selected, deferred, nil
}

func (h *Handler) deployEnvChangeset(w http.ResponseWriter, r *http.Request) error {
	st, err := h.requireState()
	if err != nil {
		return err
	}
	ctx := r.Context()
	project, env := r.PathValue("project"), r.PathValue("env")
	if _, err := h.requireEnvironment(ctx, project, env); err != nil {
		return err
	}

	var req deployChangesetRequest
	if r.Body != nil {
		raw, readErr := io.ReadAll(io.LimitReader(r.Body, 1<<20))
		if readErr != nil {
			return apierr.BadRequest("failed to read request body")
		}
		if len(bytes.TrimSpace(raw)) > 0 {
			if err := decodeStrictJSON(raw, &req); err != nil {
				return err
			}
		}
	}

	cs, err := st.Changesets().Get(ctx, project, env)
	if err != nil {
		if errors.Is(err, driver.ErrNotFound) {
			httpx.WriteJSON(w, http.StatusOK, DeployChangesetResponse{Applied: 0})
			return nil
		}
		return apierr.FromDriver(err)
	}
	if len(cs.Changes) == 0 {
		httpx.WriteJSON(w, http.StatusOK, DeployChangesetResponse{Applied: 0})
		return nil
	}

	selected, deferred, err := partitionChangesForDeploy(cs.Changes, req.Changes)
	if err != nil {
		return err
	}

	if h.deployGate != nil {
		gateCS := cs
		gateCS.Changes = selected
		if err := h.deployGate.CheckChangesetDeploy(ctx, identity(ctx), gateCS); err != nil {
			return apierr.FromDriver(err)
		}
	}

	var stagedSecrets map[string]string
	needSecrets := false
	for _, ch := range cs.Changes {
		if isSecretStagedKind(ch.Kind) && ch.Operation != spec.StagedChangeDelete {
			needSecrets = true
			break
		}
	}
	if needSecrets {
		stagedSecrets, err = st.Changesets().GetStagedSecrets(ctx, project, env)
		if err != nil {
			return apierr.FromDriver(err)
		}
	}

	ordered := sortChangesForDeploy(selected)
	for _, ch := range ordered {
		if ch.Kind != spec.StagedKindInstance {
			continue
		}
		var req patchInstanceRequest
		err := decodeStrictJSON(ch.Patch, &req)
		if err == nil {
			err = h.require(ctx, req.permissionsFor(project, env, ch.Name)...)
		}
		if err != nil {
			ae := apierr.FromDriver(err)
			ae.Details = DeployChangesetFailure{
				Applied:   toDeployChangeRefs(nil),
				Failed:    toDeployChangeRef(ch),
				Remaining: toDeployChangeRefs(ordered),
			}
			return ae
		}
	}
	id := identity(ctx)
	createdComponents := make(map[string]bool)
	applied := make([]spec.StagedChange, 0, len(ordered))

	for i, ch := range ordered {
		applyErr := h.applyStagedChange(ctx, st, project, env, ch, stagedSecrets, createdComponents, id)
		if applyErr != nil {
			remaining := append(slices.Clone(ordered[i:]), deferred...)
			if len(applied) > 0 {
				if reconcileErr := h.reconcileDeployedChangeset(ctx, st, project, env, cs, applied, stagedSecrets, false); reconcileErr != nil {
					slog.WarnContext(ctx, "failed to persist remaining changeset after partial deploy failure",
						"project", project, "environment", env, "error", reconcileErr)
				}
			}

			ae := apierr.FromDriver(applyErr)
			ae.Details = DeployChangesetFailure{
				Applied:   toDeployChangeRefs(applied),
				Failed:    toDeployChangeRef(ch),
				Remaining: toDeployChangeRefs(remaining),
			}
			return ae
		}
		applied = append(applied, ch)
	}

	if err := h.reconcileDeployedChangeset(ctx, st, project, env, cs, applied, stagedSecrets, len(deferred) == 0); err != nil {
		return apierr.FromDriver(err)
	}
	httpx.WriteJSON(w, http.StatusOK, DeployChangesetResponse{
		Applied:   len(applied),
		Remaining: len(deferred),
	})
	return nil
}

const maxChangesetReconcileAttempts = 3

func hasAppliedSecretData(applied []spec.StagedChange) bool {
	for _, a := range applied {
		if isSecretStagedKind(a.Kind) && a.Operation != spec.StagedChangeDelete {
			return true
		}
	}
	return false
}

func isAppliedChange(
	applied []spec.StagedChange,
	ch spec.StagedChange,
	appliedSecrets map[string]string,
	latestSecrets map[string]string,
) bool {
	idx := findStagedChange(applied, ch.Kind, ch.Name)
	if idx < 0 {
		return false
	}
	a := applied[idx]
	if !a.UpdatedAt.Equal(ch.UpdatedAt) ||
		a.Operation != ch.Operation ||
		a.Actor != ch.Actor ||
		!bytes.Equal(a.Patch, ch.Patch) ||
		a.SecretRef != ch.SecretRef {
		return false
	}
	if isSecretStagedKind(ch.Kind) && ch.Operation != spec.StagedChangeDelete && latestSecrets != nil {
		if key, err := stagedSecretStorageKey(ch.Kind, ch.Name); err == nil && appliedSecrets[key] != latestSecrets[key] {
			return false
		}
	}
	return true
}

func (h *Handler) reconcileDeployedChangeset(
	ctx context.Context,
	st driver.State,
	project, env string,
	snapshot spec.Changeset,
	applied []spec.StagedChange,
	appliedSecrets map[string]string,
	fullDeploy bool,
) error {
	appliedSecret := hasAppliedSecretData(applied)

	for attempt := range maxChangesetReconcileAttempts {
		latest, err := st.Changesets().Get(ctx, project, env)
		if err != nil {
			if errors.Is(err, driver.ErrNotFound) {
				h.publishChangeset(ctx, emptyChangesetResponse(project, env))
				return nil
			}
			return err
		}

		if fullDeploy && snapshot.ResourceVersion != "" && latest.ResourceVersion == snapshot.ResourceVersion {
			if err := st.Changesets().Delete(ctx, project, env); err != nil && !errors.Is(err, driver.ErrNotFound) {
				return err
			}
			h.publishChangeset(ctx, emptyChangesetResponse(project, env))
			return nil
		}

		var latestSecrets map[string]string
		if appliedSecret {
			latestSecrets, err = st.Changesets().GetStagedSecrets(ctx, project, env)
			if err != nil {
				return err
			}
		}

		remaining := make([]spec.StagedChange, 0, len(latest.Changes))
		for _, ch := range latest.Changes {
			if isAppliedChange(applied, ch, appliedSecrets, latestSecrets) {
				continue
			}
			remaining = append(remaining, ch)
		}

		if len(remaining) == 0 {
			if err := st.Changesets().Delete(ctx, project, env); err != nil && !errors.Is(err, driver.ErrNotFound) {
				return err
			}
			h.publishChangeset(ctx, emptyChangesetResponse(project, env))
			return nil
		}

		var secretsToSync map[string]string
		if appliedSecret {
			secretsToSync = collectRemainingStagedSecrets(remaining, latestSecrets)
		}

		latest.Changes = remaining
		latest.UpdatedAt = time.Now().UTC()
		saved, err := st.Changesets().Upsert(ctx, latest, secretsToSync)
		if err != nil {
			if errors.Is(err, driver.ErrConflict) && attempt < maxChangesetReconcileAttempts-1 {
				continue
			}
			return err
		}
		h.publishChangeset(ctx, toChangesetResponse(saved))
		return nil
	}
	return nil
}

func (h *Handler) publishChangeset(ctx context.Context, resp ChangesetResponse) {
	if h.bus == nil {
		return
	}
	payload, err := json.Marshal(resp)
	if err != nil {
		return
	}
	if err := h.bus.Publish(ctx, bus.EnvChangesetSubject(resp.Project, resp.Environment), payload); err != nil && ctx.Err() == nil {
		slog.WarnContext(ctx, "publish changeset event", "project", resp.Project, "environment", resp.Environment, "error", err)
	}
}

func (h *Handler) applyStagedChange(
	ctx context.Context,
	st driver.State,
	project, env string,
	ch spec.StagedChange,
	stagedSecrets map[string]string,
	createdComponents map[string]bool,
	id spec.Identity,
) error {
	switch ch.Kind {
	case spec.StagedKindEnvironment:
		var req patchEnvironmentRequest
		if err := decodeStrictJSON(ch.Patch, &req); err != nil {
			return err
		}
		envObj, err := h.requireEnvironment(ctx, project, env)
		if err != nil {
			return err
		}
		envObj = applyEnvironmentPatch(envObj, req)
		_, err = st.Environments().Update(ctx, envObj)
		return err

	case spec.StagedKindSecret, spec.StagedKindInstanceSecret:
		scope, key, err := stagedSecretScopeAndKey(project, env, ch.Kind, ch.Name)
		if err != nil {
			return err
		}
		if ch.Operation == spec.StagedChangeDelete {
			return st.Secrets().DeleteKeys(ctx, scope, []string{key})
		}
		storageKey, err := stagedSecretStorageKey(ch.Kind, ch.Name)
		if err != nil {
			return err
		}
		ct, ok := stagedSecrets[storageKey]
		if !ok || ct == "" {
			return apierr.BadRequest(fmt.Sprintf("staged secret data for %q is missing", ch.Name))
		}
		if sealedStore, supportsSealing := st.Secrets().(driver.SealedSecretStore); supportsSealing {
			return sealedStore.SetSealedKeys(ctx, scope, map[string]string{key: ct})
		}
		return st.Secrets().SetKeys(ctx, scope, map[string]string{key: ct})

	case spec.StagedKindComponent:
		switch ch.Operation {
		case spec.StagedChangeCreate:
			var req createComponentRequest
			if err := decodeStrictJSON(ch.Patch, &req); err != nil {
				return err
			}
			req.Name = ch.Name
			comp, _, err := h.buildComponentFromCreate(ctx, project, req)
			if err != nil {
				return err
			}
			if _, err := st.Components().Create(ctx, comp); err != nil {
				return err
			}
			createdComponents[ch.Name] = true
			return nil

		case spec.StagedChangeUpdate:
			var req patchComponentRequest
			if err := decodeStrictJSON(ch.Patch, &req); err != nil {
				return err
			}
			comp, err := h.requireComponent(ctx, project, ch.Name)
			if err != nil {
				return err
			}
			comp, err = h.applyComponentPatch(ctx, project, comp, req)
			if err != nil {
				return err
			}
			_, err = st.Components().Update(ctx, comp)
			return err

		case spec.StagedChangeDelete:
			return st.Components().Delete(ctx, project, ch.Name)

		default:
			return apierr.BadRequest(fmt.Sprintf("unsupported component operation %q", ch.Operation))
		}

	case spec.StagedKindInstance:
		var req patchInstanceRequest
		if err := decodeStrictJSON(ch.Patch, &req); err != nil {
			return err
		}
		if err := h.require(ctx, req.permissionsFor(project, env, ch.Name)...); err != nil {
			return err
		}
		var (
			inst spec.Instance
			err  error
		)
		if createdComponents[ch.Name] {
			inst, err = waitForInstance(ctx, st, project, env, ch.Name)
		} else {
			inst, err = st.Instances().Get(ctx, project, env, ch.Name)
		}
		if err != nil {
			return err
		}
		inst, err = h.applyInstancePatch(ctx, project, inst, req, id)
		if err != nil {
			return err
		}
		_, err = st.Instances().Update(ctx, inst)
		return err

	default:
		return apierr.BadRequest(fmt.Sprintf("unsupported staged change kind %q", ch.Kind))
	}
}

func waitForInstance(ctx context.Context, st driver.State, project, env, name string) (spec.Instance, error) {
	inst, err := st.Instances().Get(ctx, project, env, name)
	if err == nil || !errors.Is(err, driver.ErrNotFound) {
		return inst, err
	}

	deadline := time.NewTimer(instanceReadyTimeout)
	defer deadline.Stop()
	ticker := time.NewTicker(instanceReadyInterval)
	defer ticker.Stop()

	lastErr := err
	for {
		select {
		case <-ctx.Done():
			return spec.Instance{}, ctx.Err()
		case <-deadline.C:
			return spec.Instance{}, lastErr
		case <-ticker.C:
			inst, err := st.Instances().Get(ctx, project, env, name)
			if err == nil || !errors.Is(err, driver.ErrNotFound) {
				return inst, err
			}
			lastErr = err
		}
	}
}

func createToPatchComponent(c createComponentRequest) patchComponentRequest {
	p := patchComponentRequest{
		Position:    c.Position,
		Source:      c.Source,
		HealthCheck: c.HealthCheck,
		Replicas:    c.Replicas,
		Resources:   c.Resources,
	}
	if c.DisplayName != "" {
		dn := c.DisplayName
		p.DisplayName = &dn
	}
	if len(bytes.TrimSpace(c.Settings)) > 0 {
		s := cloneRawJSON(c.Settings)
		p.Settings = &s
	}
	if c.Port != 0 {
		port := c.Port
		p.Port = &port
	}
	if c.Env != nil {
		env := slices.Clone(c.Env)
		p.Env = &env
	}
	return p
}

func mergePatchIntoCreateComponent(base createComponentRequest, patch patchComponentRequest) (createComponentRequest, error) {
	if patch.DisplayName != nil {
		base.DisplayName = strings.TrimSpace(*patch.DisplayName)
	}
	if patch.Position != nil {
		pos := *patch.Position
		base.Position = &pos
	}
	if patch.Settings != nil {
		if base.Plugin == "" && base.ComponentType == "" && base.Type == "" {
			return createComponentRequest{}, apierr.BadRequest("settings can only be updated on plugin-backed components")
		}
		mergedSettings, err := schema.DeepMergeObjects(base.Settings, *patch.Settings)
		if err != nil {
			return createComponentRequest{}, apierr.BadRequest("invalid settings: " + err.Error())
		}
		base.Settings = mergedSettings
	}
	if patch.Source != nil {
		src := *patch.Source
		base.Source = &src
	}
	if patch.Port != nil {
		base.Port = *patch.Port
	}
	if patch.ClearHealthCheck {
		base.HealthCheck = nil
	} else if patch.HealthCheck != nil {
		hc := *patch.HealthCheck
		base.HealthCheck = &hc
	}
	if patch.Replicas != nil {
		r := *patch.Replicas
		base.Replicas = &r
	}
	if patch.ClearResources {
		base.Resources = nil
	} else if patch.Resources != nil {
		res := *patch.Resources
		base.Resources = &res
	}
	if patch.Env != nil {
		base.Env = slices.Clone(*patch.Env)
	}
	return base, nil
}

func mergeComponentPatches(base, incoming patchComponentRequest) (patchComponentRequest, error) {
	if incoming.DisplayName != nil {
		dn := strings.TrimSpace(*incoming.DisplayName)
		base.DisplayName = &dn
	}
	if incoming.Position != nil {
		pos := *incoming.Position
		base.Position = &pos
	}
	if incoming.Settings != nil {
		var merged []byte
		var err error
		if base.Settings != nil {
			merged, err = schema.DeepMergeObjects(*base.Settings, *incoming.Settings)
		} else {
			merged, err = schema.NormalizeObject(*incoming.Settings)
		}
		if err != nil {
			return patchComponentRequest{}, apierr.BadRequest("invalid settings: " + err.Error())
		}
		raw := json.RawMessage(merged)
		base.Settings = &raw
	}
	if incoming.Source != nil {
		src := *incoming.Source
		base.Source = &src
	}
	if incoming.Port != nil {
		p := *incoming.Port
		base.Port = &p
	}
	if incoming.ClearHealthCheck {
		base.HealthCheck = nil
		base.ClearHealthCheck = true
	} else if incoming.HealthCheck != nil {
		hc := *incoming.HealthCheck
		base.HealthCheck = &hc
		base.ClearHealthCheck = false
	}
	if incoming.Replicas != nil {
		r := *incoming.Replicas
		base.Replicas = &r
	}
	if incoming.ClearResources {
		base.Resources = nil
		base.ClearResources = true
	} else if incoming.Resources != nil {
		res := *incoming.Resources
		base.Resources = &res
		base.ClearResources = false
	}
	if incoming.Env != nil {
		env := slices.Clone(*incoming.Env)
		base.Env = &env
	}
	return base, nil
}

func mergeInstancePatches(base, incoming patchInstanceRequest) (patchInstanceRequest, error) {
	if incoming.Release != nil {
		rel := *incoming.Release
		base.Release = &rel
	}
	if incoming.Provider != nil {
		p := strings.TrimSpace(*incoming.Provider)
		base.Provider = &p
	}
	if incoming.ClearSettings {
		base.Settings = nil
		base.ClearSettings = true
	} else if incoming.Settings != nil {
		var merged []byte
		var err error
		if base.Settings != nil {
			merged, err = schema.DeepMergeObjects(*base.Settings, *incoming.Settings)
		} else {
			merged, err = schema.NormalizeObject(*incoming.Settings)
		}
		if err != nil {
			return patchInstanceRequest{}, apierr.BadRequest("invalid settings: " + err.Error())
		}
		raw := json.RawMessage(merged)
		base.Settings = &raw
		base.ClearSettings = false
	}
	if incoming.ClearReplicas {
		base.Replicas = nil
		base.ClearReplicas = true
	} else if incoming.Replicas != nil {
		r := *incoming.Replicas
		base.Replicas = &r
		base.ClearReplicas = false
	}
	if incoming.ClearResources {
		base.Resources = nil
		base.ClearResources = true
	} else if incoming.Resources != nil {
		res := *incoming.Resources
		base.Resources = &res
		base.ClearResources = false
	}
	if incoming.Env != nil {
		env := slices.Clone(*incoming.Env)
		base.Env = &env
	}
	if incoming.Domains != nil {
		dom := slices.Clone(*incoming.Domains)
		base.Domains = &dom
	}
	return base, nil
}
