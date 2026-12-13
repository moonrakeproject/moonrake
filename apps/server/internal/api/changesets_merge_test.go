package api

import (
	"encoding/json"
	"testing"
)

func strPtr(s string) *string { return &s }
func int32Ptr(v int32) *int32 { return &v }

func TestMergeInstancePatchesProvider(t *testing.T) {
	tests := []struct {
		name         string
		base         patchInstanceRequest
		incoming     patchInstanceRequest
		wantProvider *string
		wantReplicas *int32
	}{
		{
			name:         "incoming sets provider when base has none",
			base:         patchInstanceRequest{Replicas: int32Ptr(2)},
			incoming:     patchInstanceRequest{Provider: strPtr("aws")},
			wantProvider: strPtr("aws"),
			wantReplicas: int32Ptr(2),
		},
		{
			name:         "incoming updates existing provider",
			base:         patchInstanceRequest{Provider: strPtr("aws"), Replicas: int32Ptr(2)},
			incoming:     patchInstanceRequest{Provider: strPtr("gcp")},
			wantProvider: strPtr("gcp"),
			wantReplicas: int32Ptr(2),
		},
		{
			name:         "incoming nil preserves base provider",
			base:         patchInstanceRequest{Provider: strPtr("aws")},
			incoming:     patchInstanceRequest{Replicas: int32Ptr(4)},
			wantProvider: strPtr("aws"),
			wantReplicas: int32Ptr(4),
		},
		{
			name:         "incoming whitespace is trimmed",
			base:         patchInstanceRequest{Replicas: int32Ptr(1)},
			incoming:     patchInstanceRequest{Provider: strPtr("  aws-rds \t\n ")},
			wantProvider: strPtr("aws-rds"),
			wantReplicas: int32Ptr(1),
		},
		{
			name:         "incoming empty string explicitly sets empty provider",
			base:         patchInstanceRequest{Provider: strPtr("aws")},
			incoming:     patchInstanceRequest{Provider: strPtr("")},
			wantProvider: strPtr(""),
		},
		{
			name:         "incoming whitespace-only string trims to empty provider",
			base:         patchInstanceRequest{Provider: strPtr("aws")},
			incoming:     patchInstanceRequest{Provider: strPtr("   ")},
			wantProvider: strPtr(""),
		},
		{
			name:         "both nil keeps provider nil",
			base:         patchInstanceRequest{Replicas: int32Ptr(1)},
			incoming:     patchInstanceRequest{Replicas: int32Ptr(3)},
			wantProvider: nil,
			wantReplicas: int32Ptr(3),
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got, err := mergeInstancePatches(tc.base, tc.incoming)
			if err != nil {
				t.Fatalf("mergeInstancePatches() unexpected error: %v", err)
			}
			if tc.wantProvider == nil {
				if got.Provider != nil {
					t.Fatalf("Provider = %q, want nil", *got.Provider)
				}
			} else {
				if got.Provider == nil {
					t.Fatalf("Provider = nil, want %q", *tc.wantProvider)
				}
				if *got.Provider != *tc.wantProvider {
					t.Fatalf("Provider = %q, want %q", *got.Provider, *tc.wantProvider)
				}
			}
			if tc.wantReplicas != nil {
				if got.Replicas == nil || *got.Replicas != *tc.wantReplicas {
					t.Fatalf("Replicas = %v, want %d", got.Replicas, *tc.wantReplicas)
				}
			}
		})
	}

	t.Run("does not alias incoming provider pointer", func(t *testing.T) {
		incomingVal := "aws"
		incoming := patchInstanceRequest{Provider: &incomingVal}
		got, err := mergeInstancePatches(patchInstanceRequest{}, incoming)
		if err != nil {
			t.Fatalf("mergeInstancePatches() unexpected error: %v", err)
		}
		incomingVal = "mutated"
		if got.Provider == nil || *got.Provider != "aws" {
			t.Fatalf("Provider = %v, want %q", got.Provider, "aws")
		}
	})

	t.Run("empty provider marshals explicitly so deploy can clear provider", func(t *testing.T) {
		got, err := mergeInstancePatches(
			patchInstanceRequest{Provider: strPtr("aws")},
			patchInstanceRequest{Provider: strPtr("")},
		)
		if err != nil {
			t.Fatalf("mergeInstancePatches() unexpected error: %v", err)
		}
		raw, err := json.Marshal(got)
		if err != nil {
			t.Fatalf("marshal merged patch: %v", err)
		}
		var roundTrip patchInstanceRequest
		if err := json.Unmarshal(raw, &roundTrip); err != nil {
			t.Fatalf("unmarshal merged patch: %v", err)
		}
		if roundTrip.Provider == nil || *roundTrip.Provider != "" {
			t.Fatalf("round-tripped Provider = %v, want non-nil empty string (raw=%s)", roundTrip.Provider, string(raw))
		}
	})
}
