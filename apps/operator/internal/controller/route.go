package controller

import (
	"strings"

	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	gatewayv1 "sigs.k8s.io/gateway-api/apis/v1"
	gatewayv1ac "sigs.k8s.io/gateway-api/applyconfiguration/apis/v1"
)

// httpRoute attaches the instance's domains to the operator's Gateway and
// sends all their traffic to the internal Service.
func (w appWorkload) httpRoute(gateway Gateway) *gatewayv1ac.HTTPRouteApplyConfiguration {
	parent := gatewayv1ac.ParentReference().
		WithNamespace(gatewayv1.Namespace(gateway.Namespace)).
		WithName(gatewayv1.ObjectName(gateway.Name))
	if gateway.Listener != "" {
		parent.WithSectionName(gatewayv1.SectionName(gateway.Listener))
	}
	hostnames := make([]gatewayv1.Hostname, 0, len(w.instance.Spec.Domains))
	for _, d := range w.instance.Spec.Domains {
		hostnames = append(hostnames, gatewayv1.Hostname(d))
	}
	return gatewayv1ac.HTTPRoute(w.instance.Name, w.instance.Namespace).
		WithLabels(w.labels()).
		WithOwnerReferences(w.owner()).
		WithSpec(gatewayv1ac.HTTPRouteSpec().
			WithParentRefs(parent).
			WithHostnames(hostnames...).
			WithRules(gatewayv1ac.HTTPRouteRule().WithBackendRefs(
				gatewayv1ac.HTTPBackendRef().
					WithName(gatewayv1.ObjectName(w.instance.Name)).
					WithPort(w.component.Spec.Port))))
}

// schemeFor returns https when a listener of gw that can serve host uses
// HTTPS, and http otherwise. listener limits the search to one listener.
func schemeFor(gw *gatewayv1.Gateway, listener, host string) string {
	for _, l := range gw.Spec.Listeners {
		if listener != "" && string(l.Name) != listener {
			continue
		}
		if l.Protocol == gatewayv1.HTTPSProtocolType && hostMatches(l.Hostname, host) {
			return "https"
		}
	}
	return "http"
}

// hostMatches reports whether a listener hostname, which may be empty or a
// "*." wildcard, matches host.
func hostMatches(listener *gatewayv1.Hostname, host string) bool {
	if listener == nil || *listener == "" {
		return true
	}
	pattern := string(*listener)
	if suffix, ok := strings.CutPrefix(pattern, "*"); ok {
		return strings.HasSuffix(host, suffix) && len(host) > len(suffix)
	}
	return pattern == host
}

// routeRejection returns the message of an Accepted=False condition the
// Gateway's controller set on route, or "" when it was not rejected.
func routeRejection(route *gatewayv1.HTTPRoute, gateway Gateway) string {
	for _, p := range route.Status.Parents {
		if p.ParentRef.Name != gatewayv1.ObjectName(gateway.Name) ||
			p.ParentRef.Namespace == nil || string(*p.ParentRef.Namespace) != gateway.Namespace {
			continue
		}
		c := meta.FindStatusCondition(p.Conditions, string(gatewayv1.RouteConditionAccepted))
		if c != nil && c.Status == metav1.ConditionFalse {
			return c.Reason + ": " + c.Message
		}
	}
	return ""
}
