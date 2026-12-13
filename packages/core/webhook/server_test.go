package webhook

import (
	"net/http"
	"testing"
	"time"
)

func TestServerTimeouts(t *testing.T) {
	t.Parallel()

	ctx := t.Context()
	s := &Server{
		Addr:     ":8081",
		Receiver: http.NewServeMux(),
	}

	srv := s.newHTTPServer(ctx)
	if srv.Addr != ":8081" {
		t.Errorf("Addr = %q, want %q", srv.Addr, ":8081")
	}
	if srv.ReadHeaderTimeout != 10*time.Second {
		t.Errorf("ReadHeaderTimeout = %v, want %v", srv.ReadHeaderTimeout, 10*time.Second)
	}
	if srv.ReadTimeout != 15*time.Second {
		t.Errorf("ReadTimeout = %v, want %v", srv.ReadTimeout, 15*time.Second)
	}
	if srv.WriteTimeout != 15*time.Second {
		t.Errorf("WriteTimeout = %v, want %v", srv.WriteTimeout, 15*time.Second)
	}
	if srv.IdleTimeout != 60*time.Second {
		t.Errorf("IdleTimeout = %v, want %v", srv.IdleTimeout, 60*time.Second)
	}
	if srv.BaseContext == nil || srv.BaseContext(nil) != ctx {
		t.Error("BaseContext did not return server context")
	}
}
