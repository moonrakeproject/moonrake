import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PluginError } from "@moonrake/plugin";
import { testPlugin } from "@moonrake/plugin/test";
import plugin from "../plugin.ts";

describe("@moonrake/plugins (keycloak) integration", () => {
  const t = testPlugin(plugin);

  it("performs realm, user, client CRUD, and auth errors against live Keycloak", async () => {
    await using instance = await t
      .component("keycloak", { adminUser: "kc-admin" })
      .start({ startupTimeoutMs: 180_000 });

    // 1. keycloak.realms.list includes master
    const initialRealms = await instance.actions.keycloak.realms.list();
    const masterRealm = initialRealms.realms.find((r) => r.realm === "master");
    assert.ok(masterRealm !== undefined, "Expected 'master' realm to exist");
    assert.equal(masterRealm.enabled, true);

    // 2. keycloak.realms.create and verify in keycloak.realms.list
    const testRealmName = "moonrake-it";
    const createdRealm = await instance.actions.keycloak.realms.create({
      realm: testRealmName,
      displayName: "Moonrake Integration",
      enabled: true,
    });
    assert.deepEqual(createdRealm, {
      realm: testRealmName,
      enabled: true,
    });

    const updatedRealms = await instance.actions.keycloak.realms.list();
    const foundRealm = updatedRealms.realms.find(
      (r) => r.realm === testRealmName,
    );
    assert.ok(
      foundRealm !== undefined,
      `Expected '${testRealmName}' realm in listRealms`,
    );
    assert.equal(foundRealm.displayName, "Moonrake Integration");

    // 3. keycloak.users.create -> keycloak.users.list
    const createdUser = await instance.actions.keycloak.users.create({
      realm: testRealmName,
      username: "jdoe",
      email: "jdoe@moonrake.test",
      firstName: "Jane",
      lastName: "Doe",
      password: "test-user-pass-123",
      temporaryPassword: false,
      enabled: true,
      emailVerified: true,
    });
    assert.ok(
      createdUser.id.length > 0,
      "Expected non-empty user ID from Location header",
    );
    assert.equal(createdUser.username, "jdoe");

    const usersAfterCreate = await instance.actions.keycloak.users.list({
      realm: testRealmName,
      search: "jdoe",
    });
    const foundUser = usersAfterCreate.users.find(
      (u) => u.id === createdUser.id,
    );
    assert.ok(
      foundUser !== undefined,
      `Expected created user '${createdUser.id}' in listUsers`,
    );
    assert.equal(foundUser.username, "jdoe");
    assert.equal(foundUser.email, "jdoe@moonrake.test");

    // 4. keycloak.clients.create -> keycloak.clients.list
    const createdClient = await instance.actions.keycloak.clients.create({
      realm: testRealmName,
      clientId: "moonrake-web",
      name: "Moonrake Web App",
      publicClient: true,
      redirectUris: ["https://app.moonrake.test/callback"],
      enabled: true,
    });
    assert.ok(
      createdClient.id.length > 0,
      "Expected non-empty client UUID from Location header",
    );
    assert.equal(createdClient.clientId, "moonrake-web");

    const clientsAfterCreate = await instance.actions.keycloak.clients.list({
      realm: testRealmName,
      clientId: "moonrake-web",
    });
    const foundClient = clientsAfterCreate.clients.find(
      (c) => c.id === createdClient.id,
    );
    assert.ok(
      foundClient !== undefined,
      `Expected created client '${createdClient.id}' in listClients`,
    );
    assert.equal(foundClient.clientId, "moonrake-web");
    assert.equal(foundClient.publicClient, true);
    assert.deepEqual(foundClient.redirectUris, [
      "https://app.moonrake.test/callback",
    ]);

    // 5. keycloak.clients.del -> keycloak.users.del and verify removal
    const deletedClient = await instance.actions.keycloak.clients.del({
      realm: testRealmName,
      id: createdClient.id,
    });
    assert.deepEqual(deletedClient, {
      deleted: true,
      id: createdClient.id,
    });

    const clientsAfterDelete = await instance.actions.keycloak.clients.list({
      realm: testRealmName,
      clientId: "moonrake-web",
    });
    assert.equal(
      clientsAfterDelete.clients.some((c) => c.id === createdClient.id),
      false,
    );

    const deletedUser = await instance.actions.keycloak.users.del({
      realm: testRealmName,
      userId: createdUser.id,
    });
    assert.deepEqual(deletedUser, {
      deleted: true,
      userId: createdUser.id,
    });

    const usersAfterDelete = await instance.actions.keycloak.users.list({
      realm: testRealmName,
      search: "jdoe",
    });
    assert.equal(
      usersAfterDelete.users.some((u) => u.id === createdUser.id),
      false,
    );

    // 6. Invalid admin password maps to PluginError("UNAUTHORIZED")
    const badAuth = instance.with({
      outputs: { KEYCLOAK_ADMIN_PASSWORD: "definitely-wrong-password" },
    });
    await assert.rejects(
      () => badAuth.actions.keycloak.realms.list(),
      (err: unknown) =>
        err instanceof PluginError && err.code === "UNAUTHORIZED",
    );
  });
});
