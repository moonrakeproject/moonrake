package httpx

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/moonrakeproject/moonrake/apps/server/internal/platform/apierr"
)

type testPayload struct {
	Value string `json:"value"`
}

func makeExactSizePayload(t *testing.T, totalBytes int) string {
	t.Helper()
	const prefix = `{"value":"`
	const suffix = `"}`
	valueLen := totalBytes - len(prefix) - len(suffix)
	if valueLen < 0 {
		t.Fatalf("totalBytes %d too small", totalBytes)
	}
	return prefix + strings.Repeat("a", valueLen) + suffix
}

func TestDecodeJSON(t *testing.T) {
	t.Run("valid payload", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodPost, "/", strings.NewReader(`{"value":"hello"}`+"\n"))
		var dst testPayload
		if err := DecodeJSON(req, &dst); err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if dst.Value != "hello" {
			t.Fatalf("Value = %q, want %q", dst.Value, "hello")
		}
	})

	t.Run("exact limit succeeds", func(t *testing.T) {
		body := makeExactSizePayload(t, int(maxJSONBodyBytes))
		if int64(len(body)) != maxJSONBodyBytes {
			t.Fatalf("len(body) = %d, want %d", len(body), maxJSONBodyBytes)
		}
		req := httptest.NewRequest(http.MethodPost, "/", strings.NewReader(body))
		var dst testPayload
		if err := DecodeJSON(req, &dst); err != nil {
			t.Fatalf("unexpected error for exact 1 MiB payload: %v", err)
		}
		if len(dst.Value) != int(maxJSONBodyBytes)-len(`{"value":""}`) {
			t.Fatalf("unexpected decoded length: %d", len(dst.Value))
		}
	})

	t.Run("oversized payload returns 413", func(t *testing.T) {
		cases := []struct {
			name string
			body string
		}{
			{
				name: "json exceeds limit by 1 byte",
				body: makeExactSizePayload(t, int(maxJSONBodyBytes)+1),
			},
			{
				name: "exact json plus trailing newline exceeds limit",
				body: makeExactSizePayload(t, int(maxJSONBodyBytes)) + "\n",
			},
			{
				name: "small json plus oversized trailing whitespace",
				body: `{"value":"ok"}` + strings.Repeat(" ", int(maxJSONBodyBytes)),
			},
		}

		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				req := httptest.NewRequest(http.MethodPost, "/", strings.NewReader(tc.body))
				var dst testPayload
				err := DecodeJSON(req, &dst)
				if err == nil {
					t.Fatal("expected error, got nil")
				}
				var ae *apierr.APIError
				if !errors.As(err, &ae) {
					t.Fatalf("expected *apierr.APIError, got %T: %v", err, err)
				}
				if ae.Status != http.StatusRequestEntityTooLarge {
					t.Fatalf("status = %d, want %d", ae.Status, http.StatusRequestEntityTooLarge)
				}
				if ae.Code != apierr.CodeBadRequest {
					t.Fatalf("code = %q, want %q", ae.Code, apierr.CodeBadRequest)
				}

				rec := httptest.NewRecorder()
				WriteError(rec, req, err)
				if rec.Code != http.StatusRequestEntityTooLarge {
					t.Fatalf("HTTP response status = %d, want %d", rec.Code, http.StatusRequestEntityTooLarge)
				}
			})
		}
	})

	t.Run("invalid payloads return 400", func(t *testing.T) {
		cases := []struct {
			name string
			req  func() *http.Request
		}{
			{
				name: "nil body",
				req: func() *http.Request {
					r := httptest.NewRequest(http.MethodPost, "/", nil)
					r.Body = nil
					return r
				},
			},
			{
				name: "empty body",
				req: func() *http.Request {
					return httptest.NewRequest(http.MethodPost, "/", strings.NewReader(""))
				},
			},
			{
				name: "unknown field",
				req: func() *http.Request {
					return httptest.NewRequest(http.MethodPost, "/", strings.NewReader(`{"unknown":"x"}`))
				},
			},
			{
				name: "trailing json object",
				req: func() *http.Request {
					return httptest.NewRequest(http.MethodPost, "/", strings.NewReader(`{"value":"a"}{"value":"b"}`))
				},
			},
			{
				name: "trailing primitive token",
				req: func() *http.Request {
					return httptest.NewRequest(http.MethodPost, "/", strings.NewReader(`{"value":"a"} 123`))
				},
			},
			{
				name: "trailing garbage",
				req: func() *http.Request {
					return httptest.NewRequest(http.MethodPost, "/", strings.NewReader(`{"value":"a"} garbage`))
				},
			},
		}

		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				var dst testPayload
				err := DecodeJSON(tc.req(), &dst)
				if err == nil {
					t.Fatal("expected error, got nil")
				}
				var ae *apierr.APIError
				if !errors.As(err, &ae) {
					t.Fatalf("expected *apierr.APIError, got %T: %v", err, err)
				}
				if ae.Status != http.StatusBadRequest {
					t.Fatalf("status = %d, want %d", ae.Status, http.StatusBadRequest)
				}
			})
		}
	})
}
