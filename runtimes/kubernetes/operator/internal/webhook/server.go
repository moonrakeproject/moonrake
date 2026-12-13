package webhook

import (
	"context"

	corewebhook "github.com/moonrakeproject/moonrake/packages/core/webhook"
)

// Server serves the Receiver. It runs on every replica, not only the leader:
// it only writes idempotent annotations.
type Server struct {
	Addr     string
	Receiver *Receiver
}

// Start serves until ctx is done.
func (s *Server) Start(ctx context.Context) error {
	srv := &corewebhook.Server{
		Addr:     s.Addr,
		Receiver: s.Receiver,
	}
	return srv.Start(ctx)
}

// NeedLeaderElection is false so every replica serves webhooks.
func (s *Server) NeedLeaderElection() bool {
	return (&corewebhook.Server{}).NeedLeaderElection()
}
