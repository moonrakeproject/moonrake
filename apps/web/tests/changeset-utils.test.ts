import assert from "node:assert/strict";
import test from "node:test";
import { changesetUtils } from "../src/components/changeset/utils.ts";
import type { StagedChange } from "../src/lib/api/types.ts";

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
