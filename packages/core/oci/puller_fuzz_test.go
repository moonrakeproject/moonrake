package oci

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"path"
	"strings"
	"testing"
)

func FuzzCleanArchivePath(f *testing.F) {
	seeds := []string{
		"",
		".",
		"..",
		"../etc/passwd",
		"a/b/../../c",
		"/etc/passwd",
		`a\b\c`,
		"a\x00b",
		"ui/index.html",
		"./ui/assets/app.js",
		"a//b/./c.txt",
	}
	for _, s := range seeds {
		f.Add(s)
	}

	f.Fuzz(func(t *testing.T, raw string) {
		cleaned, err := cleanArchivePath(raw)
		if err != nil {
			return
		}
		if strings.HasPrefix(cleaned, "/") || strings.ContainsRune(cleaned, '\\') || strings.ContainsRune(cleaned, '\x00') {
			t.Fatalf("cleanArchivePath(%q) returned unsafe path %q", raw, cleaned)
		}
		if cleaned == ".." || strings.HasPrefix(cleaned, "../") {
			t.Fatalf("cleanArchivePath(%q) returned traversal path %q", raw, cleaned)
		}
		if cleaned == "" || path.Clean(cleaned) != cleaned {
			t.Fatalf("cleanArchivePath(%q) returned uncleaned path %q", raw, cleaned)
		}
		for _, seg := range strings.Split(cleaned, "/") {
			if seg == ".." {
				t.Fatalf("cleanArchivePath(%q) returned path with '..' segment %q", raw, cleaned)
			}
		}
	})
}

func FuzzExtractTarGz(f *testing.F) {
	var valid bytes.Buffer
	gz := gzip.NewWriter(&valid)
	tw := tar.NewWriter(gz)
	body := []byte("hello")
	_ = tw.WriteHeader(&tar.Header{Name: "ui/index.html", Mode: 0o644, Size: int64(len(body))})
	_, _ = tw.Write(body)
	_ = tw.Close()
	_ = gz.Close()

	f.Add(valid.Bytes())
	f.Add([]byte{})
	f.Add([]byte("not-a-gzip-stream"))

	f.Fuzz(func(t *testing.T, data []byte) {
		_ = extractTarGz(data, t.TempDir(), 64*1024, 32)
	})
}
