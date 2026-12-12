---
title: Troubleshooting
description: Diagnose Instance conditions, registry resolution errors, plugin issues, Gateway API routes, and GitHub webhooks.
---

On the Kubernetes runtime backend, start by inspecting the instance's status conditions and the operator logs:

```bash
kubectl -n <project>-<environment> describe inst <component>
kubectl -n moonrake logs deploy/moonrake
```

## Condition reasons

Every `Ready` condition carries a machine-readable reason explaining what is blocking the resource:

| Reason | Meaning | Fix |
| --- | --- | --- |
| `ResolveFailed` | The container tag could not be resolved; the message contains the registry error. | Verify `image`, `tag`, that the image was pushed, and pull credentials. A running instance keeps its last image and retries every 30s. |
| `PullSecretNotFound` | The referenced pull Secret does not exist in the Project namespace (or in `moonrake` for `scope: Cluster`). | Create the `docker-registry` Secret in the expected namespace. |
| `PullSecretInvalid` | The pull Secret is not type `kubernetes.io/dockerconfigjson`. | Recreate it with `kubectl create secret docker-registry`. |
| `PullSecretNotAllowed` | A cluster-scoped pull Secret's `moonrake.io/projects` annotation does not allow this Project. | Add the project name to `moonrake.io/projects` or switch to a project-scoped pull Secret. |
| `DependencyNotReady` | A `componentRef` targets a Component without a ready instance or output in this Environment. | Ensure the target Component exists and is ready (and has `spec.domains` if reading `output: url`). |
| `RolloutFailed` | The underlying workload exceeded its progress deadline. | Run `kubectl -n <namespace> describe deploy <component>` (or `statefulset`) and check pod logs or health probe failures. |
| `GatewayNotConfigured` | `spec.domains` is set, but Gateway API CRDs or `gateway.ref` are missing. | Install a Gateway API implementation, set `gateway.ref`, and restart the operator. |
| `GatewayNotFound` | `gateway.ref` points to a Gateway that does not exist. | Create the Gateway or correct `gateway.ref`. |
| `RouteNotAccepted` | The Gateway controller rejected the generated `HTTPRoute`. | Check the condition message; usually the Gateway listener's `allowedRoutes` excludes the namespace. |
| `ComponentNotFound`, `EnvironmentNotFound` | The instance references a missing Component or lives outside a Moonrake Environment namespace. | Create the missing resource or move the instance into the Environment namespace. |
| `PluginNotFound`, `PluginNotInScope`, `PluginNotReady` | The referenced Plugin is not installed, not scoped to this Project, or not yet `Ready`. | Inspect `kubectl describe plugin <name>` and check its scope, OCI reference, and approved capabilities. |
| `PermissionsNotApproved` | A Plugin declares platform capabilities not yet listed in `spec.approvedCapabilities`. | Review the requested capabilities and approve them during installation or by updating `spec.approvedCapabilities`. |
| `InvalidSettings` | Component or Instance `spec.settings` failed validation against the plugin's schema. | Check the condition message and update `spec.settings` to match the component type's schema. |
| `NamespaceConflict` | The target namespace (`<project>` or `<project>-<environment>`) already exists and is not owned by Moonrake. | Rename the Project or Environment; Moonrake never adopts an existing namespace. |
| `ProjectNotFound` | An Environment or Component references a missing Project. | Create the parent `Project` first. |

## Webhook deliveries

Check delivery status directly in GitHub under **Settings → Webhooks → Recent deliveries**:

- **`401 Unauthorized`:** The HMAC signature did not match any Component's webhook Secret. Moonrake also records an `InvalidSignature` Warning Event on matching Components (`kubectl -n <project> get events`).
- **`202 Accepted` (`ignored`):** Signature verified, but the event type or action is not listed in `spec.source.trigger.config.events`.
- **`500 Internal Server Error`:** Temporary API server write failure. Redeliver from GitHub; Moonrake deduplicates repeated deliveries by `X-GitHub-Delivery`.
