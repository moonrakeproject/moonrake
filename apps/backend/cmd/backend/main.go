package main

import (
	"context"
	"flag"
	"log/slog"
	"os"
	"os/signal"
	"syscall"

	"github.com/moonrakeproject/moonrake/apps/backend/internal/server"
)

func main() {
	pluginOCIInsecure := flag.Bool("plugin-oci-insecure", false,
		"Allow plain-HTTP OCI plugin registries (opt-in for local development/E2E only; default false enforces HTTPS).")
	flag.Parse()
	if *pluginOCIInsecure {
		if err := os.Setenv("MOONRAKE_PLUGIN_OCI_INSECURE", "true"); err != nil {
			slog.Error("set MOONRAKE_PLUGIN_OCI_INSECURE", "error", err)
			os.Exit(1)
		}
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	if err := server.Run(ctx); err != nil {
		slog.Error("backend stopped", "error", err)
		os.Exit(1)
	}
}
