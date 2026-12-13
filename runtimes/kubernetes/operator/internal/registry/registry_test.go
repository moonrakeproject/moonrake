package registry

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func newHangingRegistry(t *testing.T) string {
	t.Helper()
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		select {
		case <-r.Context().Done():
		case <-release:
		}
	}))
	t.Cleanup(func() {
		close(release)
		srv.Close()
	})
	return strings.TrimPrefix(srv.URL, "http://")
}

func TestResolverDigestTimeout(t *testing.T) {
	t.Parallel()

	host := newHangingRegistry(t)
	r := Resolver{
		Insecure: true,
		Timeout:  50 * time.Millisecond,
	}

	start := time.Now()
	_, err := r.Digest(context.Background(), host+"/acme/app", "1.0", nil)
	elapsed := time.Since(start)

	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("Digest() error = %v, want context.DeadlineExceeded", err)
	}
	if elapsed > 5*time.Second {
		t.Fatalf("Digest() took %v, expected prompt timeout near %v", elapsed, r.Timeout)
	}
}

func TestResolverDigestRespectsShorterCallerDeadline(t *testing.T) {
	t.Parallel()

	host := newHangingRegistry(t)
	r := Resolver{
		Insecure: true,
		Timeout:  30 * time.Second,
	}

	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()

	start := time.Now()
	_, err := r.Digest(ctx, host+"/acme/app", "1.0", nil)
	elapsed := time.Since(start)

	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("Digest() error = %v, want context.DeadlineExceeded", err)
	}
	if elapsed > 5*time.Second {
		t.Fatalf("Digest() took %v, expected prompt timeout respecting caller deadline", elapsed)
	}
}
