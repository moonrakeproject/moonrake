package k8sbackend

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"

	"github.com/moonrakeproject/moonrake/packages/core/oci"
	v1alpha1 "github.com/moonrakeproject/moonrake/state/crd/api/v1alpha1"
)

func TestValidateOutputSecretName(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name    string
		secName string
		wantErr string
	}{
		{name: "allows exact instance name", secName: "pg"},
		{name: "allows instance prefixed name", secName: "pg-app"},
		{name: "rejects environment variables secret", secName: v1alpha1.EnvironmentVariablesSecret, wantErr: "reserved secret"},
		{name: "rejects changeset secrets secret", secName: v1alpha1.ChangesetSecretsName, wantErr: "reserved secret"},
		{name: "rejects project vault secrets secret", secName: v1alpha1.ProjectSecretsSecret, wantErr: "reserved secret"},
		{name: "rejects environment vault secrets secret", secName: v1alpha1.EnvironmentSecretsSecret, wantErr: "reserved secret"},
		{name: "rejects instance vault secrets secret", secName: v1alpha1.InstanceSecretsSecret("pg"), wantErr: "reserved secret"},
		{name: "rejects shared store vault secrets secret", secName: v1alpha1.StoreSecretsSecret("shared"), wantErr: "reserved secret"},
		{name: "rejects own outputs secret", secName: "pg-outputs", wantErr: "reserved secret"},
		{name: "rejects sibling outputs secret", secName: "other-outputs", wantErr: "reserved secret"},
		{name: "rejects own secrets secret", secName: "pg-secrets", wantErr: "reserved secret"},
		{name: "rejects sibling secrets secret", secName: "other-secrets", wantErr: "reserved secret"},
		{name: "rejects own files secret", secName: "pg-files", wantErr: "reserved secret"},
		{name: "rejects sibling files secret", secName: "other-files", wantErr: "reserved secret"},
		{name: "rejects own pull secret", secName: "pg-pull", wantErr: "reserved secret"},
		{name: "rejects sibling pull secret", secName: "other-pull", wantErr: "reserved secret"},
		{name: "rejects unprefixed sibling secret", secName: "other-app", wantErr: "must be prefixed"},
		{name: "rejects prefix without dash boundary", secName: "pg2-app", wantErr: "must be prefixed"},
		{name: "rejects empty secret name", secName: "", wantErr: "must be prefixed"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := validateOutputSecretName("pg", tc.secName)
			if tc.wantErr == "" && err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if tc.wantErr != "" {
				if err == nil || !strings.Contains(err.Error(), tc.wantErr) {
					t.Fatalf("got err=%v, want substring %q", err, tc.wantErr)
				}
			}
		})
	}
}

