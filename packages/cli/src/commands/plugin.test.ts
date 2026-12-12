import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runCli } from "../cli.ts";
import { configStore } from "../config.ts";
import {
  createCapturedRuntime,
  createTempConfigDir,
  sendJson,
  startMockServer,
} from "../test_helpers.ts";
import { isRecord } from "../types.ts";

function seedAuth(configDir: string, serverUrl: string): void {
  const cfg = configStore.setServerAuth({
    config: { servers: {} },
    serverUrl,
    auth: { accessToken: "test-token", user: "admin" },
  });
  configStore.save({
    config: cfg,
    env: { MOONRAKE_CONFIG_DIR: configDir },
  });
}

describe("plugin commands", () => {
  it("lists installed plugins as a formatted table and supports --project and --json", async () => {
    const temp = createTempConfigDir();
    const server = await startMockServer((req, res) => {
      if (req.method === "GET" && req.pathname === "/api/plugins") {
        sendJson(res, 200, [
          {
            name: "postgres",
            ref: "ghcr.io/moonrakeproject/plugin-postgres:1.2.0",
            scope: { type: "Cluster", projects: [] },
            enabled: true,
            approvedCapabilities: [],
            status: {
              phase: "Ready",
              version: "1.2.0",
              componentTypes: [{ id: "postgresql" }, { id: "pgbouncer" }],
              declaredCapabilities: [],
            },
          },
          {
            name: "redis",
            ref: "ghcr.io/moonrakeproject/plugin-redis:0.5.0",
            scope: { type: "Projects", projects: ["shop", "billing"] },
            enabled: true,
            approvedCapabilities: [],
            status: {
              phase: "Installing",
              version: "0.5.0",
              componentTypes: [{ id: "redis" }],
              declaredCapabilities: [],
            },
          },
        ]);
        return;
      }
      sendJson(res, 404, { code: "NOT_FOUND", message: "not found" });
    });

    try {
      seedAuth(temp.dir, server.url);

      const tableRun = createCapturedRuntime({ configDir: temp.dir });
      const code = await runCli({
        argv: ["plugin", "list", "--project", "shop"],
        runtime: tableRun.runtime,
      });
      assert.equal(code, 0, tableRun.getStderr());
      const out = tableRun.getStdout();
      assert.match(out, /NAME\s+PHASE\s+VERSION\s+SCOPE\s+COMPONENT TYPES/);
      assert.match(
        out,
        /postgres\s+Ready\s+1\.2\.0\s+Cluster\s+postgresql, pgbouncer/,
      );
      assert.match(
        out,
        /redis\s+Installing\s+0\.5\.0\s+Projects \(shop, billing\)\s+redis/,
      );
      assert.equal(server.requests[0]?.searchParams.get("project"), "shop");

      const jsonRun = createCapturedRuntime({ configDir: temp.dir });
      const jsonCode = await runCli({
        argv: ["plugin", "list", "--json"],
        runtime: jsonRun.runtime,
      });
      assert.equal(jsonCode, 0);
      const parsed: unknown = JSON.parse(jsonRun.getStdout());
      assert.ok(Array.isArray(parsed));
      assert.equal(parsed.length, 2);
    } finally {
      await server.close();
      temp.cleanup();
    }
  });

  it("installs a plugin after inspect + capability approval, rejects on decline and incompatibility", async () => {
    const temp = createTempConfigDir();
    let createdPayloads: unknown[] = [];

    const server = await startMockServer((req, res) => {
      if (req.method === "POST" && req.pathname === "/api/plugins/inspect") {
        const body = isRecord(req.jsonBody) ? req.jsonBody : {};
        if (body["ref"] === "ghcr.io/moonrakeproject/plugin-old:0.1.0") {
          sendJson(res, 200, {
            name: "old",
            version: "0.1.0",
            resolvedDigest: "sha256:aaa",
            pluginApiVersion: "9.0.0",
            compatible: false,
            incompatibleReason: "pluginApiVersion 9.0.0 is unsupported",
            componentTypes: [],
            declaredCapabilities: [],
          });
          return;
        }
        if (body["ref"] === "ghcr.io/moonrakeproject/plugin-nocap:1.0.0") {
          sendJson(res, 200, {
            name: "nocap",
            version: "1.0.0",
            resolvedDigest: "sha256:bbb",
            pluginApiVersion: "1.0",
            compatible: true,
            componentTypes: [{ id: "static" }],
            declaredCapabilities: [],
          });
          return;
        }
        sendJson(res, 200, {
          name: "postgres",
          version: "1.2.0",
          resolvedDigest: "sha256:ccc",
          pluginApiVersion: "1.0",
          compatible: true,
          componentTypes: [{ id: "postgresql" }],
          declaredCapabilities: ["component:read", "jobs:run"],
        });
        return;
      }

      if (req.method === "POST" && req.pathname === "/api/plugins") {
        createdPayloads.push(req.jsonBody);
        const body = isRecord(req.jsonBody) ? req.jsonBody : {};
        sendJson(res, 201, {
          name: body["name"] ?? "postgres",
          ref: body["ref"] ?? "",
          scope: body["scope"] ?? { type: "Cluster", projects: [] },
          enabled: true,
          approvedCapabilities: body["approvedCapabilities"] ?? [],
          status: { phase: "Installing", componentTypes: [] },
        });
        return;
      }

      sendJson(res, 404, { code: "NOT_FOUND", message: "not found" });
    });

    try {
      seedAuth(temp.dir, server.url);

      // 1. Incompatible plugin rejected before POST /api/plugins
      const incompatRun = createCapturedRuntime({ configDir: temp.dir });
      const incompatCode = await runCli({
        argv: [
          "plugin",
          "install",
          "ghcr.io/moonrakeproject/plugin-old:0.1.0",
          "--yes",
        ],
        runtime: incompatRun.runtime,
      });
      assert.equal(incompatCode, 1);
      assert.match(incompatRun.getStderr(), /incompatible.*9\.0\.0/);
      assert.equal(createdPayloads.length, 0);

      // 2. User declines capability prompt -> cancelled, no POST /api/plugins
      const rejectRun = createCapturedRuntime({
        configDir: temp.dir,
        promptAnswers: ["n"],
      });
      const rejectCode = await runCli({
        argv: [
          "plugin",
          "install",
          "ghcr.io/moonrakeproject/plugin-postgres:1.2.0",
        ],
        runtime: rejectRun.runtime,
      });
      assert.equal(rejectCode, 1);
      assert.match(rejectRun.getStdout(), /component:read/);
      assert.match(rejectRun.getStdout(), /jobs:run/);
      assert.match(
        rejectRun.prompts[0] ?? "",
        /Approve capabilities and install\?/,
      );
      assert.match(rejectRun.getStderr(), /cancelled/i);
      assert.equal(createdPayloads.length, 0);

      // 3. User approves capability prompt -> POST /api/plugins with approvedCapabilities + scope + pullSecret
      const approveRun = createCapturedRuntime({
        configDir: temp.dir,
        promptAnswers: ["y"],
      });
      const approveCode = await runCli({
        argv: [
          "plugin",
          "install",
          "ghcr.io/moonrakeproject/plugin-postgres:1.2.0",
          "--name",
          "pg-primary",
          "--scope",
          "projects",
          "--projects",
          "shop,billing",
          "--pull-secret",
          "ghcr-creds",
        ],
        runtime: approveRun.runtime,
      });
      assert.equal(approveCode, 0, approveRun.getStderr());
      assert.match(approveRun.getStdout(), /Installed plugin "pg-primary"/);
      assert.equal(createdPayloads.length, 1);
      const payload = createdPayloads[0];
      assert.ok(isRecord(payload));
      assert.equal(payload["name"], "pg-primary");
      assert.equal(payload["pullSecretRef"], "ghcr-creds");
      assert.deepEqual(payload["scope"], {
        type: "Projects",
        projects: ["shop", "billing"],
      });
      assert.deepEqual(payload["approvedCapabilities"], [
        "component:read",
        "jobs:run",
      ]);

      // 4. Plugin with no capabilities + --yes skips prompt and prints message
      createdPayloads = [];
      const noCapRun = createCapturedRuntime({ configDir: temp.dir });
      const noCapCode = await runCli({
        argv: [
          "plugin",
          "install",
          "ghcr.io/moonrakeproject/plugin-nocap:1.0.0",
          "--yes",
        ],
        runtime: noCapRun.runtime,
      });
      assert.equal(noCapCode, 0, noCapRun.getStderr());
      assert.match(noCapRun.getStdout(), /No platform capabilities requested/);
      assert.equal(noCapRun.prompts.length, 0);
      assert.equal(createdPayloads.length, 1);
    } finally {
      await server.close();
      temp.cleanup();
    }
  });

  it("updates a plugin and prompts when newly added capabilities are detected", async () => {
    const temp = createTempConfigDir();
    const patchPayloads: unknown[] = [];

    const server = await startMockServer((req, res) => {
      if (req.method === "POST" && req.pathname === "/api/plugins/inspect") {
        const body = isRecord(req.jsonBody) ? req.jsonBody : {};
        assert.equal(body["existingPlugin"], "postgres");
        sendJson(res, 200, {
          name: "postgres",
          version: "2.0.0",
          resolvedDigest: "sha256:ddd",
          pluginApiVersion: "1.0",
          compatible: true,
          componentTypes: [{ id: "postgresql" }],
          declaredCapabilities: ["component:read", "component:write"],
          addedCapabilities: ["component:write"],
        });
        return;
      }

      if (req.method === "PATCH" && req.pathname === "/api/plugins/postgres") {
        patchPayloads.push(req.jsonBody);
        sendJson(res, 200, {
          name: "postgres",
          ref: "ghcr.io/moonrakeproject/plugin-postgres:2.0.0",
          scope: { type: "Cluster", projects: [] },
          enabled: true,
          approvedCapabilities: [],
          status: { phase: "Installing", componentTypes: [] },
        });
        return;
      }

      sendJson(res, 404, { code: "NOT_FOUND", message: "not found" });
    });

    try {
      seedAuth(temp.dir, server.url);

      // Rejecting expanded capabilities aborts update
      const rejectRun = createCapturedRuntime({
        configDir: temp.dir,
        promptAnswers: ["n"],
      });
      const rejectCode = await runCli({
        argv: [
          "plugin",
          "update",
          "postgres",
          "ghcr.io/moonrakeproject/plugin-postgres:2.0.0",
        ],
        runtime: rejectRun.runtime,
      });
      assert.equal(rejectCode, 1);
      assert.match(rejectRun.getStdout(), /\+ component:write/);
      assert.equal(patchPayloads.length, 0);

      // Approving expanded capabilities sends PATCH
      const approveRun = createCapturedRuntime({
        configDir: temp.dir,
        promptAnswers: ["yes"],
      });
      const approveCode = await runCli({
        argv: [
          "plugin",
          "update",
          "postgres",
          "ghcr.io/moonrakeproject/plugin-postgres:2.0.0",
        ],
        runtime: approveRun.runtime,
      });
      assert.equal(approveCode, 0, approveRun.getStderr());
      assert.match(approveRun.getStdout(), /Updated plugin "postgres"/);
      assert.equal(patchPayloads.length, 1);
      const patch = patchPayloads[0];
      assert.ok(isRecord(patch));
      assert.deepEqual(patch["approvedCapabilities"], [
        "component:read",
        "component:write",
      ]);
    } finally {
      await server.close();
      temp.cleanup();
    }
  });

  it("blocks plugin remove with ASCII dependents tree and supports --force confirmation", async () => {
    const temp = createTempConfigDir();
    const deleteCalls: string[] = [];

    const server = await startMockServer((req, res) => {
      if (
        req.method === "GET" &&
        req.pathname === "/api/plugins/postgres/dependents"
      ) {
        sendJson(res, 200, {
          plugin: "postgres",
          totalComponents: 3,
          projects: [
            {
              project: "acme",
              environments: [
                {
                  environment: "production",
                  components: ["orders-db", "users-db"],
                },
                { environment: "staging", components: ["orders-db"] },
              ],
            },
            {
              project: "billing",
              environments: [
                { environment: "production", components: ["ledger-db"] },
              ],
            },
          ],
        });
        return;
      }

      if (
        req.method === "GET" &&
        req.pathname === "/api/plugins/unused/dependents"
      ) {
        sendJson(res, 200, {
          plugin: "unused",
          totalComponents: 0,
          projects: [],
        });
        return;
      }

      if (req.method === "DELETE" && req.pathname.startsWith("/api/plugins/")) {
        deleteCalls.push(req.url);
        res.statusCode = 204;
        res.end();
        return;
      }

      sendJson(res, 404, { code: "NOT_FOUND", message: "not found" });
    });

    try {
      seedAuth(temp.dir, server.url);

      // 1. Blocked without --force, renders ASCII tree
      const blockedRun = createCapturedRuntime({ configDir: temp.dir });
      const blockedCode = await runCli({
        argv: ["plugin", "remove", "postgres"],
        runtime: blockedRun.runtime,
      });
      assert.equal(blockedCode, 1);
      const errOut = blockedRun.getStderr();
      assert.match(errOut, /postgres \(3 components\)/);
      assert.match(errOut, /\|-- acme/);
      assert.match(errOut, /`-- billing/);
      assert.match(errOut, /orders-db/);
      assert.match(errOut, /ledger-db/);
      assert.match(errOut, /--force/);
      assert.equal(deleteCalls.length, 0);

      // 2. --force declined cancels deletion
      const forceDecline = createCapturedRuntime({
        configDir: temp.dir,
        promptAnswers: ["n"],
      });
      const declineCode = await runCli({
        argv: ["plugin", "remove", "postgres", "--force"],
        runtime: forceDecline.runtime,
      });
      assert.equal(declineCode, 1);
      assert.match(forceDecline.getStderr(), /unmanaged/i);
      assert.equal(deleteCalls.length, 0);

      // 3. --force approved calls DELETE ?force=true
      const forceApprove = createCapturedRuntime({
        configDir: temp.dir,
        promptAnswers: ["y"],
      });
      const approveCode = await runCli({
        argv: ["plugin", "remove", "postgres", "--force"],
        runtime: forceApprove.runtime,
      });
      assert.equal(approveCode, 0, forceApprove.getStderr());
      assert.deepEqual(deleteCalls, ["/api/plugins/postgres?force=true"]);

      // 4. Plugin with 0 dependents removes directly
      const unusedRun = createCapturedRuntime({ configDir: temp.dir });
      const unusedCode = await runCli({
        argv: ["plugin", "remove", "unused"],
        runtime: unusedRun.runtime,
      });
      assert.equal(unusedCode, 0, unusedRun.getStderr());
      assert.deepEqual(deleteCalls, [
        "/api/plugins/postgres?force=true",
        "/api/plugins/unused",
      ]);
    } finally {
      await server.close();
      temp.cleanup();
    }
  });
});
