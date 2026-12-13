package pluginv1_test

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"connectrpc.com/connect"
	"google.golang.org/protobuf/types/known/structpb"

	"github.com/moonrakeproject/moonrake/apps/server/pkg/pluginv1"
	"github.com/moonrakeproject/moonrake/apps/server/pkg/pluginv1/pluginv1connect"
)

type stubPluginService struct {
	pluginv1connect.UnimplementedPluginServiceHandler
}

func (stubPluginService) Health(
	_ context.Context,
	_ *connect.Request[pluginv1.HealthRequest],
) (*connect.Response[pluginv1.HealthResponse], error) {
	return connect.NewResponse(&pluginv1.HealthResponse{
		Status:           "ok",
		PluginVersion:    "0.1.0",
		PluginApiVersion: "v1",
	}), nil
}

func (stubPluginService) InvokeAction(
	_ context.Context,
	req *connect.Request[pluginv1.InvokeActionRequest],
) (*connect.Response[pluginv1.InvokeActionResponse], error) {
	ctx := req.Msg.GetContext()
	summary := map[string]any{
		"action":         req.Msg.GetAction(),
		"project":        ctx.GetProject(),
		"environment":    ctx.GetEnvironment(),
		"namespace":      ctx.GetNamespace(),
		"component":      ctx.GetComponent(),
		"component_type": ctx.GetComponentType(),
		"user":           ctx.GetActor().GetUser(),
		"groups":         ctx.GetActor().GetGroups(),
		"settings":       ctx.GetSettings().AsMap(),
		"variables":      ctx.GetVariables(),
		"outputs":        ctx.GetOutputs(),
		"payload":        json.RawMessage(req.Msg.GetPayloadJson()),
	}
	encoded, err := json.Marshal(summary)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	return connect.NewResponse(&pluginv1.InvokeActionResponse{
		ResultJson: string(encoded),
	}), nil
}

func (stubPluginService) StreamAction(
	_ context.Context,
	req *connect.Request[pluginv1.InvokeActionRequest],
	stream *connect.ServerStream[pluginv1.StreamActionResponse],
) error {
	chunks := []*pluginv1.StreamActionResponse{
		{
			Event:    "started",
			DataJson: `{"action":"` + req.Msg.GetAction() + `"}`,
		},
		{
			Event:       "chunk",
			BinaryChunk: []byte("hello-stream"),
		},
		{
			Event:    "done",
			DataJson: `{"ok":true}`,
		},
	}
	for _, chunk := range chunks {
		if err := stream.Send(chunk); err != nil {
			return err
		}
	}
	return nil
}

