import assert from "node:assert/strict";
import test from "node:test";
import { preferences, type StorageLike } from "../src/lib/preferences-store.ts";

function createMemoryStorage(): StorageLike {
  const data = new Map<string, string>();
  return {
    getItem(key: string) {
      return data.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      data.set(key, value);
    },
  };
}

test("preferences isolate hide state per user under moonrake.prefs.<user>", () => {
  const storage = createMemoryStorage();

  preferences.togglePanel({
    user: "alice",
    plugin: "postgres",
    panelId: "query-console",
    storage,
  });
  preferences.toggleComponentType({
    user: "alice",
    plugin: "redis",
    componentType: "cache",
    storage,
  });

  preferences.togglePanel({
    user: "bob",
    plugin: "minio",
    panelId: "buckets",
    storage,
  });

  assert.equal(preferences.storageKey("alice"), "moonrake.prefs.alice");
  assert.deepEqual(preferences.load({ user: "alice", storage }), {
    hiddenPanels: ["postgres/query-console"],
    hiddenComponentTypes: ["redis/cache"],
  });
  assert.deepEqual(preferences.load({ user: "bob", storage }), {
    hiddenPanels: ["minio/buckets"],
    hiddenComponentTypes: [],
  });
});

test("preferences toggle off, reset panels, reset component types, and reset all", () => {
  const storage = createMemoryStorage();

  preferences.togglePanel({
    user: "viewer",
    plugin: "postgres",
    panelId: "tables",
    storage,
  });
  preferences.togglePanel({
    user: "viewer",
    plugin: "postgres",
    panelId: "backups",
    storage,
  });
  preferences.toggleComponentType({
    user: "viewer",
    plugin: "postgres",
    componentType: "postgres",
    storage,
  });

  // Toggle backups back to visible
  preferences.togglePanel({
    user: "viewer",
    plugin: "postgres",
    panelId: "backups",
    storage,
  });
  assert.deepEqual(preferences.load({ user: "viewer", storage }), {
    hiddenPanels: ["postgres/tables"],
    hiddenComponentTypes: ["postgres/postgres"],
  });

  // Reset panels only
  preferences.resetPanels({ user: "viewer", storage });
  assert.deepEqual(preferences.load({ user: "viewer", storage }), {
    hiddenPanels: [],
    hiddenComponentTypes: ["postgres/postgres"],
  });

  // Reset component types only
  preferences.resetComponentTypes({ user: "viewer", storage });
  assert.deepEqual(preferences.load({ user: "viewer", storage }), {
    hiddenPanels: [],
    hiddenComponentTypes: [],
  });
});

test("preferences recover gracefully from corrupt localStorage payloads", () => {
  const storage = createMemoryStorage();
  storage.setItem(preferences.storageKey("alice"), "{not-valid-json");

  assert.deepEqual(preferences.load({ user: "alice", storage }), {
    hiddenPanels: [],
    hiddenComponentTypes: [],
  });
});
