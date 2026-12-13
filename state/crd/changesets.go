package crd

import (
	"context"
	"fmt"
	"maps"
	"time"

	corev1 "k8s.io/api/core/v1"
	k8serrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"sigs.k8s.io/controller-runtime/pkg/client"

	"github.com/moonrakeproject/moonrake/packages/core/driver"
	"github.com/moonrakeproject/moonrake/packages/core/spec"
	v1alpha1 "github.com/moonrakeproject/moonrake/state/crd/api/v1alpha1"
)

const changesetRollbackTimeout = 5 * time.Second

type changesetStore struct {
	store *Store
}

var _ driver.ChangesetStore = (*changesetStore)(nil)

func (c *changesetStore) Get(ctx context.Context, project, env string) (spec.Changeset, error) {
	if project == "" || env == "" {
		return spec.Changeset{}, fmt.Errorf("%w: project and environment are required", driver.ErrInvalid)
	}
	cl, err := c.store.userClient(ctx)
	if err != nil {
		return spec.Changeset{}, err
	}
	var obj v1alpha1.Changeset
	ns := v1alpha1.EnvironmentNamespace(project, env)
	if err := cl.Get(ctx, client.ObjectKey{Namespace: ns, Name: v1alpha1.ChangesetPendingName}, &obj); err != nil {
		return spec.Changeset{}, MapError(err)
	}
	return ChangesetFromCRD(&obj, project, env), nil
}

func (c *changesetStore) Upsert(
	ctx context.Context,
	cs spec.Changeset,
	stagedSecrets map[string]string,
) (spec.Changeset, error) {
	if cs.Project == "" || cs.Environment == "" {
		return spec.Changeset{}, fmt.Errorf("%w: project and environment are required", driver.ErrInvalid)
	}
	cl, err := c.store.userClient(ctx)
	if err != nil {
		return spec.Changeset{}, err
	}

	ns := v1alpha1.EnvironmentNamespace(cs.Project, cs.Environment)
	cs.Name = v1alpha1.ChangesetPendingName
	desired := ChangesetToCRD(cs)
	desired.Name = v1alpha1.ChangesetPendingName
	desired.Namespace = ns

	var obj *v1alpha1.Changeset
	var prevBase *v1alpha1.Changeset
	var created bool
	var existing v1alpha1.Changeset
	err = cl.Get(ctx, client.ObjectKey{Namespace: ns, Name: v1alpha1.ChangesetPendingName}, &existing)
	switch {
	case err == nil:
		if cs.ResourceVersion != "" && existing.ResourceVersion != cs.ResourceVersion {
			return spec.Changeset{}, fmt.Errorf(
				"%w: changeset resourceVersion mismatch (want %s, got %s)",
				driver.ErrConflict, cs.ResourceVersion, existing.ResourceVersion,
			)
		}
		prevBase = existing.DeepCopy()
		existing.Spec.Changes = desired.Spec.Changes
		if existing.Labels == nil {
			existing.Labels = map[string]string{}
		}
		existing.Labels[v1alpha1.LabelProject] = cs.Project
		existing.Labels[v1alpha1.LabelEnvironment] = cs.Environment
		if err := cl.Patch(ctx, &existing, client.MergeFromWithOptions(prevBase, client.MergeFromWithOptimisticLock{})); err != nil {
			return spec.Changeset{}, MapError(err)
		}
		obj = &existing

	case k8serrors.IsNotFound(err):
		if cs.ResourceVersion != "" {
			return spec.Changeset{}, fmt.Errorf(
				"%w: changeset %s/%s no longer exists",
				driver.ErrConflict, ns, v1alpha1.ChangesetPendingName,
			)
		}
		desired.ResourceVersion = ""
		if err := cl.Create(ctx, desired); err != nil {
			return spec.Changeset{}, MapError(err)
		}
		obj = desired
		created = true

	default:
		return spec.Changeset{}, MapError(err)
	}

	if stagedSecrets != nil {
		if err := syncChangesetSealedSecrets(ctx, cl, ns, obj, stagedSecrets); err != nil {
			if rbErr := rollbackChangesetUpsert(ctx, cl, obj, prevBase, created); rbErr != nil {
				return spec.Changeset{}, fmt.Errorf("%w (rollback failed: %v)", err, rbErr)
			}
			return spec.Changeset{}, err
		}
	}

	return ChangesetFromCRD(obj, cs.Project, cs.Environment), nil
}

func rollbackChangesetUpsert(
	ctx context.Context,
	cl client.Client,
	obj *v1alpha1.Changeset,
	prevBase *v1alpha1.Changeset,
	created bool,
) error {
	rollbackCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), changesetRollbackTimeout)
	defer cancel()

	if created {
		var opts []client.DeleteOption
		if obj.UID != "" || obj.ResourceVersion != "" {
			pre := client.Preconditions{}
			if obj.UID != "" {
				uid := obj.UID
				pre.UID = &uid
			}
			if obj.ResourceVersion != "" {
				rv := obj.ResourceVersion
				pre.ResourceVersion = &rv
			}
			opts = append(opts, pre)
		}
		if err := cl.Delete(rollbackCtx, obj, opts...); err != nil && !k8serrors.IsNotFound(err) {
			return err
		}
		return nil
	}

	if prevBase == nil {
		return nil
	}
	rollbackObj := obj.DeepCopy()
	rollbackObj.Spec.Changes = prevBase.Spec.Changes
	rollbackObj.Labels = prevBase.Labels
	return cl.Patch(rollbackCtx, rollbackObj, client.MergeFromWithOptions(obj, client.MergeFromWithOptimisticLock{}))
}

