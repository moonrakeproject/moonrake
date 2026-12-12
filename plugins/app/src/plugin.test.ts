import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as http from "node:http";
import { describe, it } from "node:test";
import { serializeManifest } from "@moonrake/plugin";
import {
  createPluginServer,
  PLUGIN_TOKEN_HEADER,
} from "@moonrake/plugin/server";
import { k8s } from "./k8s.ts";
import { migrations } from "./migrations/index.ts";
import { plugin } from "./plugin.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalize(item));
  }
  if (isRecord(value)) {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const entry = value[key];
      if (entry !== undefined) {
        sorted[key] = canonicalize(entry);
      }
    }
    return sorted;
  }
  return value;
}

interface MockK8sState {
  image: string;
  replicas: number;
  revision: number;
  lastInstancePatch: Record<string, unknown> | null;
  lastRestartedAt: string | null;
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
  it("serializes a valid plugin manifest matching the committed schema snapshot", () => {
    const manifest = serializeManifest(plugin);
    assert.equal(manifest.name, "app");
    assert.equal(manifest.version, "0.1.0");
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

    const snapshotRaw = readFileSync(
      new URL("../.moonrake/snapshots/app.schema.json", import.meta.url),
      "utf8",
    );
    const snapshot: unknown = JSON.parse(snapshotRaw);
    assert.ok(isRecord(snapshot));
    assert.equal(snapshot["schemaVersion"], appType.schemaVersion);
    assert.deepEqual(
      canonicalize(snapshot["schema"]),
      canonicalize(appType.settingsSchema),
    );
  });

  it("executes K8s actions over ConnectRPC with token verification", async () => {
    const mockK8s = await startMockK8sServer();
    const prevClient = k8s.getDefaultClient();
    k8s.setDefaultClient(
      k8s.createClient({ baseUrl: mockK8s.url, token: "test-sa-token" }),
    );

    const token = "app-plugin-secret-token";
    const server = createPluginServer({ plugin, migrations, token });
    const addr = await server.listen(0);

    const rpc = async (
      method: "Health" | "InvokeAction",
      body: Record<string, unknown>,
      headers: Record<string, string> = {},
    ) => {
      const res = await fetch(
        `${addr.url}/moonrake.plugin.v1.PluginService/${method}`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "connect-protocol-version": "1",
            ...headers,
          },
          body: JSON.stringify(body),
        },
      );
      const parsed: unknown = await res.json();
      return { status: res.status, body: parsed };
    };

    const actionContext = {
      project: "acme",
      environment: "prod",
      namespace: "acme-prod",
      component: "web",
      componentType: "app",
      actor: { user: "deployer", groups: ["moonrake:deployers"] },
      settings: {},
      variables: {},
      outputs: {},
    };
    const authHeaders = { [PLUGIN_TOKEN_HEADER]: token };

    try {
      // 1. Health endpoint succeeds without token
      const health = await rpc("Health", {});
      assert.equal(health.status, 200);
      assert.ok(isRecord(health.body));
      assert.equal(health.body["status"], "ok");
      assert.equal(health.body["pluginVersion"], "0.1.0");

      // 2. Unauthenticated InvokeAction is rejected
      const unauth = await rpc("InvokeAction", {
        action: "get-status",
        context: actionContext,
        payloadJson: "{}",
      });
      assert.equal(unauth.status, 401);

      // 3. get-status
      const statusRes = await rpc(
        "InvokeAction",
        { action: "get-status", context: actionContext, payloadJson: "{}" },
        authHeaders,
      );
      assert.equal(statusRes.status, 200);
      assert.ok(isRecord(statusRes.body));
      const statusData: unknown = JSON.parse(
        String(statusRes.body["resultJson"]),
      );
      assert.ok(isRecord(statusData));
      assert.equal(statusData["phase"], "running");
      assert.equal(statusData["desiredReplicas"], 2);
      assert.equal(statusData["image"], "ghcr.io/acme/web:v1.2.0");

      // 4. list-deployments
      const listRes = await rpc(
        "InvokeAction",
        {
          action: "list-deployments",
          context: actionContext,
          payloadJson: "{}",
        },
        authHeaders,
      );
      assert.equal(listRes.status, 200);
      assert.ok(isRecord(listRes.body));
      const listData: unknown = JSON.parse(String(listRes.body["resultJson"]));
      assert.ok(isRecord(listData));
      assert.equal(listData["currentRevision"], 3);
      assert.ok(Array.isArray(listData["revisions"]));
      assert.equal(listData["revisions"].length, 2);

      // 5. scale
      const scaleRes = await rpc(
        "InvokeAction",
        {
          action: "scale",
          context: actionContext,
          payloadJson: JSON.stringify({ replicas: 4 }),
        },
        authHeaders,
      );
      assert.equal(scaleRes.status, 200);
      assert.equal(mockK8s.state.replicas, 4);
      assert.deepEqual(mockK8s.state.lastInstancePatch, {
        spec: { settings: { replicas: 4 } },
      });

      // 6. deploy new tag
      const deployRes = await rpc(
        "InvokeAction",
        {
          action: "deploy",
          context: actionContext,
          payloadJson: JSON.stringify({ tag: "v1.3.0" }),
        },
        authHeaders,
      );
      assert.equal(deployRes.status, 200);
      assert.equal(mockK8s.state.image, "ghcr.io/acme/web:v1.3.0");
      assert.ok(mockK8s.state.lastRestartedAt !== null);

      // 7. rollback to revision 2
      const rollbackRes = await rpc(
        "InvokeAction",
        {
          action: "rollback",
          context: actionContext,
          payloadJson: JSON.stringify({ revision: 2 }),
        },
        authHeaders,
      );
      assert.equal(rollbackRes.status, 200);
      assert.equal(mockK8s.state.image, "ghcr.io/acme/web:v1.1.0");
    } finally {
      k8s.setDefaultClient(prevClient);
      await server.close();
      await mockK8s.close();
    }
  });
});
