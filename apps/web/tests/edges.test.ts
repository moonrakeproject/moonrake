import assert from "node:assert/strict";
import test from "node:test";
import type { Component, Instance } from "../src/lib/api/types.ts";
import { canvasEdges } from "../src/lib/canvas/edges.ts";

function makeComponent(
  name: string,
  spec: Partial<Component["spec"]> = {},
): Component {
  return {
    name,
    createdAt: "2026-01-01T00:00:00Z",
    spec,
    status: {},
  };
}

function makeInstance(
  name: string,
  spec: Partial<Instance["spec"]> = {},
): Instance {
  return {
    name,
    namespace: "proj-prod",
    createdAt: "2026-01-01T00:00:00Z",
    spec: { component: name, ...spec },
    status: {},
  };
}

test("extractVarRefsFromString parses single and multiple ${{ component.OUTPUT }} tokens", () => {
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

test("deriveComponentEdges combines componentRef env vars and nested settings varRefs", () => {
  const apiComp = makeComponent("api", {
    plugin: "app",
    componentType: "web",
    env: [
      {
        name: "AUTH_URL",
        valueFrom: { componentRef: { name: "auth", output: "internalUrl" } },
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

  const workerComp = makeComponent("worker", {
    plugin: "app",
    componentType: "worker",
    settings: {
      broker: "amqp://static",
    },
  });

  const instancesByName = new Map<string, Instance>([
    [
      "worker",
      makeInstance("worker", {
        settings: {
          overrideDb: "${{ postgres.DATABASE_URL }}",
        },
      }),
    ],
  ]);

  const result = canvasEdges.deriveComponentEdges({
    components: [apiComp, workerComp],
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

test("deriveComponentEdges deduplicates duplicate edges and ignores self-references", () => {
  const comp = makeComponent("web", {
    env: [
      {
        name: "DB_HOST",
        valueFrom: { componentRef: { name: "db", output: "host" } },
      },
      {
        name: "SELF_HOST",
        valueFrom: { componentRef: { name: "web", output: "host" } },
      },
    ],
    settings: {
      url: "${{ db.URL }}",
      self: "${{ web.URL }}",
    },
  });

  const result = canvasEdges.deriveComponentEdges({
    components: [comp],
    instancesByName: new Map(),
  });

  assert.deepEqual(result.links, [
    { id: "web->db", source: "web", target: "db" },
  ]);
});
