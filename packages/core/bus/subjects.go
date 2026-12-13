// Package bus defines canonical NATS-compatible subject builders and wildcard
// matching helpers for Moonrake's driver.Bus message routing layer.
package bus

import (
	"fmt"
	"strings"
)

// EnvChangesetSubject returns the subject for live Environment Changeset snapshots.
func EnvChangesetSubject(project, env string) string {
	return fmt.Sprintf("moonrake.projects.%s.environments.%s.changeset", project, env)
}

// EnvStatusSubject returns the subject for live Environment Instance status maps.
func EnvStatusSubject(project, env string) string {
	return fmt.Sprintf("moonrake.projects.%s.environments.%s.status", project, env)
}

// ComponentEventsSubject returns the subject for canonical Component lifecycle events.
func ComponentEventsSubject(project, env, component string) string {
	return fmt.Sprintf("moonrake.projects.%s.environments.%s.components.%s.events", project, env, component)
}

// MatchSubject reports whether subject matches a NATS-style subscription pattern.
//
// Rules:
//   - Tokens are dot-separated and must be non-empty.
//   - `*` matches exactly one token at that position.
//   - `>` is only valid as the final token in pattern and matches one or more
//     remaining tokens.
func MatchSubject(pattern, subject string) bool {
	if pattern == "" || subject == "" {
		return false
	}
	patTokens := strings.Split(pattern, ".")
	subTokens := strings.Split(subject, ".")

	for _, t := range subTokens {
		if t == "" {
			return false
		}
	}
	for i, pt := range patTokens {
		if pt == "" {
			return false
		}
		if pt == ">" {
			return i == len(patTokens)-1 && i < len(subTokens)
		}
		if i >= len(subTokens) {
			return false
		}
		if pt != "*" && pt != subTokens[i] {
			return false
		}
	}
	return len(patTokens) == len(subTokens)
}
