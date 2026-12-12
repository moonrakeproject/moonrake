import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ActionValidationError, PluginError } from "@moonrake/plugin";
import { testPlugin } from "@moonrake/plugin/test";
import plugin from "../plugin.ts";

describe("@moonrake/plugins (keycloak)", () => {
  const t = testPlugin(plugin);

  it("exposes keycloak panels, actions, and databaseUrl metadata in the unified manifest", () => {
    const manifest = t.validate();
    assert.equal(manifest.name, "moonrake");
    assert.deepEqual(
      manifest.panels
        .filter((p) => p.componentTypes.includes("keycloak"))
        .map((p) => p.id),
      ["admin"],
    );
    assert.deepEqual(
      manifest.actions
        .filter((a) => a.id.startsWith("keycloak-"))
        .map((a) => a.id),
      [
        "keycloak-realms-list",
        "keycloak-realms-create",
        "keycloak-users-list",
        "keycloak-users-create",
        "keycloak-users-del",
        "keycloak-clients-list",
        "keycloak-clients-create",
        "keycloak-clients-del",
      ],
    );

    const keycloakComponent = manifest.componentTypes.find(
      (c) => c.id === "keycloak",
    );
    const dbProp = keycloakComponent?.settingsSchema.properties["databaseUrl"];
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
      () => viewer.actions.keycloak.realms.create({ realm: "demo" }),
      (err: unknown) => err instanceof PluginError && err.code === "FORBIDDEN",
    );
    await assert.rejects(
      () =>
        viewer.actions.keycloak.users.create({
          realm: "master",
          username: "ada",
        }),
      (err: unknown) => err instanceof PluginError && err.code === "FORBIDDEN",
    );
    await assert.rejects(
      () =>
        viewer.actions.keycloak.clients.del({
          realm: "master",
          id: "client-1",
        }),
      (err: unknown) => err instanceof PluginError && err.code === "FORBIDDEN",
    );

    const none = instance.with({ role: "none" });
    assert.deepEqual(none.visiblePanels(), []);
    await assert.rejects(
      () => none.actions.keycloak.realms.list(),
      (err: unknown) => err instanceof PluginError && err.code === "FORBIDDEN",
    );

    assert.deepEqual(
      instance.with({ allow: ["keycloak.realms.list"] }).visiblePanels(),
      ["admin"],
    );
    assert.deepEqual(
      instance.with({ allow: ["keycloak.users.list"] }).visiblePanels(),
      [],
    );
  });

  it("validates action inputs and rejects missing required outputs", async () => {
    const instance = t.component("keycloak");

    await assert.rejects(
      () => instance.actions.keycloak.realms.create({ realm: "bad realm!" }),
      (err: unknown) =>
        err instanceof ActionValidationError && err.phase === "input",
    );

    await assert.rejects(
      () =>
        instance.actions.keycloak.users.list({ realm: "master", max: 1000 }),
      (err: unknown) =>
        err instanceof ActionValidationError && err.phase === "input",
    );

    await assert.rejects(
      () =>
        instance.actions.keycloak.users.create({
          realm: "master",
          username: "",
        }),
      (err: unknown) =>
        err instanceof ActionValidationError && err.phase === "input",
    );

    await assert.rejects(
      () => instance.actions.keycloak.clients.del({ realm: "master", id: "" }),
      (err: unknown) =>
        err instanceof ActionValidationError && err.phase === "input",
    );

    const missingUrl = instance.with({
      outputs: { KEYCLOAK_INTERNAL_URL: "" },
    });
    await assert.rejects(
      () => missingUrl.actions.keycloak.realms.list(),
      (err: unknown) =>
        err instanceof PluginError && err.code === "PRECONDITION_FAILED",
    );

    const missingCreds = instance.with({
      outputs: { KEYCLOAK_ADMIN_USER: "", KEYCLOAK_ADMIN_PASSWORD: "" },
    });
    await assert.rejects(
      () => missingCreds.actions.keycloak.users.list({ realm: "master" }),
      (err: unknown) =>
        err instanceof PluginError && err.code === "PRECONDITION_FAILED",
    );
  });
});
