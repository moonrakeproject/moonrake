package driver

import (
	"errors"
	"testing"
)

func TestSecretScopeValidationAndHelpers(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name      string
		scope     SecretScope
		wantErr   bool
		wantPath  string
		wantAAD   string
		wantLevel ScopeLevel
	}{
		{
			name:      "project scope",
			scope:     ProjectSecretScope("billing"),
			wantPath:  "projects/billing",
			wantAAD:   "v1/default/project/billing/STRIPE_KEY",
			wantLevel: ScopeProject,
		},
		{
			name:      "environment scope",
			scope:     EnvSecretScope("billing", "prod"),
			wantPath:  "projects/billing/environments/prod",
			wantAAD:   "v1/default/env/billing/prod/STRIPE_KEY",
			wantLevel: ScopeEnvironment,
		},
		{
			name:      "instance scope",
			scope:     InstanceSecretScope("billing", "prod", "api"),
			wantPath:  "projects/billing/environments/prod/instances/api",
			wantAAD:   "v1/default/instance/billing/prod/api/STRIPE_KEY",
			wantLevel: ScopeEnvironment,
		},
		{
			name:      "store scope",
			scope:     StoreSecretScope("payments-shared"),
			wantPath:  "stores/payments-shared",
			wantAAD:   "v1/store/payments-shared/STRIPE_KEY",
			wantLevel: ScopeCluster,
		},
		{
			name:    "reject slash traversal",
			scope:   ProjectSecretScope("../other"),
			wantErr: true,
		},
		{
			name:    "reject colon injection",
			scope:   EnvSecretScope("billing", "prod:evil"),
			wantErr: true,
		},
		{
			name:    "reject unexpected instance on env scope",
			scope:   SecretScope{Level: ScopeEnvironment, Project: "a", Environment: "b", Instance: "c"},
			wantErr: true,
		},
		{
			name:    "reject missing store name",
			scope:   StoreSecretScope(""),
			wantErr: true,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			err := tc.scope.Validate()
			if tc.wantErr {
				if !errors.Is(err, ErrInvalid) {
					t.Fatalf("Validate() = %v, want ErrInvalid", err)
				}
				return
			}
			if err != nil {
				t.Fatalf("Validate() unexpected error: %v", err)
			}
			if got := tc.scope.Path(); got != tc.wantPath {
				t.Errorf("Path() = %q, want %q", got, tc.wantPath)
			}
			if got := tc.scope.AAD("STRIPE_KEY"); got != tc.wantAAD {
				t.Errorf("AAD() = %q, want %q", got, tc.wantAAD)
			}
			if got := tc.scope.AuthScope().Level; got != tc.wantLevel {
				t.Errorf("AuthScope().Level = %q, want %q", got, tc.wantLevel)
			}
		})
	}
}
