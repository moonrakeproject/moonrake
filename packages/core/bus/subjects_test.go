package bus

import "testing"

func TestSubjectBuilders(t *testing.T) {
	if got, want := EnvChangesetSubject("acme", "prod"), "moonrake.projects.acme.environments.prod.changeset"; got != want {
		t.Fatalf("EnvChangesetSubject = %q, want %q", got, want)
	}
	if got, want := EnvStatusSubject("acme", "prod"), "moonrake.projects.acme.environments.prod.status"; got != want {
		t.Fatalf("EnvStatusSubject = %q, want %q", got, want)
	}
	if got, want := ComponentEventsSubject("acme", "prod", "web"), "moonrake.projects.acme.environments.prod.components.web.events"; got != want {
		t.Fatalf("ComponentEventsSubject = %q, want %q", got, want)
	}
}

func TestMatchSubject(t *testing.T) {
	cases := []struct {
		pattern string
		subject string
		want    bool
	}{
		{"a.b.c", "a.b.c", true},
		{"a.b.c", "a.b.d", false},
		{"a.*.c", "a.b.c", true},
		{"a.*.c", "a.b.d.c", false},
		{"a.>", "a.b", true},
		{"a.>", "a.b.c.d", true},
		{"a.>", "a", false},
		{">", "a", true},
		{">", "a.b.c", true},
		{"a.>.c", "a.b.c", false},
		{"", "a.b", false},
		{"a.b", "", false},
		{"a..b", "a..b", false},
		{"a.*", "a.", false},
		{
			"moonrake.projects.*.environments.*.changeset",
			EnvChangesetSubject("demo", "staging"),
			true,
		},
		{
			"moonrake.projects.demo.>",
			ComponentEventsSubject("demo", "staging", "api"),
			true,
		},
	}

	for _, tc := range cases {
		if got := MatchSubject(tc.pattern, tc.subject); got != tc.want {
			t.Errorf("MatchSubject(%q, %q) = %v, want %v", tc.pattern, tc.subject, got, tc.want)
		}
	}
}
