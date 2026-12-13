// Package memory provides a zero-dependency, thread-safe in-memory
// implementation of driver.Bus supporting NATS-style wildcard subscriptions.
package memory

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"sync"

	"github.com/moonrakeproject/moonrake/packages/core/bus"
	"github.com/moonrakeproject/moonrake/packages/core/driver"
)

const defaultSubscriberBuffer = 64

type subscription struct {
	pattern string
	ch      chan driver.Message
	once    sync.Once
}

func (s *subscription) close() {
	s.once.Do(func() {
		close(s.ch)
	})
}

// Bus is an in-process driver.Bus suitable for single-instance deployments and
// tests. Slow subscribers drop excess messages rather than blocking publishers.
type Bus struct {
	mu     sync.RWMutex
	closed bool
	nextID uint64
	subs   map[uint64]*subscription
	bufLen int
}

var _ driver.Bus = (*Bus)(nil)

// New creates an in-memory Bus with default per-subscriber buffering.
func New() *Bus {
	return NewWithBuffer(defaultSubscriberBuffer)
}

// NewWithBuffer creates an in-memory Bus with a custom per-subscriber channel
// capacity (useful in tests).
func NewWithBuffer(bufferSize int) *Bus {
	if bufferSize <= 0 {
		bufferSize = defaultSubscriberBuffer
	}
	return &Bus{
		subs:   make(map[uint64]*subscription),
		bufLen: bufferSize,
	}
}

// Publish fans out data to all active subscribers matching subject.
// Delivery is non-blocking per subscriber so a slow consumer never stalls
// publishers or healthy subscribers.
func (b *Bus) Publish(ctx context.Context, subject string, data []byte) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if !isValidPublishSubject(subject) {
		return fmt.Errorf("%w: invalid publish subject %q", driver.ErrInvalid, subject)
	}

	b.mu.RLock()
	defer b.mu.RUnlock()
	if b.closed {
		return driver.ErrBusClosed
	}

	for _, sub := range b.subs {
		if !bus.MatchSubject(sub.pattern, subject) {
			continue
		}
		msg := driver.Message{
			Subject: subject,
			Data:    slices.Clone(data),
		}
		select {
		case sub.ch <- msg:
		default:
			// Drop when subscriber buffer is full so publishers stay non-blocking.
		}
	}
	return nil
}

// Subscribe registers a subscriber for pattern (exact or NATS `*` / `>`
// wildcard) and returns a channel closed when ctx is canceled or Close is called.
func (b *Bus) Subscribe(ctx context.Context, pattern string) (<-chan driver.Message, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if !isValidPattern(pattern) {
		return nil, fmt.Errorf("%w: invalid subscription pattern %q", driver.ErrInvalid, pattern)
	}

	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		return nil, driver.ErrBusClosed
	}
	b.nextID++
	id := b.nextID
	sub := &subscription{
		pattern: pattern,
		ch:      make(chan driver.Message, b.bufLen),
	}
	b.subs[id] = sub
	b.mu.Unlock()

	go func() {
		<-ctx.Done()
		b.unsubscribe(id, sub)
	}()

	return sub.ch, nil
}

func (b *Bus) unsubscribe(id uint64, sub *subscription) {
	b.mu.Lock()
	if current, ok := b.subs[id]; ok && current == sub {
		delete(b.subs, id)
		sub.close()
	}
	b.mu.Unlock()
}

// Close closes all active subscription channels and rejects subsequent
// Publish/Subscribe calls with driver.ErrBusClosed. Close is idempotent.
func (b *Bus) Close() error {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.closed {
		return nil
	}
	b.closed = true
	for id, sub := range b.subs {
		delete(b.subs, id)
		sub.close()
	}
	return nil
}

func isValidPublishSubject(subject string) bool {
	if subject == "" {
		return false
	}
	for tok := range strings.SplitSeq(subject, ".") {
		if tok == "" || tok == "*" || tok == ">" {
			return false
		}
	}
	return true
}

func isValidPattern(pattern string) bool {
	if pattern == "" {
		return false
	}
	tokens := strings.Split(pattern, ".")
	for i, tok := range tokens {
		if tok == "" {
			return false
		}
		if tok == ">" && i != len(tokens)-1 {
			return false
		}
	}
	return true
}
