package memory

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/moonrakeproject/moonrake/packages/core/bus"
	"github.com/moonrakeproject/moonrake/packages/core/driver"
)

func TestPublishSubscribeAndWildcards(t *testing.T) {
	b := New()
	defer func() { _ = b.Close() }()

	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()

	exactSub, err := b.Subscribe(ctx, bus.EnvChangesetSubject("acme", "prod"))
	if err != nil {
		t.Fatalf("Subscribe exact: %v", err)
	}
	starSub, err := b.Subscribe(ctx, "moonrake.projects.*.environments.prod.changeset")
	if err != nil {
		t.Fatalf("Subscribe *: %v", err)
	}
	gtSub, err := b.Subscribe(ctx, "moonrake.projects.acme.>")
	if err != nil {
		t.Fatalf("Subscribe >: %v", err)
	}
	otherSub, err := b.Subscribe(ctx, bus.EnvChangesetSubject("other", "prod"))
	if err != nil {
		t.Fatalf("Subscribe other: %v", err)
	}

	payload := []byte(`{"changes":[1]}`)
	subj := bus.EnvChangesetSubject("acme", "prod")
	if err := b.Publish(ctx, subj, payload); err != nil {
		t.Fatalf("Publish: %v", err)
	}
	// Mutating original slice after Publish must not affect delivered copies.
	payload[0] = 'X'

	for name, ch := range map[string]<-chan driver.Message{
		"exact": exactSub,
		"star":  starSub,
		"gt":    gtSub,
	} {
		select {
		case msg := <-ch:
			if msg.Subject != subj {
				t.Fatalf("%s subject = %q, want %q", name, msg.Subject, subj)
			}
			if string(msg.Data) != `{"changes":[1]}` {
				t.Fatalf("%s data = %q, want original payload", name, string(msg.Data))
			}
		case <-time.After(time.Second):
			t.Fatalf("timed out waiting for %s subscriber", name)
		}
	}

	select {
	case msg := <-otherSub:
		t.Fatalf("unexpected message on non-matching subscriber: %+v", msg)
	default:
	}
}

func TestContextCancelAndClose(t *testing.T) {
	b := New()

	subCtx, cancel := context.WithCancel(t.Context())
	ch, err := b.Subscribe(subCtx, "moonrake.>")
	if err != nil {
		t.Fatalf("Subscribe: %v", err)
	}
	cancel()

	select {
	case _, ok := <-ch:
		if ok {
			t.Fatalf("expected closed channel after context cancel")
		}
	case <-time.After(time.Second):
		t.Fatalf("timed out waiting for subscription channel to close")
	}

	activeCh, err := b.Subscribe(t.Context(), "moonrake.>")
	if err != nil {
		t.Fatalf("Subscribe active: %v", err)
	}
	if err := b.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	if err := b.Close(); err != nil {
		t.Fatalf("second Close should be idempotent, got %v", err)
	}

	select {
	case _, ok := <-activeCh:
		if ok {
			t.Fatalf("expected closed channel after Bus.Close")
		}
	case <-time.After(time.Second):
		t.Fatalf("timed out waiting for active channel to close")
	}

	if err := b.Publish(t.Context(), "moonrake.a", []byte("x")); !errors.Is(err, driver.ErrBusClosed) {
		t.Fatalf("Publish after Close = %v, want ErrBusClosed", err)
	}
	if _, err := b.Subscribe(t.Context(), "moonrake.a"); !errors.Is(err, driver.ErrBusClosed) {
		t.Fatalf("Subscribe after Close = %v, want ErrBusClosed", err)
	}
}

func TestSlowConsumerDoesNotBlockPublisher(t *testing.T) {
	b := NewWithBuffer(2)
	defer func() { _ = b.Close() }()

	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()

	slow, err := b.Subscribe(ctx, "moonrake.a")
	if err != nil {
		t.Fatalf("Subscribe: %v", err)
	}
	for range 10 {
		if err := b.Publish(ctx, "moonrake.a", []byte("msg")); err != nil {
			t.Fatalf("Publish: %v", err)
		}
	}
	if len(slow) != 2 {
		t.Fatalf("buffered messages = %d, want 2", len(slow))
	}
}

func TestValidationAndConcurrency(t *testing.T) {
	b := New()
	defer func() { _ = b.Close() }()

	if err := b.Publish(t.Context(), "moonrake.*", []byte("bad")); !errors.Is(err, driver.ErrInvalid) {
		t.Fatalf("Publish wildcard = %v, want ErrInvalid", err)
	}
	if _, err := b.Subscribe(t.Context(), "moonrake.>.bad"); !errors.Is(err, driver.ErrInvalid) {
		t.Fatalf("Subscribe invalid > = %v, want ErrInvalid", err)
	}

	var wg sync.WaitGroup
	for range 8 {
		wg.Go(func() {
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			ch, err := b.Subscribe(ctx, "moonrake.>")
			if err != nil {
				return
			}
			_ = b.Publish(t.Context(), "moonrake.test", []byte("ok"))
			select {
			case <-ch:
			case <-time.After(50 * time.Millisecond):
			}
		})
	}
	wg.Wait()
}
