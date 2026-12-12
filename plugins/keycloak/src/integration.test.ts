import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createTestServer } from "@moonrake/plugin/test";
import { GenericContainer, Wait } from "testcontainers";
import { plugin } from "./plugin.ts";

const KEYCLOAK_IMAGE = "quay.io/keycloak/keycloak:26.1";
const KEYCLOAK_PORT = 8080;
const ADMIN_USER = "kc-admin";
const ADMIN_PASSWORD = "kc-integration-password-123";

describe("keycloak plugin integration (testcontainers)", () => {
  it("performs realm, user, and client CRUD over ConnectRPC against live Keycloak 26.1", async () => {
    const container = await new GenericContainer(KEYCLOAK_IMAGE)
      .withCommand(["start-dev"])
      .withEnvironment({
        KC_BOOTSTRAP_ADMIN_USERNAME: ADMIN_USER,
        KC_BOOTSTRAP_ADMIN_PASSWORD: ADMIN_PASSWORD,
        KC_HEALTH_ENABLED: "true",
      })
      .withExposedPorts(KEYCLOAK_PORT)
      .withWaitStrategy(
        Wait.forHttp("/realms/master", KEYCLOAK_PORT).forStatusCode(200),
      )
      .withStartupTimeout(180_000)
      .start();

    const host = container.getHost();
    const port = container.getMappedPort(KEYCLOAK_PORT);
    const baseUrl = `http://${host}:${port}`;

    const testServer = await createTestServer(plugin, {
      token: "keycloak-integration-token",
      pluginApiVersion: "0.1.0",
      context: {
        project: "integration",
        environment: "test",
        namespace: "integration-test",
        component: "sso",
        componentType: "keycloak",
        actor: { user: "tester", groups: ["editors"] },
        settings: {
          databaseUrl: "",
          adminUser: ADMIN_USER,
        },
        outputs: {
          KEYCLOAK_INTERNAL_URL: baseUrl,
          KEYCLOAK_URL: baseUrl,
          KEYCLOAK_ADMIN_USER: ADMIN_USER,
          KEYCLOAK_ADMIN_PASSWORD: ADMIN_PASSWORD,
        },
      },
    });

    try {
      // 1. realms.list includes master
      const initialRealms = await testServer.caller.realms.list();
      const masterRealm = initialRealms.realms.find(
        (r) => r.realm === "master",
      );
      assert.ok(masterRealm !== undefined, "Expected 'master' realm to exist");
      assert.equal(masterRealm.enabled, true);

      // 2. realms.create and verify in realms.list
      const testRealmName = "moonrake-it";
      const createdRealm = await testServer.caller.realms.create({
        realm: testRealmName,
        displayName: "Moonrake Integration",
        enabled: true,
      });
      assert.deepEqual(createdRealm, {
        realm: testRealmName,
        enabled: true,
      });

      const updatedRealms = await testServer.caller.realms.list();
      const foundRealm = updatedRealms.realms.find(
        (r) => r.realm === testRealmName,
      );
      assert.ok(
        foundRealm !== undefined,
        `Expected '${testRealmName}' realm in listRealms`,
      );
      assert.equal(foundRealm.displayName, "Moonrake Integration");

      // 3. users.create -> users.list
      const createdUser = await testServer.caller.users.create({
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

      const usersAfterCreate = await testServer.caller.users.list({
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

      // 4. clients.create -> clients.list
      const createdClient = await testServer.caller.clients.create({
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

      const clientsAfterCreate = await testServer.caller.clients.list({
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

      // 5. clients.del -> users.del and verify removal
      const deletedClient = await testServer.caller.clients.del({
        realm: testRealmName,
        id: createdClient.id,
      });
      assert.deepEqual(deletedClient, {
        deleted: true,
        id: createdClient.id,
      });

      const clientsAfterDelete = await testServer.caller.clients.list({
        realm: testRealmName,
        clientId: "moonrake-web",
      });
      assert.equal(
        clientsAfterDelete.clients.some((c) => c.id === createdClient.id),
        false,
      );

      const deletedUser = await testServer.caller.users.del({
        realm: testRealmName,
        userId: createdUser.id,
      });
      assert.deepEqual(deletedUser, {
        deleted: true,
        userId: createdUser.id,
      });

      const usersAfterDelete = await testServer.caller.users.list({
        realm: testRealmName,
        search: "jdoe",
      });
      assert.equal(
        usersAfterDelete.users.some((u) => u.id === createdUser.id),
        false,
      );
    } finally {
      await testServer.close();
      await container.stop();
    }
  });
});
