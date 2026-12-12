import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ActionValidationError, PluginError } from "@moonrake/plugin";
import { testPlugin } from "@moonrake/plugin/test";
import { plugin } from "./plugin.ts";

describe("@moonrake/plugin-keycloak", () => {
  const t = testPlugin(plugin);

  it("validates manifest, databaseUrl metadata, templates, outputs, and panels", () => {
    const manifest = t.validate();
    assert.equal(manifest.name, "keycloak");
    assert.equal(manifest.capabilities, undefined);
    assert.deepEqual(
      manifest.panels.map((p) => p.id),
      ["admin"],
    );

    const dbProp =
      manifest.componentTypes[0]?.settingsSchema.properties["databaseUrl"];
    assert.equal(dbProp?.writeOnly, true);
    assert.equal(dbProp?.["x-moonrake"]?.varRef, true);
  });

  it("renders start-dev mode when databaseUrl is empty and optimized Postgres + hostname route when configured", () => {
    const dev = t.component("keycloak");
    assert.equal(dev.workload.image, "quay.io/keycloak/keycloak:26.1");
    assert.deepEqual(dev.workload.args, ["start-dev"]);
    assert.equal(dev.workload.env["KC_BOOTSTRAP_ADMIN_USERNAME"], "admin");
    assert.equal(dev.secrets["adminPassword"]?.length, 32);
    assert.equal(
      dev.workload.env["KC_BOOTSTRAP_ADMIN_PASSWORD"],
      dev.secrets["adminPassword"],
    );
    assert.equal(dev.workload.env["KC_DB"], undefined);
    assert.equal(dev.workload.env["KC_DB_URL"], undefined);
    assert.equal(dev.workload.env["KC_DB_USERNAME"], undefined);
    assert.equal(dev.workload.env["KC_DB_PASSWORD"], undefined);
    assert.equal(dev.workload.env["KC_HOSTNAME"], undefined);
    assert.equal(dev.workload.route, undefined);
    assert.equal(dev.outputs.KEYCLOAK_URL, dev.outputs.KEYCLOAK_INTERNAL_URL);

    const prod = t.component("keycloak", {
      databaseUrl:
        "postgresql://kc_user:s3cr%40t@db.internal:5432/keycloak?sslmode=require",
      hostname: "auth.example.com",
      adminUser: "kc-admin",
      replicas: 2,
    });
    assert.deepEqual(prod.workload.args, ["start", "--optimized"]);
    assert.equal(prod.workload.replicas, 2);
    assert.equal(prod.workload.env["KC_DB"], "postgres");
    assert.equal(
      prod.workload.env["KC_DB_URL"],
      "jdbc:postgresql://db.internal:5432/keycloak?sslmode=require",
    );
    assert.equal(prod.workload.env["KC_DB_USERNAME"], "kc_user");
    assert.equal(prod.workload.env["KC_DB_PASSWORD"], "s3cr@t");
    assert.equal(prod.workload.env["KC_HOSTNAME"], "auth.example.com");
    assert.deepEqual(prod.workload.route, {
      host: "auth.example.com",
      port: 8080,
      pathPrefix: "",
      url: "http://auth.example.com",
    });
    assert.equal(prod.outputs.KEYCLOAK_URL, "http://auth.example.com");
    assert.equal(prod.outputs.KEYCLOAK_ADMIN_USER, "kc-admin");
  });

  it("enforces role-based panel visibility and RBAC action permissions", async () => {
    const instance = t.component("keycloak");

    const viewer = instance.with({ role: "viewer" });
    assert.deepEqual(viewer.visiblePanels(), ["admin"]);
    await assert.rejects(
      () => viewer.actions.realms.create({ realm: "demo" }),
      (err: unknown) => err instanceof PluginError && err.code === "FORBIDDEN",
    );
    await assert.rejects(
      () => viewer.actions.users.create({ realm: "master", username: "ada" }),
      (err: unknown) => err instanceof PluginError && err.code === "FORBIDDEN",
    );
    await assert.rejects(
      () => viewer.actions.clients.del({ realm: "master", id: "client-1" }),
      (err: unknown) => err instanceof PluginError && err.code === "FORBIDDEN",
    );

    const none = instance.with({ role: "none" });
    assert.deepEqual(none.visiblePanels(), []);
    await assert.rejects(
      () => none.actions.realms.list(),
      (err: unknown) => err instanceof PluginError && err.code === "FORBIDDEN",
    );

    assert.deepEqual(
      instance.with({ allow: ["realms.list"] }).visiblePanels(),
      ["admin"],
    );
    assert.deepEqual(
      instance.with({ allow: ["users.list"] }).visiblePanels(),
      [],
    );
  });

  it("validates action inputs and rejects missing required outputs", async () => {
    const instance = t.component("keycloak");

    await assert.rejects(
      () => instance.actions.realms.create({ realm: "bad realm!" }),
      (err: unknown) =>
        err instanceof ActionValidationError && err.phase === "input",
    );

    await assert.rejects(
      () => instance.actions.users.list({ realm: "master", max: 1000 }),
      (err: unknown) =>
        err instanceof ActionValidationError && err.phase === "input",
    );

    await assert.rejects(
      () => instance.actions.users.create({ realm: "master", username: "" }),
      (err: unknown) =>
        err instanceof ActionValidationError && err.phase === "input",
    );

    await assert.rejects(
      () => instance.actions.clients.del({ realm: "master", id: "" }),
      (err: unknown) =>
        err instanceof ActionValidationError && err.phase === "input",
    );

    const missingUrl = instance.with({
      outputs: { KEYCLOAK_INTERNAL_URL: "" },
    });
    await assert.rejects(
      () => missingUrl.actions.realms.list(),
      (err: unknown) =>
        err instanceof PluginError && err.code === "PRECONDITION_FAILED",
    );

    const missingCreds = instance.with({
      outputs: { KEYCLOAK_ADMIN_USER: "", KEYCLOAK_ADMIN_PASSWORD: "" },
    });
    await assert.rejects(
      () => missingCreds.actions.users.list({ realm: "master" }),
      (err: unknown) =>
        err instanceof PluginError && err.code === "PRECONDITION_FAILED",
    );
  });
});
