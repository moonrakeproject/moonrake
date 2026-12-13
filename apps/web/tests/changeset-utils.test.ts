import assert from "node:assert/strict";
import test from "node:test";
import { changesetUtils } from "../src/components/changeset/utils.ts";
import type { Instance, StagedChange } from "../src/lib/api/types.ts";

function makeInstance(spec: Partial<Instance["spec"]> = {}): Instance {
  return {
    name: "api",
    namespace: "proj-prod",
    createdAt: "2026-01-01T00:00:00Z",
    spec: {
      component: "api",
      ...spec,
    },
    status: {},
  };
}

function makeInstanceChange(patch: Record<string, unknown>): StagedChange {
  return {
    kind: "instance",
    name: "api",
    operation: "update",
    patch,
  };
}

test("resolveSecretStageOp returns create for a brand-new secret", () => {
  const op = changesetUtils.resolveSecretStageOp({
    name: "app-sec",
    liveSecretNames: new Set(["other-sec"]),
    changes: [],
  });
  assert.equal(op, "create");
});

test("resolveSecretStageOp returns update when secret already has a staged create", () => {
  const changes: StagedChange[] = [
    {
      kind: "secret",
      name: "app-sec",
      operation: "create",
      patch: { keys: ["DB_PASS"] },
    },
  ];
  const op = changesetUtils.resolveSecretStageOp({
    name: "app-sec",
    liveSecretNames: new Set(),
    changes,
  });
  assert.equal(op, "update");
});

test("resolveSecretStageOp returns update for a live secret regardless of staged state", () => {
  const liveSecretNames = new Set(["existing-sec"]);

  assert.equal(
    changesetUtils.resolveSecretStageOp({
      name: "existing-sec",
      liveSecretNames,
      changes: [],
    }),
    "update",
  );

  assert.equal(
    changesetUtils.resolveSecretStageOp({
      name: "existing-sec",
      liveSecretNames,
      changes: [
        {
          kind: "secret",
          name: "existing-sec",
          operation: "update",
          patch: { keys: ["A"] },
        },
      ],
    }),
    "update",
  );

  assert.equal(
    changesetUtils.resolveSecretStageOp({
      name: "existing-sec",
      liveSecretNames,
      changes: [
        {
          kind: "secret",
          name: "existing-sec",
          operation: "delete",
        },
      ],
    }),
    "update",
  );
});

test("resolveSecretStageOp returns create when non-live secret is staged for delete", () => {
  const op = changesetUtils.resolveSecretStageOp({
    name: "gone-sec",
    liveSecretNames: new Set(),
    changes: [
      {
        kind: "secret",
        name: "gone-sec",
        operation: "delete",
      },
    ],
  });
  assert.equal(op, "create");
});

test("resolveSecretStageOp ignores staged creates of other kinds or names", () => {
  const changes: StagedChange[] = [
    {
      kind: "component",
      name: "app-sec",
      operation: "create",
      patch: {},
    },
    {
      kind: "secret",
      name: "other-sec",
      operation: "create",
      patch: { keys: ["FOO"] },
    },
  ];
  const op = changesetUtils.resolveSecretStageOp({
    name: "app-sec",
    liveSecretNames: new Set(),
    changes,
  });
  assert.equal(op, "create");
});

test("buildDiffRows renders clearResources for instance with cpu and memory", () => {
  const rows = changesetUtils.buildDiffRows({
    change: makeInstanceChange({ clearResources: true }),
    liveInstance: makeInstance({
      resources: { cpu: "500m", memory: "512Mi" },
    }),
  });

  assert.deepEqual(rows, [
    {
      field: "resources",
      before: "cpu 500m, mem 512Mi",
      after: "(inherit)",
    },
  ]);
});

test("buildDiffRows renders clearResources when only cpu or only memory is set", () => {
  assert.deepEqual(
    changesetUtils.buildDiffRows({
      change: makeInstanceChange({ clearResources: true }),
      liveInstance: makeInstance({ resources: { cpu: "250m" } }),
    }),
    [{ field: "resources", before: "cpu 250m", after: "(inherit)" }],
  );

  assert.deepEqual(
    changesetUtils.buildDiffRows({
      change: makeInstanceChange({ clearResources: true }),
      liveInstance: makeInstance({ resources: { memory: "1Gi" } }),
    }),
    [{ field: "resources", before: "mem 1Gi", after: "(inherit)" }],
  );
});

