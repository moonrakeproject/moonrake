package core_test

import (
	"go/parser"
	"go/token"
	"io/fs"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

// TestNoForbiddenImports enforces the strict architecture boundary:
// packages/core must remain 100% pure Go with zero Kubernetes or app-layer imports.
func TestNoForbiddenImports(t *testing.T) {
	t.Parallel()

	forbiddenPrefixes := []string{
		"k8s.io/",
		"sigs.k8s.io/",
		"github.com/google/go-containerregistry/pkg/authn/kubernetes",
		"github.com/moonrakeproject/moonrake/apps/",
		"github.com/moonrakeproject/moonrake/state/",
		"github.com/moonrakeproject/moonrake/runtimes/",
	}

	fset := token.NewFileSet()
	err := filepath.WalkDir(".", func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if d.IsDir() {
			if d.Name() == ".git" || d.Name() == "node_modules" {
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(path, ".go") {
			return nil
		}

		file, err := parser.ParseFile(fset, path, nil, parser.ImportsOnly)
		if err != nil {
			return err
		}

		for _, imp := range file.Imports {
			importPath, err := strconv.Unquote(imp.Path.Value)
			if err != nil {
				continue
			}
			for _, prefix := range forbiddenPrefixes {
				if importPath == prefix || strings.HasPrefix(importPath, prefix) {
					t.Errorf("%s imports forbidden package %q (matched %q)", path, importPath, prefix)
				}
			}
		}
		return nil
	})
	if err != nil {
		t.Fatalf("walk packages/core: %v", err)
	}
}
