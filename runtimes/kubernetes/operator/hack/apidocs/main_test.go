package main

import (
	"os"
	"strings"
	"testing"
)

// TestReferenceIsCurrent fails when docs/api.md does not match the CRDs.
func TestReferenceIsCurrent(t *testing.T) {
	want, err := write("../../../../../state/crd/crds")
	if err != nil {
		t.Fatal(err)
	}
	current, err := os.ReadFile("../../docs/api.md")
	if err != nil {
		t.Fatal(err)
	}
	// Git may check the file out with CRLF line endings on Windows.
	if strings.ReplaceAll(string(current), "\r\n", "\n") != want {
		t.Fatal("docs/api.md is out of date; run `make docs`")
	}
}
