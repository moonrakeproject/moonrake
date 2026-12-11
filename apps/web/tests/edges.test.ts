import assert from "node:assert/strict";
import test from "node:test";
import type { Service, ServiceInstance } from "../src/lib/api/types.ts";
import { canvasEdges } from "../src/lib/canvas/edges.ts";

function makeService(
  name: string,
  spec: Partial<Service["spec"]> = {},
): Service {
  return {
    name,
    createdAt: "2026-01-01T00:00:00Z",
    spec,
    status: {},
  };
}

function makeInstance(
  name: string,
  spec: Partial<ServiceInstance["spec"]> = {},
): ServiceInstance {
  return {
    name,
    namespace: "proj-prod",
    createdAt: "2026-01-01T00:00:00Z",
    spec: { service: name, ...spec },
    status: {},
  };
}

test("extractVarRefsFromString parses single and multiple ${{ service.OUTPUT }} tokens", () => {
  assert.deepEqual(
    canvasEdges.extractVarRefsFromString("${{ postgres.DATABASE_URL }}"),
    ["postgres"],
  );
  assert.deepEqual(
    canvasEdges.extractVarRefsFromString(
      "postgres://${{ primary-db.USER }}:${{ primary-db.PASSWORD }}@${{ cache-1.HOST }}/app",
    ),
    ["primary-db", "primary-db", "cache-1"],
  );
  assert.deepEqual(canvasEdges.extractVarRefsFromString("plain-string"), []);
});

test("deriveServiceEdges combines serviceRef env vars and nested settings varRefs", () => {
  const apiSvc = makeService("api", {
    plugin: "app",
    serviceType: "web",
    env: [
      {
        name: "AUTH_URL",
        valueFrom: { serviceRef: { name: "auth", output: "internalUrl" } },
      },
      {
        name: "CACHE_HOST",
        value: "${{ redis.HOST }}",
      },
    ],
    settings: {
      databaseUrl: "${{ postgres.CONNECTION_URI }}",
      extra: [
        "prefix-${{ queue.ENDPOINT }}",
        { nested: { replica: "${{ postgres.READ_HOST }}" } },
      ],
      selfRef: "${{ api.URL }}",
    },
  });

  const workerSvc = makeService("worker", {
    plugin: "app",
    serviceType: "worker",
    settings: {
      broker: "amqp://static",
    },
  });

  const instancesByName = new Map<string, ServiceInstance>([
    [
      "worker",
      makeInstance("worker", {
        settings: {
          overrideDb: "${{ postgres.DATABASE_URL }}",
        },
      }),
    ],
  ]);

  const result = canvasEdges.deriveServiceEdges({
    services: [apiSvc, workerSvc],
    instancesByName,
  });

  const ids = result.links.map((l) => l.id).sort();
  assert.deepEqual(ids, [
    "api->auth",
    "api->postgres",
    "api->queue",
    "api->redis",
    "worker->postgres",
  ]);
  assert.equal(result.connectedSources.has("api"), true);
  assert.equal(result.connectedSources.has("worker"), true);
  assert.equal(result.connectedTargets.has("postgres"), true);
  assert.equal(result.connectedTargets.has("api"), false);
});

test("deriveServiceEdges deduplicates duplicate edges and ignores self-references", () => {
  const svc = makeService("web", {
    env: [
      {
        name: "DB_HOST",
        valueFrom: { serviceRef: { name: "db", output: "host" } },
      },
      {
        name: "SELF_HOST",
        valueFrom: { serviceRef: { name: "web", output: "host" } },
      },
    ],
    settings: {
      url: "${{ db.URL }}",
      self: "${{ web.URL }}",
    },
  });

  const result = canvasEdges.deriveServiceEdges({
    services: [svc],
    instancesByName: new Map(),
  });

  assert.deepEqual(result.links, [{ id: "web->db", source: "web", target: "db" }]);
});