func TestExtractBackendOutputsBounds(t *testing.T) {
	t.Parallel()

	scheme := testScheme(t)
	mapper := meta.NewDefaultRESTMapper([]schema.GroupVersion{
		{Group: "", Version: "v1"},
		{Group: "rbac.authorization.k8s.io", Version: "v1"},
		{Group: "example.io", Version: "v1"},
	})
	mapper.Add(schema.GroupVersionKind{Group: "", Version: "v1", Kind: "ConfigMap"}, meta.RESTScopeNamespace)
	mapper.Add(schema.GroupVersionKind{Group: "", Version: "v1", Kind: "Secret"}, meta.RESTScopeNamespace)
	mapper.Add(schema.GroupVersionKind{Group: "", Version: "v1", Kind: "Namespace"}, meta.RESTScopeRoot)
	mapper.Add(schema.GroupVersionKind{Group: "", Version: "v1", Kind: "ServiceAccount"}, meta.RESTScopeNamespace)
	mapper.Add(schema.GroupVersionKind{Group: "rbac.authorization.k8s.io", Version: "v1", Kind: "Role"}, meta.RESTScopeNamespace)
	mapper.Add(schema.GroupVersionKind{Group: "example.io", Version: "v1", Kind: "ClusterWidget"}, meta.RESTScopeRoot)

	inst := &v1alpha1.Instance{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "pg",
			Namespace: "demo-prod",
			UID:       types.UID("inst-uid-bounds"),
		},
		Spec: v1alpha1.InstanceSpec{Component: "pg"},
	}

	objects := []client.Object{
		inst,
		&corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{Name: v1alpha1.EnvironmentVariablesSecret, Namespace: "demo-prod"},
			Data:       map[string][]byte{"API_KEY": []byte("env-secret")},
		},
		&corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{Name: v1alpha1.EnvironmentSecretsSecret, Namespace: "demo-prod"},
			Data:       map[string][]byte{"API_KEY": []byte("vault-env-secret")},
		},
		&corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{
				Name:      "pg-vault-labeled",
				Namespace: "demo-prod",
				Labels:    map[string]string{v1alpha1.LabelSecretScope: "instance"},
			},
			Data: map[string][]byte{"SECRET": []byte("vault-labeled")},
		},
		&corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{Name: "pg-app", Namespace: "demo-prod"},
			Data:       map[string][]byte{"password": []byte("unlabeled-secret")},
		},
		&corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{
				Name:      "pg-owned",
				Namespace: "demo-prod",
				Labels:    map[string]string{v1alpha1.LabelInstance: "pg"},
			},
			Data: map[string][]byte{"token": []byte("owned-secret")},
		},
		&corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{
				Name:      "pg-ha-app",
				Namespace: "demo-prod",
				Labels:    map[string]string{v1alpha1.LabelInstance: "pg-ha"},
			},
			Data: map[string][]byte{"password": []byte("sibling-secret")},
		},
		&corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{Name: "pg-outputs", Namespace: "demo-prod"},
			Data:       map[string][]byte{"SECRET": []byte("outputs-secret")},
		},
		&corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{Name: "pg-secrets", Namespace: "demo-prod"},
			Data:       map[string][]byte{"SECRET": []byte("generated-secret")},
		},
		&corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{Name: "pg-files", Namespace: "demo-prod"},
			Data:       map[string][]byte{"SECRET": []byte("files-secret")},
		},
		&corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{Name: "pg-pull", Namespace: "demo-prod"},
			Data:       map[string][]byte{".dockerconfigjson": []byte("{}")},
		},
		&corev1.Secret{
			ObjectMeta: metav1.ObjectMeta{Name: "other-app", Namespace: "demo-prod"},
			Data:       map[string][]byte{"password": []byte("other-secret")},
		},
		&corev1.ConfigMap{
			ObjectMeta: metav1.ObjectMeta{
				Name:      "pg-cfg",
				Namespace: "demo-prod",
				Labels:    map[string]string{v1alpha1.LabelInstance: "pg"},
			},
			Data: map[string]string{"host": "pg-rw.demo-prod.svc"},
		},
		&corev1.ConfigMap{
			ObjectMeta: metav1.ObjectMeta{
				Name:      "pg-sealed-secrets",
				Namespace: "demo-prod",
				Labels:    map[string]string{v1alpha1.LabelSecretBucket: "true"},
			},
			Data: map[string]string{"KEY": "v1:ciphertext"},
		},
		&corev1.ConfigMap{
			ObjectMeta: metav1.ObjectMeta{Name: "pg", Namespace: "demo-prod"},
			Data:       map[string]string{"host": "pg.demo-prod.svc"},
		},
		&corev1.ConfigMap{
			ObjectMeta: metav1.ObjectMeta{
				Name:      "pg-ha-cfg",
				Namespace: "demo-prod",
				Labels:    map[string]string{v1alpha1.LabelInstance: "pg-ha"},
			},
			Data: map[string]string{"host": "pg-ha.demo-prod.svc"},
		},
		&corev1.ConfigMap{
			ObjectMeta: metav1.ObjectMeta{Name: "other-cfg", Namespace: "demo-prod"},
			Data:       map[string]string{"host": "other.demo-prod.svc"},
		},
	}

	c := fake.NewClientBuilder().WithScheme(scheme).WithObjects(objects...).Build()
	args := ReconcileArgs{
		Client:     c,
		APIReader:  c,
		Scheme:     scheme,
		RESTMapper: mapper,
		Instance:   inst,
	}
	data := map[string]any{"instance": "pg"}

	cases := []struct {
		name          string
		output        oci.OutputManifest
		wantVal       string
		wantSensitive bool
		wantErr       string
	}{
		{
			name: "fromSecret taints value even when output Sensitive is false",
			output: oci.OutputManifest{
				Name:      "PASSWORD",
				Sensitive: false,
				Backends: map[string]json.RawMessage{
					RuntimeName: json.RawMessage(`{"fromSecret":{"name":"{{ .instance }}-app","key":"password"}}`),
				},
			},
			wantVal:       "unlabeled-secret",
			wantSensitive: true,
		},
		{
			name: "fromSecret allows secret labeled for same instance",
			output: oci.OutputManifest{
				Name:      "TOKEN",
				Sensitive: false,
				Backends: map[string]json.RawMessage{
					RuntimeName: json.RawMessage(`{"fromSecret":{"name":"{{ .instance }}-owned","key":"token"}}`),
				},
			},
			wantVal:       "owned-secret",
			wantSensitive: true,
		},
		{
			name: "fromSecret rejects moonrake-environment-variables",
			output: oci.OutputManifest{
				Name: "LEAK",
				Backends: map[string]json.RawMessage{
					RuntimeName: json.RawMessage(`{"fromSecret":{"name":"moonrake-environment-variables","key":"API_KEY"}}`),
				},
			},
			wantErr: "cannot read reserved secret",
		},
		{
			name: "fromSecret rejects moonrake-environment-secrets vault secret",
			output: oci.OutputManifest{
				Name: "LEAK",
				Backends: map[string]json.RawMessage{
					RuntimeName: json.RawMessage(`{"fromSecret":{"name":"moonrake-environment-secrets","key":"API_KEY"}}`),
				},
			},
			wantErr: "cannot read reserved secret",
		},
		{
			name: "fromSecret rejects vault-labeled secret even with instance prefix",
			output: oci.OutputManifest{
				Name: "LEAK",
				Backends: map[string]json.RawMessage{
					RuntimeName: json.RawMessage(`{"fromSecret":{"name":"{{ .instance }}-vault-labeled","key":"SECRET"}}`),
				},
			},
			wantErr: "cannot read moonrake vault secret",
		},
		{
			name: "fromSecret rejects -outputs secret",
			output: oci.OutputManifest{
				Name: "LEAK",
				Backends: map[string]json.RawMessage{
					RuntimeName: json.RawMessage(`{"fromSecret":{"name":"{{ .instance }}-outputs","key":"SECRET"}}`),
				},
			},
			wantErr: "cannot read reserved secret",
		},
		{
			name: "fromSecret rejects -secrets secret",
			output: oci.OutputManifest{
				Name: "LEAK",
				Backends: map[string]json.RawMessage{
					RuntimeName: json.RawMessage(`{"fromSecret":{"name":"{{ .instance }}-secrets","key":"SECRET"}}`),
				},
			},
			wantErr: "cannot read reserved secret",
		},
		{
			name: "fromSecret rejects -files secret",
			output: oci.OutputManifest{
				Name: "LEAK",
				Backends: map[string]json.RawMessage{
					RuntimeName: json.RawMessage(`{"fromSecret":{"name":"{{ .instance }}-files","key":"SECRET"}}`),
				},
			},
			wantErr: "cannot read reserved secret",
		},
		{
			name: "fromSecret rejects -pull secret",
			output: oci.OutputManifest{
				Name: "LEAK",
				Backends: map[string]json.RawMessage{
					RuntimeName: json.RawMessage(`{"fromSecret":{"name":"{{ .instance }}-pull","key":".dockerconfigjson"}}`),
				},
			},
			wantErr: "cannot read reserved secret",
		},
		{
			name: "fromSecret rejects unprefixed sibling secret",
			output: oci.OutputManifest{
				Name: "LEAK",
				Backends: map[string]json.RawMessage{
					RuntimeName: json.RawMessage(`{"fromSecret":{"name":"other-app","key":"password"}}`),
				},
			},
			wantErr: "must be prefixed",
		},
		{
			name: "fromSecret rejects prefixed secret labeled for another instance",
			output: oci.OutputManifest{
				Name: "LEAK",
				Backends: map[string]json.RawMessage{
					RuntimeName: json.RawMessage(`{"fromSecret":{"name":"pg-ha-app","key":"password"}}`),
				},
			},
			wantErr: `belonging to instance "pg-ha"`,
		},
		{
			name: "fromObject allows owned prefixed ConfigMap",
			output: oci.OutputManifest{
				Name: "HOST",
				Backends: map[string]json.RawMessage{
					RuntimeName: json.RawMessage(`{"fromObject":{"apiVersion":"v1","kind":"ConfigMap","name":"{{ .instance }}-cfg","jsonPath":"{.data.host}"}}`),
				},
			},
			wantVal:       "pg-rw.demo-prod.svc",
			wantSensitive: false,
		},
		{
			name: "fromObject allows exact instance ConfigMap and preserves Sensitive flag",
			output: oci.OutputManifest{
				Name:      "HOST",
				Sensitive: true,
				Backends: map[string]json.RawMessage{
					RuntimeName: json.RawMessage(`{"fromObject":{"apiVersion":"v1","kind":"ConfigMap","name":"{{ .instance }}","jsonPath":"{.data.host}"}}`),
				},
			},
			wantVal:       "pg.demo-prod.svc",
			wantSensitive: true,
		},
		{
			name: "fromObject rejects sealed secret ConfigMap bucket",
			output: oci.OutputManifest{
				Name: "LEAK",
				Backends: map[string]json.RawMessage{
					RuntimeName: json.RawMessage(`{"fromObject":{"apiVersion":"v1","kind":"ConfigMap","name":"{{ .instance }}-sealed-secrets","jsonPath":"{.data.KEY}"}}`),
				},
			},
			wantErr: "cannot read moonrake sealed secret",
		},
		{
			name: "fromObject rejects v1/Secret even with instance prefix",
			output: oci.OutputManifest{
				Name: "LEAK",
				Backends: map[string]json.RawMessage{
					RuntimeName: json.RawMessage(`{"fromObject":{"apiVersion":"v1","kind":"Secret","name":"{{ .instance }}-app","jsonPath":"{.data.password}"}}`),
				},
			},
			wantErr: "cannot read forbidden resource v1/Secret via fromObject",
		},
		{
			name: "fromObject rejects whitespace-padded v1/Secret",
			output: oci.OutputManifest{
				Name: "LEAK",
				Backends: map[string]json.RawMessage{
					RuntimeName: json.RawMessage(`{"fromObject":{"apiVersion":" v1 ","kind":" Secret ","name":"{{ .instance }}-app","jsonPath":"{.data.password}"}}`),
				},
			},
			wantErr: "cannot read forbidden resource v1/Secret via fromObject",
		},
		{
			name: "fromObject rejects Secret moonrake-environment-variables",
			output: oci.OutputManifest{
				Name: "LEAK",
				Backends: map[string]json.RawMessage{
					RuntimeName: json.RawMessage(`{"fromObject":{"apiVersion":"v1","kind":"Secret","name":"moonrake-environment-variables","jsonPath":"{.data.API_KEY}"}}`),
				},
			},
			wantErr: `must belong to instance "pg"`,
		},
		{
			name: "fromObject rejects hard-denied RBAC Role",
			output: oci.OutputManifest{
				Name: "LEAK",
				Backends: map[string]json.RawMessage{
					RuntimeName: json.RawMessage(`{"fromObject":{"apiVersion":"rbac.authorization.k8s.io/v1","kind":"Role","name":"{{ .instance }}-role","jsonPath":"{.metadata.name}"}}`),
				},
			},
			wantErr: "cannot read forbidden resource rbac.authorization.k8s.io/v1/Role via fromObject",
		},
		{
			name: "fromObject rejects hard-denied ServiceAccount",
			output: oci.OutputManifest{
				Name: "LEAK",
				Backends: map[string]json.RawMessage{
					RuntimeName: json.RawMessage(`{"fromObject":{"apiVersion":"v1","kind":"ServiceAccount","name":"{{ .instance }}-sa","jsonPath":"{.metadata.name}"}}`),
				},
			},
			wantErr: "cannot read forbidden resource v1/ServiceAccount via fromObject",
		},
		{
			name: "fromObject rejects cluster-scoped resource via RESTMapper",
			output: oci.OutputManifest{
				Name: "LEAK",
				Backends: map[string]json.RawMessage{
					RuntimeName: json.RawMessage(`{"fromObject":{"apiVersion":"example.io/v1","kind":"ClusterWidget","name":"{{ .instance }}-widget","jsonPath":"{.metadata.name}"}}`),
				},
			},
			wantErr: "cannot read cluster-scoped resource",
		},
		{
			name: "fromObject rejects unresolvable GVK via RESTMapper",
			output: oci.OutputManifest{
				Name: "LEAK",
				Backends: map[string]json.RawMessage{
					RuntimeName: json.RawMessage(`{"fromObject":{"apiVersion":"unknown.io/v1","kind":"Mystery","name":"{{ .instance }}-m","jsonPath":"{.metadata.name}"}}`),
				},
			},
			wantErr: "resolve",
		},
		{
			name: "fromObject rejects object outside instance prefix",
			output: oci.OutputManifest{
				Name: "LEAK",
				Backends: map[string]json.RawMessage{
					RuntimeName: json.RawMessage(`{"fromObject":{"apiVersion":"v1","kind":"ConfigMap","name":"other-cfg","jsonPath":"{.data.host}"}}`),
				},
			},
			wantErr: `must belong to instance "pg"`,
		},
		{
			name: "fromObject rejects prefixed object labeled for another instance",
			output: oci.OutputManifest{
				Name: "LEAK",
				Backends: map[string]json.RawMessage{
					RuntimeName: json.RawMessage(`{"fromObject":{"apiVersion":"v1","kind":"ConfigMap","name":"pg-ha-cfg","jsonPath":"{.data.host}"}}`),
				},
			},
			wantErr: `belonging to instance "pg-ha"`,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			extracted, sensitive, pending, err := extractBackendOutputs(
				context.Background(),
				args,
				[]oci.OutputManifest{tc.output},
				data,
			)
			if tc.wantErr != "" {
				if err == nil || !strings.Contains(err.Error(), tc.wantErr) {
					t.Fatalf("got err=%v, want substring %q", err, tc.wantErr)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if pending != "" {
				t.Fatalf("unexpected pending message: %q", pending)
			}
			if got := extracted[tc.output.Name]; got != tc.wantVal {
				t.Errorf("extracted[%q] = %q, want %q", tc.output.Name, got, tc.wantVal)
			}
			if got := sensitive[tc.output.Name]; got != tc.wantSensitive {
				t.Errorf("sensitive[%q] = %v, want %v", tc.output.Name, got, tc.wantSensitive)
			}
		})
	}
}
