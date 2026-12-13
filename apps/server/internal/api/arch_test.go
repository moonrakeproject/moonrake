package api_test

import (
	"go/parser"
	"go/token"
	"io/fs"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

// TestArchForbiddenImports enforces the multi-runtime architectural boundary:
// core HTTP API, auth, plugin RPC, and platform packages under apps/server
// must never import Kubernetes client libraries, CRD operator packages, or
// concrete state/runtime drivers (including in test files).
func TestArchForbiddenImports(t *testing.T) {
	forbiddenPrefixes := []string{
		"k8s.io/",
		"sigs.k8s.io/",
		"github.com/moonrakeproject/moonrake/state",
		"github.com/moonrakeproject/moonrake/runtimes",
		"github.com/moonrakeproject/moonrake/apps/server/internal/server",
		"github.com/moonrakeproject/moonrake/apps/server/internal/kube",
		"github.com/moonrakeproject/moonrake/apps/server/internal/kubelogs",
		"github.com/moonrakeproject/moonrake/apps/server/internal/k8sevents",
		"github.com/moonrakeproject/moonrake/apps/server/internal/authz",
	}

	internalDir, err := filepath.Abs("..")
	if err != nil {
		t.Fatalf("resolve internal dir: %v", err)
	}

	roots := []string{"api", "auth", "pluginrpc", "platform"}
	fset := token.NewFileSet()
	checkedFiles := 0

	for _, root := range roots {
		dir := filepath.Join(internalDir, root)
		err := filepath.WalkDir(dir, func(path string, d fs.DirEntry, walkErr error) error {
			if walkErr != nil {
				return walkErr
			}
			if d.IsDir() || !strings.HasSuffix(d.Name(), ".go") {
				return nil
			}
			checkedFiles++
			file, err := parser.ParseFile(fset, path, nil, parser.ImportsOnly)
			if err != nil {
				t.Errorf("parse %s: %v", path, err)
				return nil
			}
			for _, imp := range file.Imports {
				impPath, err := strconv.Unquote(imp.Path.Value)
				if err != nil {
					t.Errorf("unquote import in %s: %v", path, err)
					continue
				}
				for _, prefix := range forbiddenPrefixes {
					if impPath == prefix || strings.HasPrefix(impPath, prefix) {
						rel, _ := filepath.Rel(internalDir, path)
						t.Errorf("forbidden import %q in %s (matches %q)", impPath, filepath.ToSlash(rel), prefix)
					}
				}
			}
			return nil
		})
		if err != nil {
			t.Fatalf("walk %s: %v", dir, err)
		}
	}

	if checkedFiles == 0 {
		t.Fatal("expected to inspect at least one Go file")
	}
}
