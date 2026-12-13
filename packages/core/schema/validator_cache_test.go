package schema

import (
	"fmt"
	"sync"
	"testing"
)

func TestValidatorCacheKeyIncludesSchemaHash(t *testing.T) {
	v := NewValidator()
	const (
		digest        = "sha256:2222222222222222222222222222222222222222222222222222222222222222"
		componentType = "redis"
	)

	schemaA := []byte(`{"type":"object","required":["a"],"additionalProperties":false,"properties":{"a":{"type":"string"}}}`)
	schemaB := []byte(`{"type":"object","required":["b"],"additionalProperties":false,"properties":{"b":{"type":"string"}}}`)

	if err := v.Validate(ValidateArgs{
		Digest:        digest,
		ComponentType: componentType,
		Schema:        schemaA,
		Settings:      map[string]any{"a": "ok"},
	}); err != nil {
		t.Fatalf("validate schemaA: %v", err)
	}

	// Leading/trailing whitespace is trimmed before hashing, so this should hit the same cache entry.
	if err := v.Validate(ValidateArgs{
		Digest:        digest,
		ComponentType: componentType,
		Schema:        []byte("  \n" + string(schemaA) + "\t "),
		Settings:      map[string]any{"a": "ok"},
	}); err != nil {
		t.Fatalf("validate trimmed schemaA: %v", err)
	}
	if got := len(v.cache); got != 1 {
		t.Fatalf("expected 1 cache entry after identical trimmed schema, got %d", got)
	}

	if err := v.Validate(ValidateArgs{
		Digest:        digest,
		ComponentType: componentType,
		Schema:        schemaB,
		Settings:      map[string]any{"b": "ok"},
	}); err != nil {
		t.Fatalf("validate schemaB: %v", err)
	}
	if got := len(v.cache); got != 2 {
		t.Fatalf("expected 2 cache entries for distinct schemas with same digest/componentType, got %d", got)
	}

	// Empty digest must not populate the cache.
	if err := v.Validate(ValidateArgs{
		Digest:        "",
		ComponentType: componentType,
		Schema:        []byte(`{"type":"object"}`),
		Settings:      map[string]any{},
	}); err != nil {
		t.Fatalf("validate uncached schema: %v", err)
	}
	if got := len(v.cache); got != 2 {
		t.Fatalf("expected uncached validation to leave cache size at 2, got %d", got)
	}
}

func TestValidatorCacheSizeBounded(t *testing.T) {
	v := NewValidator()
	const (
		digest        = "sha256:3333333333333333333333333333333333333333333333333333333333333333"
		componentType = "postgres"
	)

	makeSchema := func(i int) []byte {
		return fmt.Appendf(nil, `{"type":"object","required":["f%d"],"additionalProperties":false,"properties":{"f%d":{"type":"integer"}}}`, i, i)
	}

	for i := range maxValidatorCacheEntries {
		err := v.Validate(ValidateArgs{
			Digest:        digest,
			ComponentType: componentType,
			Schema:        makeSchema(i),
			Settings:      map[string]any{fmt.Sprintf("f%d", i): i},
		})
		if err != nil {
			t.Fatalf("validate schema %d: %v", i, err)
		}
	}
	if got := len(v.cache); got != maxValidatorCacheEntries {
		t.Fatalf("expected cache size %d, got %d", maxValidatorCacheEntries, got)
	}

	// Adding one more distinct schema must clear the cache before inserting, keeping size bounded.
	extraIdx := maxValidatorCacheEntries
	if err := v.Validate(ValidateArgs{
		Digest:        digest,
		ComponentType: componentType,
		Schema:        makeSchema(extraIdx),
		Settings:      map[string]any{fmt.Sprintf("f%d", extraIdx): extraIdx},
	}); err != nil {
		t.Fatalf("validate overflow schema: %v", err)
	}
	if got := len(v.cache); got != 1 {
		t.Fatalf("expected cache size 1 after cap reset, got %d", got)
	}

	// Continue inserting well beyond 2x cap and verify the bound holds at every step.
	for i := extraIdx + 1; i < maxValidatorCacheEntries*2+25; i++ {
		if err := v.Validate(ValidateArgs{
			Digest:        digest,
			ComponentType: componentType,
			Schema:        makeSchema(i),
			Settings:      map[string]any{fmt.Sprintf("f%d", i): i},
		}); err != nil {
			t.Fatalf("validate schema %d: %v", i, err)
		}
		if got := len(v.cache); got > maxValidatorCacheEntries {
			t.Fatalf("cache size %d exceeded maxValidatorCacheEntries (%d) at i=%d", got, maxValidatorCacheEntries, i)
		}
	}

	// Previously evicted schema still recompiles and validates accurately.
	if err := v.Validate(ValidateArgs{
		Digest:        digest,
		ComponentType: componentType,
		Schema:        makeSchema(0),
		Settings:      map[string]any{"f0": 42},
	}); err != nil {
		t.Fatalf("re-validating evicted schema 0 failed: %v", err)
	}
	if err := v.Validate(ValidateArgs{
		Digest:        digest,
		ComponentType: componentType,
		Schema:        makeSchema(0),
		Settings:      map[string]any{"f1": 42},
	}); err == nil {
		t.Fatal("expected evicted schema 0 to reject invalid settings after recompilation")
	}
}

func TestValidatorZeroValueAndConcurrentCacheBound(t *testing.T) {
	var v Validator
	const (
		digest        = "sha256:4444444444444444444444444444444444444444444444444444444444444444"
		componentType = "service"
	)

	const workers = 8
	const perWorker = 100
	var wg sync.WaitGroup
	errCh := make(chan error, workers*perWorker)

	for w := range workers {
		wg.Add(1)
		go func(worker int) {
			defer wg.Done()
			for j := range perWorker {
				idx := worker*perWorker + j
				field := fmt.Sprintf("k%d", idx)
				raw := fmt.Appendf(nil, `{"type":"object","required":[%q],"additionalProperties":false,"properties":{%q:{"type":"integer"}}}`, field, field)
				if err := v.Validate(ValidateArgs{
					Digest:        digest,
					ComponentType: componentType,
					Schema:        raw,
					Settings:      map[string]any{field: idx},
				}); err != nil {
					errCh <- err
				}
			}
		}(w)
	}
	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Fatalf("concurrent validate failed: %v", err)
	}

	v.mu.RLock()
	size := len(v.cache)
	v.mu.RUnlock()
	if size == 0 || size > maxValidatorCacheEntries {
		t.Fatalf("expected cache size in (0, %d], got %d", maxValidatorCacheEntries, size)
	}
}
