---
title: Troubleshooting
description: Diagnose ServiceInstance conditions, registry resolution errors, Gateway API routes, and GitHub webhooks.
---

Start by inspecting the instance's status conditions and the operator logs:

```bash
kubectl -n <project>-<environment> describe si <service>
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
| `DependencyNotReady` | A `serviceRef` targets a Service without a ready instance or output in this Environment. | Ensure the target Service exists and is ready (and has `spec.domains` if reading `output: url`). |
| `RolloutFailed` | The underlying Deployment exceeded its progress deadline. | Run `kubectl -n <namespace> describe deploy <service>` and check pod logs or health probe failures. |
| `GatewayNotConfigured` | `spec.domains` is set, but Gateway API CRDs or `gateway.ref` are missing. | Install a Gateway API implementation, set `gateway.ref`, and restart the operator. |
| `GatewayNotFound` | `gateway.ref` points to a Gateway that does not exist. | Create the Gateway or correct `gateway.ref`. |
| `RouteNotAccepted` | The Gateway controller rejected the generated `HTTPRoute`. | Check the condition message; usually the Gateway listener's `allowedRoutes` excludes the namespace. |
| `ServiceNotFound`, `EnvironmentNotFound` | The instance references a missing Service or lives outside a Moonrake Environment namespace. | Create the missing resource or move the instance into the Environment namespace. |
| `NamespaceConflict` | The target namespace (`<project>` or `<project>-<environment>`) already exists and is not owned by Moonrake. | Rename the Project or Environment; Moonrake never adopts an existing namespace. |
| `ProjectNotFound` | An Environment or Service references a missing Project. | Create the parent `Project` first. |

## Webhook deliveries

Check delivery status directly in GitHub under **Settings → Webhooks → Recent deliveries**:

- **`401 Unauthorized`:** The HMAC signature did not match any Service's webhook Secret. Moonrake also records an `InvalidSignature` Warning Event on matching Services (`kubectl -n <project> get events`).
- **`202 Accepted` (`ignored`):** Signature verified, but the event type or action is not listed in `spec.source.trigger.config.events`.
- **`500 Internal Server Error`:** Temporary API server write failure. Redeliver from GitHub; Moonrake deduplicates repeated deliveries by `X-GitHub-Delivery`.
