import assert from "node:assert/strict";
import test from "node:test";
import { envVarEditor } from "../src/components/component/drawer/env-var-editor.ts";

test("resolveEffectiveRefComponent returns empty string when otherComponents is empty", () => {
  assert.equal(
    envVarEditor.resolveEffectiveRefComponent({
      refComponent: "",
      otherComponents: [],
    }),
    "",
  );
  assert.equal(
    envVarEditor.resolveEffectiveRefComponent({
      refComponent: "db",
      otherComponents: [],
    }),
    "",
  );
});

test("resolveEffectiveRefComponent falls back to first component after async load", () => {
  const initial = envVarEditor.resolveEffectiveRefComponent({
    refComponent: "",
    otherComponents: [],
  });
  assert.equal(initial, "");

  const afterLoad = envVarEditor.resolveEffectiveRefComponent({
    refComponent: initial,
    otherComponents: [{ name: "db" }, { name: "cache" }],
  });
  assert.equal(afterLoad, "db");
});

test("resolveEffectiveRefComponent falls back to first available when selected component is removed", () => {
  const effective = envVarEditor.resolveEffectiveRefComponent({
    refComponent: "db",
    otherComponents: [{ name: "cache" }, { name: "queue" }],
  });
  assert.equal(effective, "cache");
});

test("resolveEffectiveRefComponent preserves a still-valid selection", () => {
  const effective = envVarEditor.resolveEffectiveRefComponent({
    refComponent: "cache",
    otherComponents: [{ name: "db" }, { name: "cache" }, { name: "queue" }],
  });
  assert.equal(effective, "cache");
});
