import assert from "node:assert/strict";
import test from "node:test";
import type { Plugin, PluginInspectResponse } from "../src/lib/api/types.ts";
import { pluginPayload } from "../src/pages/plugins/plugin-payload.ts";

function makePlugin(overrides: Partial<Plugin> = {}): Plugin {
  return {
    name: "postgres",
    ref: "ghcr.io/moonrakeproject/plugin-postgres:1.0.0",
    scope: { type: "Cluster" },
    enabled: true,
    approvedCapabilities: ["component:read"],
    approvedRuntimePermissions: {
      kubernetes: ["postgresql.cnpg.io/v1/Cluster"],
    },
    status: {
      phase: "Ready",
      version: "1.0.0",
    },
    ...overrides,
  };
}

function makeInspectResult(
  overrides: Partial<PluginInspectResponse> = {},
): PluginInspectResponse {
  return {
    name: "postgres",
    displayName: "PostgreSQL",
    version: "2.0.0",
    resolvedDigest: "sha256:abcdef1234567890",
    pluginApiVersion: "1.0",
    compatible: true,
    declaredCapabilities: [],
    ...overrides,
  };
}

test("buildUpdateArgs sends empty approvedRuntimePermissions when new version declares none", () => {
  const existingPlugin = makePlugin();
  const inspectResult = makeInspectResult({
    declaredRuntimePermissions: undefined,
  });

  const args = pluginPayload.buildUpdateArgs({
    existingPlugin,
    ref: "  ghcr.io/moonrakeproject/plugin-postgres:2.0.0  ",
    pullSecretName: "",
    scope: { type: "Cluster" },
    inspectResult,
  });

  const { name, ...body } = args;
  assert.equal(name, "postgres");
  assert.equal(body.ref, "ghcr.io/moonrakeproject/plugin-postgres:2.0.0");
  assert.deepEqual(body.approvedRuntimePermissions, {});

  const serialized: unknown = JSON.parse(JSON.stringify(body));
  assert.ok(typeof serialized === "object" && serialized !== null);
  assert.deepEqual(Reflect.get(serialized, "approvedRuntimePermissions"), {});
});

test("buildUpdateArgs sends empty approvedRuntimePermissions when declaredRuntimePermissions is empty object", () => {
  const args = pluginPayload.buildUpdateArgs({
    existingPlugin: makePlugin(),
    ref: "ghcr.io/moonrakeproject/plugin-postgres:2.0.0",
    pullSecretName: "",
    scope: { type: "Cluster" },
    inspectResult: makeInspectResult({
      declaredRuntimePermissions: {},
    }),
  });

  assert.deepEqual(args.approvedRuntimePermissions, {});
});

test("buildUpdateArgs preserves declared runtime permissions and pull secret clearing", () => {
  const args = pluginPayload.buildUpdateArgs({
    existingPlugin: makePlugin({ pullSecretRef: { name: "old-secret" } }),
    ref: "ghcr.io/moonrakeproject/plugin-postgres:2.0.0",
    pullSecretName: "   ",
    scope: { type: "Projects", projects: ["acme"] },
    inspectResult: makeInspectResult({
      declaredCapabilities: ["component:read"],
      declaredRuntimePermissions: {
        kubernetes: ["postgresql.cnpg.io/v1/Pooler"],
      },
    }),
  });

  assert.equal(args.clearPullSecret, true);
  assert.equal(args.pullSecretRef, undefined);
  assert.deepEqual(args.scope, { type: "Projects", projects: ["acme"] });
  assert.deepEqual(args.approvedCapabilities, ["component:read"]);
  assert.deepEqual(args.approvedRuntimePermissions, {
    kubernetes: ["postgresql.cnpg.io/v1/Pooler"],
  });
});

test("buildInstallArgs omits approvedRuntimePermissions when empty and includes when non-empty", () => {
  const withoutRuntimePerms = pluginPayload.buildInstallArgs({
    ref: "ghcr.io/moonrakeproject/plugin-postgres:1.0.0",
    pullSecretName: "ghcr-creds",
    scope: { type: "Cluster" },
    inspectResult: makeInspectResult({
      declaredCapabilities: ["component:read"],
      declaredRuntimePermissions: undefined,
    }),
  });

  assert.equal("approvedRuntimePermissions" in withoutRuntimePerms, false);
  assert.deepEqual(withoutRuntimePerms.pullSecretRef, { name: "ghcr-creds" });

  const withRuntimePerms = pluginPayload.buildInstallArgs({
    ref: "ghcr.io/moonrakeproject/plugin-postgres:1.0.0",
    pullSecretName: "",
    scope: { type: "Cluster" },
    inspectResult: makeInspectResult({
      declaredRuntimePermissions: {
        kubernetes: ["postgresql.cnpg.io/v1/Cluster"],
      },
    }),
  });

  assert.deepEqual(withRuntimePerms.approvedRuntimePermissions, {
    kubernetes: ["postgresql.cnpg.io/v1/Cluster"],
  });
});