func TestPluginServiceRoundTrip(t *testing.T) {
	t.Parallel()

	mux := http.NewServeMux()
	path, handler := pluginv1connect.NewPluginServiceHandler(stubPluginService{})
	mux.Handle(path, handler)

	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)

	client := pluginv1connect.NewPluginServiceClient(srv.Client(), srv.URL)
	ctx := context.Background()

	t.Run("Health", func(t *testing.T) {
		res, err := client.Health(ctx, connect.NewRequest(&pluginv1.HealthRequest{}))
		if err != nil {
			t.Fatalf("Health failed: %v", err)
		}
		if res.Msg.GetStatus() != "ok" {
			t.Fatalf("status = %q, want %q", res.Msg.GetStatus(), "ok")
		}
		if res.Msg.GetPluginVersion() != "0.1.0" {
			t.Fatalf("plugin_version = %q, want %q", res.Msg.GetPluginVersion(), "0.1.0")
		}
		if res.Msg.GetPluginApiVersion() != "v1" {
			t.Fatalf("plugin_api_version = %q, want %q", res.Msg.GetPluginApiVersion(), "v1")
		}
	})

	t.Run("InvokeAction", func(t *testing.T) {
		settings, err := structpb.NewStruct(map[string]any{
			"poolSize": float64(10),
			"tls":      true,
		})
		if err != nil {
			t.Fatalf("structpb.NewStruct failed: %v", err)
		}

		req := &pluginv1.InvokeActionRequest{
			Action: "query",
			Context: &pluginv1.ActionContext{
				Project:       "demo",
				Environment:   "prod",
				Namespace:     "demo-prod",
				Component:     "db",
				ComponentType: "postgres",
				Actor: &pluginv1.ActionActor{
					User:   "alice",
					Groups: []string{"admins", "devs"},
				},
				Settings:  settings,
				Variables: map[string]string{"PGDATABASE": "app"},
				Outputs:   map[string]string{"host": "db.demo-prod.svc"},
			},
			PayloadJson: `{"sql":"SELECT 1"}`,
		}

		res, err := client.InvokeAction(ctx, connect.NewRequest(req))
		if err != nil {
			t.Fatalf("InvokeAction failed: %v", err)
		}

		var got struct {
			Action        string            `json:"action"`
			Project       string            `json:"project"`
			Environment   string            `json:"environment"`
			Namespace     string            `json:"namespace"`
			Component     string            `json:"component"`
			ComponentType string            `json:"component_type"`
			User          string            `json:"user"`
			Groups        []string          `json:"groups"`
			Settings      map[string]any    `json:"settings"`
			Variables     map[string]string `json:"variables"`
			Outputs       map[string]string `json:"outputs"`
			Payload       map[string]string `json:"payload"`
		}
		if err := json.Unmarshal([]byte(res.Msg.GetResultJson()), &got); err != nil {
			t.Fatalf("unmarshal result_json: %v", err)
		}
		if got.Action != "query" || got.Project != "demo" || got.Environment != "prod" ||
			got.Namespace != "demo-prod" || got.Component != "db" || got.ComponentType != "postgres" {
			t.Fatalf("unexpected context fields: %+v", got)
		}
		if got.User != "alice" || len(got.Groups) != 2 || got.Groups[0] != "admins" || got.Groups[1] != "devs" {
			t.Fatalf("unexpected actor: user=%q groups=%v", got.User, got.Groups)
		}
		if got.Settings["poolSize"] != float64(10) || got.Settings["tls"] != true {
			t.Fatalf("unexpected settings: %v", got.Settings)
		}
		if got.Variables["PGDATABASE"] != "app" || got.Outputs["host"] != "db.demo-prod.svc" {
			t.Fatalf("unexpected variables/outputs: vars=%v outputs=%v", got.Variables, got.Outputs)
		}
		if got.Payload["sql"] != "SELECT 1" {
			t.Fatalf("unexpected payload: %v", got.Payload)
		}
	})

	t.Run("StreamAction", func(t *testing.T) {
		stream, err := client.StreamAction(ctx, connect.NewRequest(&pluginv1.InvokeActionRequest{
			Action: "backup",
		}))
		if err != nil {
			t.Fatalf("StreamAction failed: %v", err)
		}
		defer func() {
			if closeErr := stream.Close(); closeErr != nil {
				t.Errorf("stream.Close failed: %v", closeErr)
			}
		}()

		var received []*pluginv1.StreamActionResponse
		for stream.Receive() {
			msg := stream.Msg()
			received = append(received, &pluginv1.StreamActionResponse{
				Event:       msg.GetEvent(),
				DataJson:    msg.GetDataJson(),
				BinaryChunk: append([]byte(nil), msg.GetBinaryChunk()...),
			})
		}
		if err := stream.Err(); err != nil {
			t.Fatalf("stream.Err: %v", err)
		}
		if len(received) != 3 {
			t.Fatalf("received %d messages, want 3", len(received))
		}
		if received[0].GetEvent() != "started" || received[0].GetDataJson() != `{"action":"backup"}` {
			t.Fatalf("msg[0] = %+v", received[0])
		}
		if received[1].GetEvent() != "chunk" || !bytes.Equal(received[1].GetBinaryChunk(), []byte("hello-stream")) {
			t.Fatalf("msg[1] = %+v", received[1])
		}
		if received[2].GetEvent() != "done" || received[2].GetDataJson() != `{"ok":true}` {
			t.Fatalf("msg[2] = %+v", received[2])
		}
	})
}
