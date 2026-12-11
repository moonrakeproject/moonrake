package pluginrpc

import (
	"sync"
	"time"
)

const (
	// DefaultFailureThreshold is the number of consecutive transport or 5xx
	// failures before a plugin's circuit breaker opens.
	DefaultFailureThreshold = 3
	// DefaultCooldown is how long an open circuit breaker fast-fails requests
	// before permitting a half-open probe.
	DefaultCooldown = 15 * time.Second
)

// BreakerState represents the state of a plugin's circuit breaker.
type BreakerState string

const (
	StateClosed   BreakerState = "closed"
	StateOpen     BreakerState = "open"
	StateHalfOpen BreakerState = "half-open"
)

type pluginBreaker struct {
	state         BreakerState
	failures      int
	openedAt      time.Time
	probeInFlight bool
}

// CircuitBreaker tracks consecutive transport and 5xx failures independently
// per plugin name so an unhealthy plugin fast-fails without blocking others.
type CircuitBreaker struct {
	mu        sync.Mutex
	threshold int
	cooldown  time.Duration
	now       func() time.Time
	plugins   map[string]*pluginBreaker
}

// NewCircuitBreaker constructs a per-plugin CircuitBreaker. Zero or negative
// threshold/cooldown values fall back to DefaultFailureThreshold and
// DefaultCooldown.
func NewCircuitBreaker(threshold int, cooldown time.Duration, now func() time.Time) *CircuitBreaker {
	if threshold <= 0 {
		threshold = DefaultFailureThreshold
	}
	if cooldown <= 0 {
		cooldown = DefaultCooldown
	}
	if now == nil {
		now = time.Now
	}
	return &CircuitBreaker{
		threshold: threshold,
		cooldown:  cooldown,
		now:       now,
		plugins:   make(map[string]*pluginBreaker),
	}
}

func (b *CircuitBreaker) entry(plugin string) *pluginBreaker {
	pb, ok := b.plugins[plugin]
	if !ok {
		pb = &pluginBreaker{state: StateClosed}
		b.plugins[plugin] = pb
	}
	return pb
}

// Allow reports whether a request for plugin may proceed. When the breaker is
// open and the cooldown has elapsed, exactly one request is admitted as a
// half-open probe until RecordSuccess, RecordFailure, or ReleaseProbe is
// called.
func (b *CircuitBreaker) Allow(plugin string) bool {
	b.mu.Lock()
	defer b.mu.Unlock()

	pb := b.entry(plugin)
	switch pb.state {
	case StateClosed:
		return true
	case StateOpen:
		if b.now().Sub(pb.openedAt) >= b.cooldown {
			pb.state = StateHalfOpen
			pb.probeInFlight = true
			return true
		}
		return false
	case StateHalfOpen:
		if pb.probeInFlight {
			return false
		}
		pb.probeInFlight = true
		return true
	default:
		return true
	}
}

// RecordSuccess resets plugin's breaker to closed with zero consecutive failures.
func (b *CircuitBreaker) RecordSuccess(plugin string) {
	b.mu.Lock()
	defer b.mu.Unlock()

	pb := b.entry(plugin)
	pb.state = StateClosed
	pb.failures = 0
	pb.openedAt = time.Time{}
	pb.probeInFlight = false
}

// RecordFailure increments consecutive failures for plugin, opening the breaker
// when the threshold is reached (or immediately re-opening on a failed
// half-open probe).
func (b *CircuitBreaker) RecordFailure(plugin string) {
	b.mu.Lock()
	defer b.mu.Unlock()

	pb := b.entry(plugin)
	if pb.state == StateHalfOpen {
		pb.state = StateOpen
		pb.openedAt = b.now()
		pb.probeInFlight = false
		return
	}
	pb.failures++
	if pb.failures >= b.threshold {
		pb.state = StateOpen
		pb.openedAt = b.now()
		pb.probeInFlight = false
	}
}

// ReleaseProbe clears an in-flight half-open probe when a request was canceled
// by the caller before reaching a success or failure verdict.
func (b *CircuitBreaker) ReleaseProbe(plugin string) {
	b.mu.Lock()
	defer b.mu.Unlock()

	pb, ok := b.plugins[plugin]
	if !ok {
		return
	}
	if pb.state == StateHalfOpen {
		pb.probeInFlight = false
	}
}

// State returns the current breaker state for plugin.
func (b *CircuitBreaker) State(plugin string) BreakerState {
	b.mu.Lock()
	defer b.mu.Unlock()

	pb, ok := b.plugins[plugin]
	if !ok {
		return StateClosed
	}
	if pb.state == StateOpen && b.now().Sub(pb.openedAt) >= b.cooldown {
		return StateHalfOpen
	}
	return pb.state
}
