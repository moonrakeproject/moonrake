import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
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

const POSTGRES_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  required: ["version", "storageGb"],
  additionalProperties: false,
  properties: {
    version: {
      type: "string",
      enum: ["15", "16", "17"],
    },
    storageGb: {
      type: "integer",
      minimum: 10,
      maximum: 1000,
    },
    replicas: {
      type: "integer",
      minimum: 1,
      maximum: 5,
    },
    backup: {
      type: "object",
      properties: {
        enabled: { type: "boolean" },
      },
      additionalProperties: false,
    },
  },
};

function seedContext(configDir: string, serverUrl: string): void {
  const withAuth = configStore.setServerAuth({
    config: { servers: {} },
    serverUrl,
    auth: { accessToken: "test-token", user: "dev" },
  });
  const withCtx = configStore.setContext({
    config: withAuth,
    project: "acme",
    environment: "production",
  });
  configStore.save({
    config: withCtx,
    env: { MOONRAKE_CONFIG_DIR: configDir },
  });
}

describe("component commands", () => {
  it("validates settings locally against plugin schema before component create and config", async () => {
    const temp = createTempConfigDir();
    const createdComponents: unknown[] = [];
    const componentPatches: unknown[] = [];
    const instancePatches: unknown[] = [];

    const server = await startMockServer((req, res) => {
      if (
        req.method === "GET" &&
        req.pathname === "/api/plugins/postgres/schemas/postgresql"
      ) {
        sendJson(res, 200, POSTGRES_SCHEMA);
        return;
      }

      if (
        req.method === "GET" &&
        req.pathname === "/api/projects/acme/components"
      ) {
        sendJson(res, 200, [
          {
            name: "orders-db",
            spec: {
              plugin: "postgres",
              type: "postgresql",
              settings: { version: "16", storageGb: 20, replicas: 1 },
            },
            status: { instances: ["production", "staging"] },
          },
        ]);
        return;
      }

      if (
        req.method === "GET" &&
        req.pathname === "/api/projects/acme/environments/production/instances"
      ) {
        sendJson(res, 200, [
          {
            name: "orders-db",
            spec: {
              plugin: "postgres",
              type: "postgresql",
              settings: { replicas: 2 },
            },
            status: { phase: "Running", readyReplicas: 2 },
          },
        ]);
        return;
      }

      if (
        req.method === "POST" &&
        req.pathname === "/api/projects/acme/components"
      ) {
        createdComponents.push(req.jsonBody);
        sendJson(res, 201, req.jsonBody);
        return;
      }

      if (
        req.method === "GET" &&
        req.pathname === "/api/projects/acme/components/orders-db"
      ) {
        sendJson(res, 200, {
          name: "orders-db",
          spec: {
            plugin: "postgres",
            type: "postgresql",
            settings: { version: "16", storageGb: 20, replicas: 1 },
          },
        });
        return;
      }

      if (
        req.method === "GET" &&
        req.pathname ===
          "/api/projects/acme/environments/production/instances/orders-db"
      ) {
        sendJson(res, 200, {
          name: "orders-db",
          spec: {
            plugin: "postgres",
            type: "postgresql",
            settings: { replicas: 2 },
          },
        });
        return;
      }

      if (
        req.method === "PATCH" &&
        req.pathname === "/api/projects/acme/components/orders-db"
      ) {
        componentPatches.push(req.jsonBody);
        sendJson(res, 200, { name: "orders-db", spec: req.jsonBody });
        return;
      }

      if (
        req.method === "PATCH" &&
        req.pathname ===
          "/api/projects/acme/environments/production/instances/orders-db"
      ) {
        instancePatches.push(req.jsonBody);
        sendJson(res, 200, { name: "orders-db", spec: req.jsonBody });
        return;
      }

      sendJson(res, 404, { code: "NOT_FOUND", message: "not found" });
    });

    try {
      seedContext(temp.dir, server.url);

      // 1. Invalid settings rejected locally BEFORE POST /api/projects/acme/components
      const badCreate = createCapturedRuntime({ configDir: temp.dir });
      const badCreateCode = await runCli({
        argv: [
          "component",
          "create",
          "orders-db",
          "--plugin",
          "postgres",
          "--type",
          "postgresql",
          "--settings",
          '{"version":"14","storageGb":5,"extraField":true}',
        ],
        runtime: badCreate.runtime,
      });
      assert.equal(badCreateCode, 1);
      const badErr = badCreate.getStderr();
      assert.match(badErr, /version: must be one of/);
      assert.match(badErr, /storageGb: must be >= 10/);
      assert.match(badErr, /extraField: unknown property is not allowed/);
      assert.equal(createdComponents.length, 0);

      // 2. Valid settings from --settings-file creates component
      const settingsPath = join(temp.dir, "pg-settings.json");
      writeFileSync(
        settingsPath,
        JSON.stringify({
          version: "16",
          storageGb: 50,
          backup: { enabled: true },
        }),
      );
      const okCreate = createCapturedRuntime({ configDir: temp.dir });
      const okCreateCode = await runCli({
        argv: [
          "component",
          "create",
          "orders-db",
          "--plugin",
          "postgres",
          "--type",
          "postgresql",
          "--settings-file",
          settingsPath,
        ],
        runtime: okCreate.runtime,
      });
      assert.equal(okCreateCode, 0, okCreate.getStderr());
      assert.equal(createdComponents.length, 1);
      assert.deepEqual(createdComponents[0], {
        name: "orders-db",
        plugin: "postgres",
        type: "postgresql",
        settings: { version: "16", storageGb: 50, backup: { enabled: true } },
      });

      // 3. `component list` (project & --env)
      const listProj = createCapturedRuntime({ configDir: temp.dir });
      assert.equal(
        await runCli({
          argv: ["component", "list"],
          runtime: listProj.runtime,
        }),
        0,
      );
      assert.match(listProj.getStdout(), /orders-db\s+postgres\/postgresql/);

      const listEnv = createCapturedRuntime({ configDir: temp.dir });
      assert.equal(
        await runCli({
          argv: ["component", "list", "--env", "production"],
          runtime: listEnv.runtime,
        }),
        0,
      );
      assert.match(listEnv.getStdout(), /orders-db\s+Running/);

      // 4. `component config` rejects invalid --set locally before PATCH
      const badConfig = createCapturedRuntime({ configDir: temp.dir });
      const badConfigCode = await runCli({
        argv: ["component", "config", "orders-db", "--set", "replicas=99"],
        runtime: badConfig.runtime,
      });
      assert.equal(badConfigCode, 1);
      assert.match(badConfig.getStderr(), /replicas: must be <= 5/);
      assert.equal(componentPatches.length, 0);

      // 5. `component config` patches Component without --env
      const compConfig = createCapturedRuntime({ configDir: temp.dir });
      const compConfigCode = await runCli({
        argv: [
          "component",
          "config",
          "orders-db",
          "--set",
          "storageGb=100",
          "--set",
          "backup.enabled=true",
        ],
        runtime: compConfig.runtime,
      });
      assert.equal(compConfigCode, 0, compConfig.getStderr());
      assert.equal(componentPatches.length, 1);
      assert.deepEqual(componentPatches[0], {
        settings: {
          version: "16",
          storageGb: 100,
          replicas: 1,
          backup: { enabled: true },
        },
      });

      // 6. `component config --env production` patches Instance
      const envConfig = createCapturedRuntime({ configDir: temp.dir });
      const envConfigCode = await runCli({
        argv: [
          "component",
          "config",
          "orders-db",
          "--env",
          "production",
          "--set",
          "replicas=3",
        ],
        runtime: envConfig.runtime,
      });
      assert.equal(envConfigCode, 0, envConfig.getStderr());
      assert.equal(instancePatches.length, 1);
      assert.deepEqual(instancePatches[0], {
        settings: { replicas: 3 },
      });
    } finally {
      await server.close();
      temp.cleanup();
    }
  });
});

