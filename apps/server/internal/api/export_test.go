package api

import "time"

// RouteSummary describes a route for tests.
type RouteSummary struct {
	Pattern    string
	Authorized bool
}

// RouteSummaries lists every route and whether it declares authorization.
func RouteSummaries(h *Handler) []RouteSummary {
	var out []RouteSummary
	for _, rt := range h.Routes() {
		out = append(out, RouteSummary{Pattern: rt.pattern, Authorized: len(rt.rules) > 0 || rt.viewer})
	}
	return out
}

// SetInstanceWaitTiming overrides the polling timeout and interval used when
// waiting for a newly created component's Instance during changeset deploy.
func SetInstanceWaitTiming(timeout, interval time.Duration) func() {
	prevTimeout, prevInterval := instanceReadyTimeout, instanceReadyInterval
	instanceReadyTimeout, instanceReadyInterval = timeout, interval
	return func() {
		instanceReadyTimeout, instanceReadyInterval = prevTimeout, prevInterval
	}
}
