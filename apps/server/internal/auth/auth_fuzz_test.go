package auth

import (
	"net/url"
	"strings"
	"testing"
)

func FuzzSafeRedirect(f *testing.F) {
	seeds := []string{
		"",
		"/",
		"/projects/a",
		"/projects?env=staging",
		"//evil.example",
		`/\evil.example`,
		"https://evil.example",
		"javascript:alert(1)",
		"/%2f/evil.example",
		"/\r\nSet-Cookie: a=b",
	}
	for _, s := range seeds {
		f.Add(s)
	}

	f.Fuzz(func(t *testing.T, raw string) {
		got := SafeRedirect(raw)
		if !strings.HasPrefix(got, "/") {
			t.Fatalf("SafeRedirect(%q) = %q, must start with /", raw, got)
		}
		if strings.HasPrefix(got, "//") || strings.HasPrefix(got, `/\`) {
			t.Fatalf("SafeRedirect(%q) = %q, protocol-relative or backslash redirect", raw, got)
		}
		u, err := url.Parse(got)
		if err != nil {
			t.Fatalf("SafeRedirect(%q) = %q, invalid URL: %v", raw, got, err)
		}
		if u.Host != "" || u.Scheme != "" {
			t.Fatalf("SafeRedirect(%q) = %q, has host=%q scheme=%q", raw, got, u.Host, u.Scheme)
		}
	})
}
