package driver

import (
	"context"
	"errors"
)

// ErrBusClosed is returned when publishing or subscribing on a closed Bus.
var ErrBusClosed = errors.New("bus closed")

// Message is a single payload delivered over a Bus subject.
type Message struct {
	Subject string
	Data    []byte
}

// Bus is the pluggable pub/sub routing contract for live platform messages and
// events. Implementations include packages/core/bus/memory (default in-process
// fan-out) and future external or embedded NATS transports.
//
// Subjects follow NATS dot-delimited conventions (for example
// "moonrake.projects.<project>.environments.<env>.changeset") and support `*`
// (single-token) and `>` (trailing multi-token) wildcards on Subscribe.
type Bus interface {
	Publish(ctx context.Context, subject string, data []byte) error
	Subscribe(ctx context.Context, subject string) (<-chan Message, error)
	Close() error
}
