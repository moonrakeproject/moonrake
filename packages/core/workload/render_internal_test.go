package workload

import (
	"slices"
	"testing"
)

func TestUniqueDataKey(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name  string
		paths []string
		want  []string
	}{
		{
			name:  "no collisions",
			paths: []string{"/etc/app/a.conf", "/etc/app/b.conf"},
			want:  []string{"a.conf", "b.conf"},
		},
		{
			name:  "simple collision",
			paths: []string{"/a/conf", "/b/conf"},
			want:  []string{"conf", "1-conf"},
		},
		{
			name:  "pre-claimed suffixed key collision",
			paths: []string{"/a/conf", "/b/2-conf", "/c/conf"},
			want:  []string{"conf", "2-conf", "3-conf"},
		},
		{
			name:  "chained suffixed collisions",
			paths: []string{"/a/conf", "/b/2-conf", "/c/3-conf", "/d/4-conf", "/e/conf"},
			want:  []string{"conf", "2-conf", "3-conf", "4-conf", "5-conf"},
		},
		{
			name:  "repeated colliding basenames interleaved with prefixed names",
			paths: []string{"/a/conf", "/b/2-conf", "/c/conf", "/d/3-conf", "/e/conf"},
			want:  []string{"conf", "2-conf", "3-conf", "3-3-conf", "4-conf"},
		},
		{
			name:  "sanitized empty fallback colliding with earlier file name",
			paths: []string{"/a/file-1", "/...", "/---"},
			want:  []string{"file-1", "1-file-1", "file-2"},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()

			used := map[string]bool{}
			got := make([]string, 0, len(tc.paths))
			for i, p := range tc.paths {
				got = append(got, uniqueDataKey(p, i, used))
			}

			if !slices.Equal(got, tc.want) {
				t.Fatalf("uniqueDataKey(%v) = %v, want %v", tc.paths, got, tc.want)
			}
			if len(used) != len(tc.paths) {
				t.Fatalf("expected %d distinct keys in used set, got %d (%v)", len(tc.paths), len(used), used)
			}
		})
	}
}
