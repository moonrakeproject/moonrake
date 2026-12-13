package driver

import (
	"context"
	"time"
)

// AuditEvent captures a single auditable API mutation or plugin action.
type AuditEvent struct {
	Type        string
	Actor       string
	Method      string
	Route       string
	Project     string
	Environment string
	Resource    string
	Plugin      string
	Action      string
	Status      int
	Duration    time.Duration
	Timestamp   time.Time
}

// AuditSink receives structured audit events emitted by the Moonrake server.
// The default server implementation logs events via slog; external extensions
// may persist events or stream them to a SIEM.
type AuditSink interface {
	Record(ctx context.Context, event AuditEvent)
}

// AuditSinkFunc adapts a function to the AuditSink interface.
type AuditSinkFunc func(ctx context.Context, event AuditEvent)

// Record invokes f(ctx, event).
func (f AuditSinkFunc) Record(ctx context.Context, event AuditEvent) {
	f(ctx, event)
}
