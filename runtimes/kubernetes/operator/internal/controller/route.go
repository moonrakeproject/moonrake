package controller

import (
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
