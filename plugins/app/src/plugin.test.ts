import assert from "node:assert/strict";
import * as http from "node:http";
import { describe, it } from "node:test";
import { ApiException } from "@kubernetes/client-node";
import {
  compileSettingsSchema,
  createCanProxy,
  PluginError,
  type PluginErrorCode,
  serializeManifest,
  toManifestPanels,
} from "@moonrake/plugin";
import { createTestCaller, createTestServer } from "@moonrake/plugin/test";
import { appSettings } from "./component.ts";
import { type AppK8sClient, k8s } from "./k8s.ts";
import panels from "./panels.ts";
import { plugin } from "./plugin.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface MockK8sState {
  image: string;
  replicas: number;
  revision: number;
  lastInstancePatch: Record<string, unknown> | null;
  lastRestartedAt: string | null;
  lastAuthHeader: string | undefined;
  lastDeploymentPatchContentType: string | undefined;
  lastInstancePatchContentType: string | undefined;
}

async function startMockK8sServer(): Promise<{
  url: string;
  state: MockK8sState;
  close: () => Promise<void>;
}> {
  const state: MockK8sState = {
    image: "ghcr.io/acme/web:v1.2.0",
    replicas: 2,
    revision: 3,
    lastInstancePatch: null,
    lastRestartedAt: null,
    lastAuthHeader: undefined,
    lastDeploymentPatchContentType: undefined,
    lastInstancePatchContentType: undefined,
  };

  const replicaSets = [
    {
      metadata: {
        name: "web-rev3",
        creationTimestamp: "2026-01-03T12:00:00Z",
        annotations: { "deployment.kubernetes.io/revision": "3" },
      },
      spec: {
        replicas: 2,
        template: {
          spec: {
            containers: [{ name: "app", image: "ghcr.io/acme/web:v1.2.0" }],
          },
        },
      },
      status: { readyReplicas: 2 },
    },
    {
      metadata: {
        name: "web-rev2",
        creationTimestamp: "2026-01-02T12:00:00Z",
        annotations: { "deployment.kubernetes.io/revision": "2" },
      },
      spec: {
        replicas: 0,
        template: {
          spec: {
            containers: [{ name: "app", image: "ghcr.io/acme/web:v1.1.0" }],
          },
        },
      },
      status: { readyReplicas: 0 },
    },
  ];

  const buildDeploymentJson = () => ({
    metadata: {
      name: "web",
      namespace: "acme-prod",
      uid: "dep-uid-1",
      annotations: {
        "deployment.kubernetes.io/revision": String(state.revision),
      },
    },
    spec: {
      replicas: state.replicas,
      selector: {
        matchLabels: {
          "app.kubernetes.io/name": "app",
          "app.kubernetes.io/instance": "web",
        },
      },
      template: {
        spec: {
          containers: [{ name: "app", image: state.image }],
        },
      },
    },
    status: {
      readyReplicas: state.replicas,
      availableReplicas: state.replicas,
      updatedReplicas: state.replicas,
      conditions: [
        {
          type: "Available",
          status: "True",
          reason: "MinimumReplicasAvailable",
        },
      ],
    },
  });

  const server = http.createServer(async (req, res) => {
    const method = req.method ?? "GET";
    const urlPath = (req.url ?? "/").split("?")[0] ?? "/";
    state.lastAuthHeader = req.headers.authorization;

    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const rawBody = Buffer.concat(chunks).toString("utf8");
    const parsedBody: unknown =
      rawBody.trim().length > 0 ? JSON.parse(rawBody) : {};

    const sendJson = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };

    if (
      method === "GET" &&
      urlPath === "/apis/apps/v1/namespaces/acme-prod/deployments/web"
    ) {
      sendJson(200, buildDeploymentJson());
      return;
    }

    if (
      method === "PATCH" &&
      urlPath === "/apis/apps/v1/namespaces/acme-prod/deployments/web"
    ) {
      state.lastDeploymentPatchContentType = req.headers["content-type"];
      if (isRecord(parsedBody) && isRecord(parsedBody["spec"])) {
        const spec = parsedBody["spec"];
        if (typeof spec["replicas"] === "number") {
          state.replicas = spec["replicas"];
        }
        if (isRecord(spec["template"])) {
          const tmpl = spec["template"];
          if (
            isRecord(tmpl["metadata"]) &&
            isRecord(tmpl["metadata"]["annotations"])
          ) {
            const restarted =
              tmpl["metadata"]["annotations"]["moonrake.io/restartedAt"];
            if (typeof restarted === "string") {
              state.lastRestartedAt = restarted;
              state.revision += 1;
            }
          }
          if (
            isRecord(tmpl["spec"]) &&
            Array.isArray(tmpl["spec"]["containers"])
          ) {
            const first = tmpl["spec"]["containers"][0];
            if (isRecord(first) && typeof first["image"] === "string") {
              state.image = first["image"];
              state.revision += 1;
            }
          }
        }
      }
      sendJson(200, buildDeploymentJson());
      return;
    }

    if (method === "GET" && urlPath === "/api/v1/namespaces/acme-prod/pods") {
      sendJson(200, {
        items: [
          {
            metadata: { name: "web-abc-1" },
            spec: { containers: [{ name: "app", image: state.image }] },
            status: {
              phase: "Running",
              startTime: "2026-01-03T12:01:00Z",
              containerStatuses: [{ ready: true, restartCount: 0 }],
            },
          },
        ],
      });
      return;
    }

    if (
      method === "GET" &&
      urlPath === "/apis/apps/v1/namespaces/acme-prod/replicasets"
    ) {
      sendJson(200, { items: replicaSets });
      return;
    }

    if (
      method === "PATCH" &&
      urlPath ===
        "/apis/moonrake.io/v1alpha1/namespaces/acme-prod/instances/web"
    ) {
      state.lastInstancePatchContentType = req.headers["content-type"];
      state.lastInstancePatch = isRecord(parsedBody) ? parsedBody : {};
      sendJson(200, { ok: true });
      return;
    }

    sendJson(404, { message: `not found: ${method} ${urlPath}` });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (addr === null || typeof addr === "string") {
    throw new Error("Failed to bind mock Kubernetes server");
  }

  return {
    url: `http://127.0.0.1:${addr.port}`,
    state,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

describe("@moonrake/plugin-app", () => {
  it("compiles settings schema metadata and serializes a valid plugin manifest", () => {
    const compiled = compileSettingsSchema(appSettings);
    assert.equal(compiled.type, "object");
    assert.equal(compiled.properties["sourceType"]?.title, "Source Type");
    assert.equal(
      compiled.properties["sourceType"]?.["x-moonrake"]?.widget,
      undefined,
    );
    assert.equal(
      compiled.properties["sourceType"]?.["x-moonrake"]?.group,
      "Source",
    );
    assert.equal(
      compiled.properties["command"]?.["x-moonrake"]?.widget,
      "tags",
    );
    assert.equal(compiled.properties["port"]?.["x-moonrake"]?.group, "Runtime");
    assert.equal(
      compiled.properties["replicas"]?.["x-moonrake"]?.group,
      "Scaling",
    );

    const manifest = serializeManifest(plugin, {
      panels: toManifestPanels(panels),
      uiEntry: "entry.js",
    });
    assert.equal(manifest.name, "app");
    assert.equal(manifest.version, "0.1.0");
    assert.equal(manifest.uiEntry, "entry.js");
    assert.equal(manifest.componentTypes.length, 1);

    const appType = manifest.componentTypes[0];
    assert.ok(appType);
    assert.equal(appType.id, "app");
    assert.equal(appType.schemaVersion, 1);
    assert.deepEqual(
      appType.outputs.map((o) => o.name),
      ["HOST", "PORT", "INTERNAL_URL", "URL"],
    );

    assert.deepEqual(
      manifest.panels.map((p) => p.id),
      ["overview", "deployments"],
    );
    assert.deepEqual(
      manifest.actions.map((a) => a.id),
      ["get-status", "list-deployments", "deploy", "scale", "rollback"],
    );
  });

  it("evaluates panel visibility synchronously with createCanProxy", () => {
    const overview = panels.find((p) => p.id === "overview");
    const deployments = panels.find((p) => p.id === "deployments");
    assert.ok(overview?.visible);
    assert.ok(deployments?.visible);

    const baseCtx = {
      settings: appSettings.parse({}),
      component: {
        name: "web",
        type: "app",
        project: "acme",
        environment: "prod",
      },
    };

    const canStatusOnly = createCanProxy<typeof plugin.actions>(
      new Set(["get-status"]),
    );
    assert.equal(overview.visible({ ...baseCtx, can: canStatusOnly }), true);
    assert.equal(
      deployments.visible({ ...baseCtx, can: canStatusOnly }),
      false,
    );

    const canAll = createCanProxy<typeof plugin.actions>(
      new Set(["get-status", "list-deployments"]),
    );
    assert.equal(overview.visible({ ...baseCtx, can: canAll }), true);
    assert.equal(deployments.visible({ ...baseCtx, can: canAll }), true);
  });

  it("maps ApiException status codes and missing rollback revisions to PluginError via createTestCaller", async () => {
    const statusMappings: readonly (readonly [number, PluginErrorCode])[] = [
      [400, "BAD_REQUEST"],
      [401, "UNAUTHORIZED"],
      [403, "FORBIDDEN"],
      [404, "NOT_FOUND"],
      [409, "CONFLICT"],
      [503, "UNAVAILABLE"],
    ];

    try {
      for (const [httpStatus, expectedCode] of statusMappings) {
        const failingClient: AppK8sClient = {
          async getDeployment() {
            throw new ApiException(
              httpStatus,
              `HTTP ${httpStatus}`,
              JSON.stringify({ message: `k8s error ${httpStatus}` }),
              {},
            );
          },
          async listPods() {
            return [];
          },
          async listReplicaSets() {
            return [];
          },
          async patchDeployment() {
            throw new ApiException(
              httpStatus,
              `HTTP ${httpStatus}`,
              JSON.stringify({ message: `k8s error ${httpStatus}` }),
              {},
            );
          },
          async patchInstance() {},
        };
        k8s.setClientFactory(() => failingClient);

        const caller = createTestCaller(plugin, {
          project: "acme",
          environment: "prod",
          namespace: "acme-prod",
          component: "missing",
          componentType: "app",
        });

        await assert.rejects(
          () => caller.getStatus(),
          (err: unknown) =>
            err instanceof PluginError &&
            err.code === expectedCode &&
            err.message.includes(`k8s error ${httpStatus}`),
        );
      }
    } finally {
      k8s.resetClientFactory();
    }

    const mockK8s = await startMockK8sServer();
    k8s.setClientFactory(() =>
      k8s.createClient({ baseUrl: mockK8s.url, token: "test-sa-token" }),
    );
    try {
      const caller = createTestCaller(plugin, {
        project: "acme",
        environment: "prod",
        namespace: "acme-prod",
        component: "web",
        componentType: "app",
      });

      await assert.rejects(
        () => caller.rollback({ revision: 99 }),
        (err: unknown) =>
          err instanceof PluginError &&
          err.code === "NOT_FOUND" &&
          err.message.includes("Revision 99 not found"),
      );
    } finally {
      k8s.resetClientFactory();
      await mockK8s.close();
    }
  });

  it("executes K8s actions over ConnectRPC with token verification", async () => {
    const mockK8s = await startMockK8sServer();
    k8s.setClientFactory(() =>
      k8s.createClient({ baseUrl: mockK8s.url, token: "test-sa-token" }),
    );

    const token = "app-plugin-secret-token";
    const server = await createTestServer(plugin, {
      token,
      context: {
        project: "acme",
        environment: "prod",
        namespace: "acme-prod",
        component: "web",
        componentType: "app",
        actor: { user: "deployer", groups: ["moonrake:deployers"] },
      },
    });

    try {
      // 1. Health endpoint succeeds without token
      const healthRes = await fetch(
        `${server.url}/moonrake.plugin.v1.PluginService/Health`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "connect-protocol-version": "1",
          },
          body: "{}",
        },
      );
      assert.equal(healthRes.status, 200);
      const healthBody: unknown = await healthRes.json();
      assert.ok(isRecord(healthBody));
      assert.equal(healthBody["status"], "ok");
      assert.equal(healthBody["pluginVersion"], "0.1.0");

      // 2. Unauthenticated InvokeAction is rejected
      const unauthRes = await fetch(
        `${server.url}/moonrake.plugin.v1.PluginService/InvokeAction`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "connect-protocol-version": "1",
          },
          body: JSON.stringify({
            action: "get-status",
            payloadJson: "{}",
          }),
        },
      );
      assert.equal(unauthRes.status, 401);

      // 3. getStatus
      const status = await server.caller.getStatus();
      assert.equal(status.phase, "running");
      assert.equal(status.desiredReplicas, 2);
      assert.equal(status.image, "ghcr.io/acme/web:v1.2.0");
      assert.equal(status.pods.length, 1);

      // 4. listDeployments
      const listed = await server.caller.listDeployments();
      assert.equal(listed.currentRevision, 3);
      assert.equal(listed.revisions.length, 2);

      // 5. scale
      const scaled = await server.caller.scale({ replicas: 4 });
      assert.equal(scaled.replicas, 4);
      assert.equal(mockK8s.state.replicas, 4);
      assert.equal(mockK8s.state.lastAuthHeader, "Bearer test-sa-token");
      assert.equal(
        mockK8s.state.lastDeploymentPatchContentType,
        "application/strategic-merge-patch+json",
      );
      assert.equal(
        mockK8s.state.lastInstancePatchContentType,
        "application/merge-patch+json",
      );
      assert.deepEqual(mockK8s.state.lastInstancePatch, {
        spec: { settings: { replicas: 4 } },
      });

      // 6. deploy new tag
      const deployed = await server.caller.deploy({ tag: "v1.3.0" });
      assert.equal(deployed.image, "ghcr.io/acme/web:v1.3.0");
      assert.equal(mockK8s.state.image, "ghcr.io/acme/web:v1.3.0");
      assert.ok(mockK8s.state.lastRestartedAt !== null);

      // 7. rollback to revision 2
      const rolledBack = await server.caller.rollback({ revision: 2 });
      assert.equal(rolledBack.targetRevision, 2);
      assert.equal(rolledBack.image, "ghcr.io/acme/web:v1.1.0");
      assert.equal(mockK8s.state.image, "ghcr.io/acme/web:v1.1.0");
    } finally {
      k8s.resetClientFactory();
      await server.close();
      await mockK8s.close();
    }
  });
});
