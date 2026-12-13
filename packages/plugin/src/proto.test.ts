import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { file_moonrake_plugin_v1_plugin } from "../dist/proto.js";

describe("generated plugin proto descriptor", () => {
  it("embeds the apps/server go_package option without stale apps/backend paths", () => {
    const goPackage = file_moonrake_plugin_v1_plugin.proto.options?.goPackage;
    assert.equal(
      goPackage,
      "github.com/moonrakeproject/moonrake/apps/server/pkg/pluginv1;pluginv1",
    );
    assert.equal(goPackage?.includes("apps/backend"), false);
  });
});