describe("action command", () => {
  it("runs unary JSON actions (table for array of objects, pretty JSON, and inferred plugin)", async () => {
    const temp = createTempConfigDir();
    const actionRequests: { pathname: string; body: unknown }[] = [];

    const server = await startMockServer((req, res) => {
      if (
        req.method === "GET" &&
        req.pathname === "/api/projects/acme/components/orders-db"
      ) {
        sendJson(res, 200, {
          name: "orders-db",
          spec: { plugin: "postgres", type: "postgresql" },
        });
        return;
      }

      if (
        req.method === "POST" &&
        req.pathname ===
          "/api/projects/acme/environments/production/components/orders-db/actions/postgres/list-tables"
      ) {
        actionRequests.push({ pathname: req.pathname, body: req.jsonBody });
        sendJson(res, 200, [
          { table: "orders", rows: 1420 },
          { table: "customers", rows: 310 },
        ]);
        return;
      }

      if (
        req.method === "POST" &&
        req.pathname ===
          "/api/projects/acme/environments/production/components/orders-db/actions/postgres/backup"
      ) {
        actionRequests.push({ pathname: req.pathname, body: req.jsonBody });
        sendJson(res, 200, {
          backupId: "bk-001",
          status: "completed",
        });
        return;
      }

      sendJson(res, 404, { code: "NOT_FOUND", message: "not found" });
    });

    try {
      seedContext(temp.dir, server.url);

      // 1. Explicit <plugin>/<action> returning array of objects -> formatted table
      const tableRun = createCapturedRuntime({ configDir: temp.dir });
      const tableCode = await runCli({
        argv: ["action", "orders-db", "postgres/list-tables"],
        runtime: tableRun.runtime,
      });
      assert.equal(tableCode, 0, tableRun.getStderr());
      assert.match(tableRun.getStdout(), /TABLE\s+ROWS/);
      assert.match(tableRun.getStdout(), /orders\s+1420/);
      assert.match(tableRun.getStdout(), /customers\s+310/);

      // 2. Omitting <plugin>/ infers plugin from component + passes --input JSON
      const inferredRun = createCapturedRuntime({ configDir: temp.dir });
      const inferredCode = await runCli({
        argv: [
          "action",
          "orders-db",
          "backup",
          "--input",
          '{"compression":"gzip"}',
        ],
        runtime: inferredRun.runtime,
      });
      assert.equal(inferredCode, 0, inferredRun.getStderr());
      const parsed: unknown = JSON.parse(inferredRun.getStdout());
      assert.ok(isRecord(parsed));
      assert.equal(parsed["backupId"], "bk-001");
      assert.deepEqual(actionRequests[1]?.body, { compression: "gzip" });
    } finally {
      await server.close();
      temp.cleanup();
    }
  });

  it("streams live SSE events in real time until stream ends", async () => {
    const temp = createTempConfigDir();
    const server = await startMockServer(async (req, res) => {
      if (
        req.method === "POST" &&
        req.pathname ===
          "/api/projects/acme/environments/production/components/orders-db/actions/postgres/tail-logs"
      ) {
        res.statusCode = 200;
        res.setHeader("Content-Type", "text/event-stream");
        res.setHeader("Cache-Control", "no-cache");
        res.flushHeaders();

        res.write(": ping\n\n");
        res.write('data: {"data":{"line":"starting backup"}}\n\n');
        await new Promise((r) => setTimeout(r, 15));
        res.write('event: progress\ndata: {"message":"50% complete"}\n\n');
        await new Promise((r) => setTimeout(r, 15));
        res.write('data: {"line":"backup finished"}\n\n');
        res.end();
        return;
      }

      if (
        req.method === "POST" &&
        req.pathname ===
          "/api/projects/acme/environments/production/components/orders-db/actions/postgres/fail-stream"
      ) {
        res.statusCode = 200;
        res.setHeader("Content-Type", "text/event-stream");
        res.flushHeaders();
        res.write(
          'event: error\ndata: {"error":{"code":"PLUGIN_UNAVAILABLE","message":"plugin postgres is temporarily unavailable"}}\n\n',
        );
        res.end();
        return;
      }

      sendJson(res, 404, { code: "NOT_FOUND", message: "not found" });
    });

    try {
      seedContext(temp.dir, server.url);

      const receivedChunks: string[] = [];
      const streamRun = createCapturedRuntime({ configDir: temp.dir });
      const origStdout = streamRun.runtime.stdout;
      streamRun.runtime.stdout = {
        write(chunk: string) {
          receivedChunks.push(chunk);
          origStdout?.write(chunk);
        },
      };

      const code = await runCli({
        argv: ["action", "orders-db", "postgres/tail-logs"],
        runtime: streamRun.runtime,
      });
      assert.equal(code, 0, streamRun.getStderr());
      assert.deepEqual(receivedChunks, [
        "starting backup\n",
        "[progress] 50% complete\n",
        "backup finished\n",
      ]);

      // Also verify --json NDJSON streaming output
      const jsonStreamRun = createCapturedRuntime({ configDir: temp.dir });
      const jsonCode = await runCli({
        argv: ["action", "orders-db", "postgres/tail-logs", "--json"],
        runtime: jsonStreamRun.runtime,
      });
      assert.equal(jsonCode, 0, jsonStreamRun.getStderr());
      const lines = jsonStreamRun
        .getStdout()
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      assert.deepEqual(lines, [
        { data: { line: "starting backup" } },
        { event: "progress", data: { message: "50% complete" } },
        { line: "backup finished" },
      ]);

      // Verify SSE error event writes error to stderr and exits non-zero
      const errStreamRun = createCapturedRuntime({ configDir: temp.dir });
      const errCode = await runCli({
        argv: ["action", "orders-db", "postgres/fail-stream"],
        runtime: errStreamRun.runtime,
      });
      assert.equal(errCode, 1);
      assert.match(errStreamRun.getStderr(), /PLUGIN_UNAVAILABLE/);
    } finally {
      await server.close();
      temp.cleanup();
    }
  });
});
