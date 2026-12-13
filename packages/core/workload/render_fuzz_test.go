package workload

import "testing"

func FuzzRenderTemplateAndReplicas(f *testing.F) {
	seeds := []string{
		"",
		"1",
		"0",
		"-1",
		"2147483647",
		"2147483648",
		"99999999999999999999",
		"{{ .settings.replicas }}",
		"{{ if .settings.ha }}3{{ else }}1{{ end }}",
		"{{ invalid",
	}
	for _, s := range seeds {
		f.Add(s)
	}

	data := map[string]any{
		"settings": map[string]any{
			"replicas": 2,
			"ha":       true,
		},
	}

	f.Fuzz(func(t *testing.T, raw string) {
		_, _ = RenderTemplate(raw, data)
		n, err := renderReplicas(raw, nil, data)
		if err == nil && n < 0 {
			t.Fatalf("renderReplicas(%q) returned negative count %d", raw, n)
		}
	})
}