test("buildDiffRows omits clearResources row when live instance has no resources even if resources is also in patch", () => {
  const rows = changesetUtils.buildDiffRows({
    change: makeInstanceChange({
      clearResources: true,
      resources: { cpu: "1", memory: "1Gi" },
    }),
    liveInstance: makeInstance(),
  });

  assert.deepEqual(rows, []);
});

test("buildDiffRows renders instance resources additions, modifications, and partial clears", () => {
  assert.deepEqual(
    changesetUtils.buildDiffRows({
      change: makeInstanceChange({
        resources: { cpu: "500m", memory: "256Mi" },
      }),
      liveInstance: makeInstance(),
    }),
    [
      { field: "resources.cpu", before: "(inherit)", after: "500m" },
      { field: "resources.memory", before: "(inherit)", after: "256Mi" },
    ],
  );

  assert.deepEqual(
    changesetUtils.buildDiffRows({
      change: makeInstanceChange({
        resources: { cpu: "1", memory: "256Mi" },
      }),
      liveInstance: makeInstance({
        resources: { cpu: "500m", memory: "256Mi" },
      }),
    }),
    [{ field: "resources.cpu", before: "500m", after: "1" }],
  );

  assert.deepEqual(
    changesetUtils.buildDiffRows({
      change: makeInstanceChange({
        resources: { cpu: "500m" },
      }),
      liveInstance: makeInstance({
        resources: { cpu: "500m", memory: "256Mi" },
      }),
    }),
    [{ field: "resources.memory", before: "256Mi", after: "(inherit)" }],
  );
});

test("buildDiffRows omits unchanged instance resources", () => {
  const rows = changesetUtils.buildDiffRows({
    change: makeInstanceChange({
      resources: { cpu: "500m", memory: "256Mi" },
    }),
    liveInstance: makeInstance({
      resources: { cpu: "500m", memory: "256Mi" },
    }),
  });

  assert.deepEqual(rows, []);
});

test("buildDiffRows renders clearSettings for instance with live settings", () => {
  const rows = changesetUtils.buildDiffRows({
    change: makeInstanceChange({ clearSettings: true }),
    liveInstance: makeInstance({
      settings: { tier: "pro", maxConnections: 100 },
    }),
  });

  assert.deepEqual(rows, [
    { field: "settings.maxConnections", before: "100", after: "(removed)" },
    { field: "settings.tier", before: "pro", after: "(removed)" },
  ]);
});

test("buildDiffRows gives clearSettings precedence over settings when both are present", () => {
  assert.deepEqual(
    changesetUtils.buildDiffRows({
      change: makeInstanceChange({
        clearSettings: true,
        settings: { tier: "enterprise" },
      }),
      liveInstance: makeInstance({
        settings: { tier: "pro" },
      }),
    }),
    [{ field: "settings.tier", before: "pro", after: "(removed)" }],
  );

  assert.deepEqual(
    changesetUtils.buildDiffRows({
      change: makeInstanceChange({
        clearSettings: true,
        settings: { tier: "enterprise" },
      }),
      liveInstance: makeInstance(),
    }),
    [],
  );
});

test("buildDiffRows renders settings updates when clearSettings is false or omitted", () => {
  const rows = changesetUtils.buildDiffRows({
    change: makeInstanceChange({
      clearSettings: false,
      settings: { tier: "enterprise", region: "us-east-1" },
    }),
    liveInstance: makeInstance({
      settings: { tier: "pro", legacy: true },
    }),
  });

  assert.deepEqual(rows, [
    { field: "settings.legacy", before: "true", after: "(removed)" },
    { field: "settings.region", before: undefined, after: "us-east-1" },
    { field: "settings.tier", before: "pro", after: "enterprise" },
  ]);
});
