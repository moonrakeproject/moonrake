import assert from "node:assert/strict";
import test from "node:test";
import { drawerKeys } from "../src/components/component/drawer/keys.ts";

test("drawerKeys.settingsTab includes component name, observedGeneration, and stagedVersionKey", () => {
  const key = drawerKeys.settingsTab({
    component: { name: "api", status: { observedGeneration: 3 } },
    stagedVersionKey: "2026-01-01::null:null",
  });

  assert.equal(key, "api-3-2026-01-01::null:null");
});

test("drawerKeys.settingsTab defaults missing observedGeneration to 0", () => {
  const missingGeneration = drawerKeys.settingsTab({
    component: { name: "api", status: {} },
    stagedVersionKey: "staged-1",
  });
  const missingStatus = drawerKeys.settingsTab({
    component: { name: "api" },
    stagedVersionKey: "staged-1",
  });

  assert.equal(missingGeneration, "api-0-staged-1");
  assert.equal(missingStatus, "api-0-staged-1");
});

test("drawerKeys.settingsTab changes when observedGeneration increments", () => {
  const beforeDeploy = drawerKeys.settingsTab({
    component: { name: "api", status: { observedGeneration: 1 } },
    stagedVersionKey: ":::null:null",
  });
  const afterDeploy = drawerKeys.settingsTab({
    component: { name: "api", status: { observedGeneration: 2 } },
    stagedVersionKey: ":::null:null",
  });

  assert.notEqual(beforeDeploy, afterDeploy);
});

test("drawerKeys.settingsTab changes when component name changes", () => {
  const first = drawerKeys.settingsTab({
    component: { name: "api", status: { observedGeneration: 2 } },
    stagedVersionKey: ":::null:null",
  });
  const second = drawerKeys.settingsTab({
    component: { name: "worker", status: { observedGeneration: 2 } },
    stagedVersionKey: ":::null:null",
  });

  assert.notEqual(first, second);
});

test("drawerKeys.settingsTab changes when stagedVersionKey changes", () => {
  const clean = drawerKeys.settingsTab({
    component: { name: "api", status: { observedGeneration: 2 } },
    stagedVersionKey: ":::null:null",
  });
  const staged = drawerKeys.settingsTab({
    component: { name: "api", status: { observedGeneration: 2 } },
    stagedVersionKey: '2026-01-01T00:00:00Z::{"replicas":3}:null',
  });

  assert.notEqual(clean, staged);
});