// syncChangesetSealedSecrets stores sealed ciphertexts in a companion ConfigMap
// owned by Changeset/pending so apps/server never touches user v1/Secrets.
func syncChangesetSealedSecrets(
	ctx context.Context,
	cl client.Client,
	ns string,
	owner *v1alpha1.Changeset,
	stagedSecrets map[string]string,
) error {
	if len(stagedSecrets) == 0 {
		cm := &corev1.ConfigMap{
			ObjectMeta: metav1.ObjectMeta{
				Namespace: ns,
				Name:      v1alpha1.ChangesetSealedSecretsConfigMap,
			},
		}
		if err := cl.Delete(ctx, cm); err != nil && !k8serrors.IsNotFound(err) {
			return MapError(err)
		}
		return nil
	}

	data := make(map[string]string, len(stagedSecrets))
	maps.Copy(data, stagedSecrets)

	controller := true
	blockOwnerDeletion := true
	ownerRef := metav1.OwnerReference{
		APIVersion:         v1alpha1.GroupVersion.String(),
		Kind:               "Changeset",
		Name:               owner.Name,
		UID:                owner.UID,
		Controller:         &controller,
		BlockOwnerDeletion: &blockOwnerDeletion,
	}

	var existing corev1.ConfigMap
	key := client.ObjectKey{Namespace: ns, Name: v1alpha1.ChangesetSealedSecretsConfigMap}
	err := cl.Get(ctx, key, &existing)
	switch {
	case err == nil:
		if existing.Labels == nil {
			existing.Labels = map[string]string{}
		}
		existing.Labels[LabelSecretType] = v1alpha1.SecretTypeChangeset
		existing.OwnerReferences = []metav1.OwnerReference{ownerRef}
		existing.Data = data
		if err := cl.Update(ctx, &existing); err != nil {
			return MapError(err)
		}
		return nil

	case k8serrors.IsNotFound(err):
		cm := &corev1.ConfigMap{
			ObjectMeta: metav1.ObjectMeta{
				Name:      v1alpha1.ChangesetSealedSecretsConfigMap,
				Namespace: ns,
				Labels: map[string]string{
					LabelSecretType: v1alpha1.SecretTypeChangeset,
				},
				OwnerReferences: []metav1.OwnerReference{ownerRef},
			},
			Data: data,
		}
		if err := cl.Create(ctx, cm); err != nil {
			return MapError(err)
		}
		return nil

	default:
		return MapError(err)
	}
}

func (c *changesetStore) GetStagedSecrets(ctx context.Context, project, env string) (map[string]string, error) {
	if project == "" || env == "" {
		return nil, fmt.Errorf("%w: project and environment are required", driver.ErrInvalid)
	}
	cl, err := c.store.userClient(ctx)
	if err != nil {
		return nil, err
	}
	var cm corev1.ConfigMap
	ns := v1alpha1.EnvironmentNamespace(project, env)
	if err := cl.Get(ctx, client.ObjectKey{Namespace: ns, Name: v1alpha1.ChangesetSealedSecretsConfigMap}, &cm); err != nil {
		if k8serrors.IsNotFound(err) {
			return map[string]string{}, nil
		}
		return nil, MapError(err)
	}
	out := make(map[string]string, len(cm.Data))
	maps.Copy(out, cm.Data)
	return out, nil
}

func (c *changesetStore) Delete(ctx context.Context, project, env string) error {
	if project == "" || env == "" {
		return fmt.Errorf("%w: project and environment are required", driver.ErrInvalid)
	}
	cl, err := c.store.userClient(ctx)
	if err != nil {
		return err
	}
	ns := v1alpha1.EnvironmentNamespace(project, env)

	// Delete Changeset/pending first so a failure here cannot destroy staged
	// secrets for an active changeset. Best-effort direct cleanup of the
	// companion sealed ConfigMap follows; Kubernetes GC via OwnerReference also
	// guarantees deletion once Changeset/pending is removed.
	obj := &v1alpha1.Changeset{
		ObjectMeta: metav1.ObjectMeta{
			Namespace: ns,
			Name:      v1alpha1.ChangesetPendingName,
		},
	}
	if err := cl.Delete(ctx, obj); err != nil {
		return MapError(err)
	}

	cm := &corev1.ConfigMap{
		ObjectMeta: metav1.ObjectMeta{
			Namespace: ns,
			Name:      v1alpha1.ChangesetSealedSecretsConfigMap,
		},
	}
	if err := cl.Delete(ctx, cm); err != nil && !k8serrors.IsNotFound(err) && !k8serrors.IsForbidden(err) {
		return MapError(err)
	}
	return nil
}

func (c *changesetStore) Watch(ctx context.Context, project, env string) (<-chan driver.WatchEvent[spec.Changeset], error) {
	if project == "" || env == "" {
		return nil, fmt.Errorf("%w: project and environment are required", driver.ErrInvalid)
	}
	cl, err := c.store.userClient(ctx)
	if err != nil {
		return nil, err
	}
	ns := v1alpha1.EnvironmentNamespace(project, env)
	return watchResource(ctx, cl, &v1alpha1.ChangesetList{}, func(obj *v1alpha1.Changeset) spec.Changeset {
		return ChangesetFromCRD(obj, project, env)
	}, client.InNamespace(ns))
}
