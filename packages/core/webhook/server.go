package webhook

import (
	"context"
	"errors"
	"net"
	"net/http"
	"time"
)

// Server serves a Receiver over HTTP. It can run on every replica because
// webhook deliveries only write idempotent delivery annotations.
type Server struct {
	Addr     string
	Receiver http.Handler
}

// Start serves until ctx is cancelled or the HTTP server fails.
func (s *Server) Start(ctx context.Context) error {
	mux := http.NewServeMux()
	mux.Handle(Path, s.Receiver)
	srv := &http.Server{
		Addr:              s.Addr,
		Handler:           mux,
		ReadHeaderTimeout: 10 * time.Second,
		BaseContext:       func(net.Listener) context.Context { return ctx },
	}

	errc := make(chan error, 1)
	go func() { errc <- srv.ListenAndServe() }()
	select {
	case err := <-errc:
		return err
	case <-ctx.Done():
		shutdown, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := srv.Shutdown(shutdown); err != nil && !errors.Is(err, http.ErrServerClosed) {
			return err
		}
		return nil
	}
}

// NeedLeaderElection returns false so every replica can serve webhooks.
func (s *Server) NeedLeaderElection() bool {
	return false
}
