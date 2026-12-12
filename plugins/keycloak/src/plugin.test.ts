import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as http from "node:http";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { serializeManifest } from "@moonrake/plugin";
import {
  createPluginServer,
  PLUGIN_TOKEN_HEADER,
} from "@moonrake/plugin/server";
import { keycloakClient } from "./keycloak_client.ts";
import { migrations } from "./migrations/index.ts";
import { plugin } from "./plugin.ts";

interface MockRealm {
  id: string;
  realm: string;
  displayName: string;
  enabled: boolean;
  registrationAllowed: boolean;
  loginWithEmailAllowed: boolean;
}

interface MockUser {
  id: string;
  username: string;
  email: string;
  firstName: string;
  lastName: string;
  enabled: boolean;
  emailVerified: boolean;
  createdTimestamp: number;
}

interface MockClient {
  id: string;
  clientId: string;
  name: string;
  enabled: boolean;
  protocol: string;
  publicClient: boolean;
  serviceAccountsEnabled: boolean;
  redirectUris: string[];
  secret: string;
}

interface MockKeycloakServer {
  readonly baseUrl: string;
  readonly tokenRequests: number;
  readonly getTokenRequestCount: () => number;
  readonly close: () => Promise<void>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalize(item));
  }
  if (isPlainRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const entry = value[key];
      if (entry !== undefined) {
        out[key] = canonicalize(entry);
      }
    }
    return out;
  }
  return value;
}

function str(obj: Record<string, unknown>, key: string, fallback = ""): string {
  const val = obj[key];
  return typeof val === "string" ? val : fallback;
}

function bool(
  obj: Record<string, unknown>,
  key: string,
  fallback: boolean,
): boolean {
  const val = obj[key];
  return typeof val === "boolean" ? val : fallback;
}

function strArray(obj: Record<string, unknown>, key: string): string[] {
  const val = obj[key];
  if (!Array.isArray(val)) return [];
  return val.filter((item): item is string => typeof item === "string");
}

async function startMockKeycloak(): Promise<MockKeycloakServer> {
  const accessToken = "mock-kc-admin-jwt-token";
  let tokenRequestCount = 0;
  let idSeq = 1;

  const realms = new Map<string, MockRealm>([
    [
      "master",
      {
        id: "master",
        realm: "master",
        displayName: "Keycloak",
        enabled: true,
        registrationAllowed: false,
        loginWithEmailAllowed: true,
      },
    ],
  ]);

  const usersByRealm = new Map<string, MockUser[]>([["master", []]]);
  const clientsByRealm = new Map<string, MockClient[]>([["master", []]]);

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const method = req.method ?? "GET";
      const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const pathname = parsedUrl.pathname;

      // 1. OIDC Admin Token Exchange
      if (
        method === "POST" &&
        pathname === "/realms/master/protocol/openid-connect/token"
      ) {
        tokenRequestCount += 1;
        const form = new URLSearchParams(rawBody);
        if (
          form.get("grant_type") !== "password" ||
          form.get("client_id") !== "admin-cli" ||
          form.get("username") !== "kc-admin" ||
          form.get("password") !== "kc-super-secret"
        ) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              error: "invalid_grant",
              error_description: "Invalid user credentials",
            }),
          );
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            access_token: accessToken,
            expires_in: 60,
            token_type: "Bearer",
          }),
        );
        return;
      }

      // All Admin REST API routes require Bearer token
      if (req.headers["authorization"] !== `Bearer ${accessToken}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "HTTP 401 Unauthorized" }));
        return;
      }

      // 2. Realms endpoints
      if (pathname === "/admin/realms" && method === "GET") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify([...realms.values()]));
        return;
      }

      if (pathname === "/admin/realms" && method === "POST") {
        const parsed: unknown = JSON.parse(rawBody);
        assert.ok(isPlainRecord(parsed));
        const realmName = str(parsed, "realm");
        if (realms.has(realmName)) {
          res.writeHead(409, { "content-type": "application/json" });
          res.end(JSON.stringify({ errorMessage: "Realm already exists" }));
          return;
        }
        realms.set(realmName, {
          id: realmName,
          realm: realmName,
          displayName: str(parsed, "displayName"),
          enabled: bool(parsed, "enabled", true),
          registrationAllowed: false,
          loginWithEmailAllowed: true,
        });
        usersByRealm.set(realmName, []);
        clientsByRealm.set(realmName, []);
        res.writeHead(201, {
          location: `/admin/realms/${encodeURIComponent(realmName)}`,
        });
        res.end();
        return;
      }

      // 3. Realm-scoped Users endpoints
      const usersMatch = /^\/admin\/realms\/([^/]+)\/users(?:\/([^/]+))?$/.exec(
        pathname,
      );
      if (usersMatch) {
        const realmName = decodeURIComponent(usersMatch[1] ?? "");
        const userId = usersMatch[2]
          ? decodeURIComponent(usersMatch[2])
          : undefined;
        const list = usersByRealm.get(realmName);
        if (!list) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ errorMessage: "Realm not found" }));
          return;
        }

        if (method === "GET" && !userId) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(list));
          return;
        }

        if (method === "POST" && !userId) {
          const parsed: unknown = JSON.parse(rawBody);
          assert.ok(isPlainRecord(parsed));
          const createdId = `usr-${idSeq++}`;
          list.push({
            id: createdId,
            username: str(parsed, "username"),
            email: str(parsed, "email"),
            firstName: str(parsed, "firstName"),
            lastName: str(parsed, "lastName"),
            enabled: bool(parsed, "enabled", true),
            emailVerified: bool(parsed, "emailVerified", false),
            createdTimestamp: 1700000000000,
          });
          res.writeHead(201, {
            location: `/admin/realms/${encodeURIComponent(realmName)}/users/${createdId}`,
          });
          res.end();
          return;
        }

        if (method === "DELETE" && userId) {
          const idx = list.findIndex((u) => u.id === userId);
          if (idx === -1) {
            res.writeHead(404, { "content-type": "application/json" });
            res.end(JSON.stringify({ errorMessage: "User not found" }));
            return;
          }
          list.splice(idx, 1);
          res.writeHead(204);
          res.end();
          return;
        }
      }

      // 4. Realm-scoped Clients endpoints
      const clientSecretMatch =
        /^\/admin\/realms\/([^/]+)\/clients\/([^/]+)\/client-secret$/.exec(
          pathname,
        );
      if (clientSecretMatch && method === "GET") {
        const realmName = decodeURIComponent(clientSecretMatch[1] ?? "");
        const clientUuid = decodeURIComponent(clientSecretMatch[2] ?? "");
        const list = clientsByRealm.get(realmName) ?? [];
        const found = list.find((c) => c.id === clientUuid);
        if (!found) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ errorMessage: "Client not found" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "secret", value: found.secret }));
        return;
      }

      const clientsMatch =
        /^\/admin\/realms\/([^/]+)\/clients(?:\/([^/]+))?$/.exec(pathname);
      if (clientsMatch) {
        const realmName = decodeURIComponent(clientsMatch[1] ?? "");
        const clientUuid = clientsMatch[2]
          ? decodeURIComponent(clientsMatch[2])
          : undefined;
        const list = clientsByRealm.get(realmName);
        if (!list) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ errorMessage: "Realm not found" }));
          return;
        }

        if (method === "GET" && !clientUuid) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(list));
          return;
        }

        if (method === "POST" && !clientUuid) {
          const parsed: unknown = JSON.parse(rawBody);
          assert.ok(isPlainRecord(parsed));
          const createdId = `cli-${idSeq++}`;
          list.push({
            id: createdId,
            clientId: str(parsed, "clientId"),
            name: str(parsed, "name"),
            enabled: bool(parsed, "enabled", true),
            protocol: str(parsed, "protocol", "openid-connect"),
            publicClient: bool(parsed, "publicClient", false),
            serviceAccountsEnabled: bool(
              parsed,
              "serviceAccountsEnabled",
              false,
            ),
            redirectUris: strArray(parsed, "redirectUris"),
            secret: `secret-for-${createdId}`,
          });
          res.writeHead(201, {
            location: `/admin/realms/${encodeURIComponent(realmName)}/clients/${createdId}`,
          });
          res.end();
          return;
        }

        if (method === "DELETE" && clientUuid) {
          const idx = list.findIndex((c) => c.id === clientUuid);
          if (idx === -1) {
            res.writeHead(404, { "content-type": "application/json" });
            res.end(JSON.stringify({ errorMessage: "Client not found" }));
            return;
          }
          list.splice(idx, 1);
          res.writeHead(204);
          res.end();
          return;
        }
      }

      res.writeHead(404, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          errorMessage: `Unhandled route ${method} ${pathname}`,
        }),
      );
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const addr = server.address();
  assert.ok(addr !== null && typeof addr !== "string");

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    tokenRequests: tokenRequestCount,
    getTokenRequestCount: () => tokenRequestCount,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

async function callConnectRpc(args: {
  readonly baseUrl: string;
  readonly method: string;
  readonly body: unknown;
  readonly token?: string;
}): Promise<{
  readonly status: number;
  readonly json: Record<string, unknown>;
}> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "connect-protocol-version": "1",
  };
  if (args.token !== undefined) {
    headers[PLUGIN_TOKEN_HEADER] = args.token;
  }

  const res = await fetch(
    `${args.baseUrl}/moonrake.plugin.v1.PluginService/${args.method}`,
    {
      method: "POST",
      headers,
      body: JSON.stringify(args.body),
    },
  );
  const parsed: unknown = await res.json();
  assert.ok(isPlainRecord(parsed));
  return { status: res.status, json: parsed };
}

describe("keycloak plugin", () => {
  it("compiles databaseUrl with varRef metadata, zero K8s permissions, and matching snapshot", () => {
    const manifest = serializeManifest(plugin, "0.1.0");
    assert.equal(manifest.name, "keycloak");
    assert.equal(manifest.componentTypes.length, 1);
    assert.equal(manifest.componentTypes[0]?.id, "keycloak");
    assert.equal(manifest.componentTypes[0]?.schemaVersion, 1);
    assert.equal(manifest.declaredPermissions, undefined);

    const dbProp =
      manifest.componentTypes[0]?.settingsSchema.properties["databaseUrl"];
    assert.ok(dbProp !== undefined);
    assert.equal(dbProp["x-moonrake"]?.varRef, true);
    assert.equal(dbProp["x-moonrake"]?.secret, true);
    assert.equal(
      dbProp["x-moonrake"]?.placeholder,
      "${{ postgres.DATABASE_URL }}",
    );

    const outputNames = manifest.componentTypes[0]?.outputs.map((o) => o.name);
    assert.deepEqual(outputNames, [
      "KEYCLOAK_URL",
      "KEYCLOAK_INTERNAL_URL",
      "KEYCLOAK_ADMIN_USER",
      "KEYCLOAK_ADMIN_PASSWORD",
    ]);

    const sensitiveOutputs = manifest.componentTypes[0]?.outputs
      .filter((o) => o.sensitive)
      .map((o) => o.name);
    assert.deepEqual(sensitiveOutputs, ["KEYCLOAK_ADMIN_PASSWORD"]);

    assert.deepEqual(
      manifest.actions.map((a) => ({
        id: a.id,
        role: a.role,
        mutating: a.mutating,
      })),
      [
        { id: "list-realms", role: "viewer", mutating: false },
        { id: "create-realm", role: "editor", mutating: true },
        { id: "list-users", role: "viewer", mutating: false },
        { id: "create-user", role: "editor", mutating: true },
        { id: "delete-user", role: "editor", mutating: true },
        { id: "list-clients", role: "viewer", mutating: false },
        { id: "create-client", role: "editor", mutating: true },
        { id: "delete-client", role: "editor", mutating: true },
      ],
    );

    assert.deepEqual(
      manifest.panels.map((p) => p.id),
      ["admin"],
    );

    const pluginDir = dirname(dirname(fileURLToPath(import.meta.url)));
    const snapshotPath = join(
      pluginDir,
      ".moonrake",
      "snapshots",
      "keycloak.schema.json",
    );
    const snapshotRaw: unknown = JSON.parse(readFileSync(snapshotPath, "utf8"));
    assert.ok(isPlainRecord(snapshotRaw));
    assert.equal(snapshotRaw["schemaVersion"], 1);
    assert.deepEqual(
      canonicalize(snapshotRaw["schema"]),
      canonicalize(manifest.componentTypes[0]?.settingsSchema),
    );
  });

  it("performs token exchange and realm/user/client CRUD over ConnectRPC against mock Keycloak", async () => {
    const mockKc = await startMockKeycloak();
    const token = "keycloak-test-token";
    const pluginServer = createPluginServer({
      plugin,
      migrations,
      token,
      pluginApiVersion: "0.1.0",
    });

    const addr = await pluginServer.listen(0);
    const baseContext = {
      project: "demo",
      environment: "prod",
      namespace: "demo-prod",
      component: "sso",
      componentType: "keycloak",
      actor: { user: "bob", groups: ["editors"] },
      settings: {
        databaseUrl: "${{ postgres.DATABASE_URL }}",
        adminUser: "kc-admin",
      },
      variables: {},
      outputs: {
        KEYCLOAK_INTERNAL_URL: mockKc.baseUrl,
        KEYCLOAK_URL: mockKc.baseUrl,
        KEYCLOAK_ADMIN_USER: "kc-admin",
        KEYCLOAK_ADMIN_PASSWORD: "kc-super-secret",
      },
    };

    try {
      // 1. Health RPC
      const health = await callConnectRpc({
        baseUrl: addr.url,
        method: "Health",
        body: {},
      });
      assert.equal(health.status, 200);
      assert.equal(health.json["status"], "ok");

      // 2. Unauthenticated request rejected
      const unauth = await callConnectRpc({
        baseUrl: addr.url,
        method: "InvokeAction",
        body: {
          action: "list-realms",
          context: baseContext,
          payloadJson: "{}",
        },
      });
      assert.equal(unauth.status, 401);

      // 3. List realms (initial master realm)
      const listRealmsRes = await callConnectRpc({
        baseUrl: addr.url,
        method: "InvokeAction",
        token,
        body: {
          action: "list-realms",
          context: baseContext,
          payloadJson: "{}",
        },
      });
      assert.equal(listRealmsRes.status, 200);
      const initialRealms: unknown = JSON.parse(
        String(listRealmsRes.json["resultJson"]),
      );
      assert.ok(isPlainRecord(initialRealms));
      assert.ok(Array.isArray(initialRealms["realms"]));
      assert.equal(initialRealms["realms"].length, 1);

      // 4. Create realm "acme"
      const createRealmRes = await callConnectRpc({
        baseUrl: addr.url,
        method: "InvokeAction",
        token,
        body: {
          action: "create-realm",
          context: baseContext,
          payloadJson: JSON.stringify({
            realm: "acme",
            displayName: "Acme Corp",
          }),
        },
      });
      assert.equal(createRealmRes.status, 200);
      assert.deepEqual(JSON.parse(String(createRealmRes.json["resultJson"])), {
        realm: "acme",
        enabled: true,
      });

      // 5. Create user in "acme", list users, then delete user
      const createUserRes = await callConnectRpc({
        baseUrl: addr.url,
        method: "InvokeAction",
        token,
        body: {
          action: "create-user",
          context: baseContext,
          payloadJson: JSON.stringify({
            realm: "acme",
            username: "jdoe",
            email: "jdoe@acme.test",
            password: "initial-password-123",
          }),
        },
      });
      assert.equal(createUserRes.status, 200);
      const createdUser: unknown = JSON.parse(
        String(createUserRes.json["resultJson"]),
      );
      assert.ok(isPlainRecord(createdUser));
      const createdUserId = str(createdUser, "id");
      assert.ok(createdUserId.startsWith("usr-"));

      const listUsersRes = await callConnectRpc({
        baseUrl: addr.url,
        method: "InvokeAction",
        token,
        body: {
          action: "list-users",
          context: baseContext,
          payloadJson: JSON.stringify({ realm: "acme" }),
        },
      });
      assert.equal(listUsersRes.status, 200);
      const usersPayload: unknown = JSON.parse(
        String(listUsersRes.json["resultJson"]),
      );
      assert.ok(isPlainRecord(usersPayload));
      assert.ok(Array.isArray(usersPayload["users"]));
      assert.equal(usersPayload["users"].length, 1);

      const deleteUserRes = await callConnectRpc({
        baseUrl: addr.url,
        method: "InvokeAction",
        token,
        body: {
          action: "delete-user",
          context: baseContext,
          payloadJson: JSON.stringify({
            realm: "acme",
            userId: createdUserId,
          }),
        },
      });
      assert.equal(deleteUserRes.status, 200);
      assert.deepEqual(JSON.parse(String(deleteUserRes.json["resultJson"])), {
        deleted: true,
        userId: createdUserId,
      });

      // 6. Create client in "acme", fetch client secret via keycloakClient, list clients, then delete client
      const createClientRes = await callConnectRpc({
        baseUrl: addr.url,
        method: "InvokeAction",
        token,
        body: {
          action: "create-client",
          context: baseContext,
          payloadJson: JSON.stringify({
            realm: "acme",
            clientId: "web-app",
            publicClient: false,
            serviceAccountsEnabled: true,
            redirectUris: ["https://app.acme.test/callback"],
          }),
        },
      });
      assert.equal(createClientRes.status, 200);
      const createdClient: unknown = JSON.parse(
        String(createClientRes.json["resultJson"]),
      );
      assert.ok(isPlainRecord(createdClient));
      const createdClientUuid = str(createdClient, "id");
      assert.ok(createdClientUuid.startsWith("cli-"));

      const secret = await keycloakClient.getClientSecret({
        connection: {
          baseUrl: mockKc.baseUrl,
          adminUser: "kc-admin",
          adminPassword: "kc-super-secret",
        },
        realm: "acme",
        id: createdClientUuid,
      });
      assert.equal(secret.type, "secret");
      assert.equal(secret.value, `secret-for-${createdClientUuid}`);

      const listClientsRes = await callConnectRpc({
        baseUrl: addr.url,
        method: "InvokeAction",
        token,
        body: {
          action: "list-clients",
          context: baseContext,
          payloadJson: JSON.stringify({ realm: "acme" }),
        },
      });
      assert.equal(listClientsRes.status, 200);
      const clientsPayload: unknown = JSON.parse(
        String(listClientsRes.json["resultJson"]),
      );
      assert.ok(isPlainRecord(clientsPayload));
      assert.ok(Array.isArray(clientsPayload["clients"]));
      assert.equal(clientsPayload["clients"].length, 1);

      const deleteClientRes = await callConnectRpc({
        baseUrl: addr.url,
        method: "InvokeAction",
        token,
        body: {
          action: "delete-client",
          context: baseContext,
          payloadJson: JSON.stringify({
            realm: "acme",
            id: createdClientUuid,
          }),
        },
      });
      assert.equal(deleteClientRes.status, 200);
      assert.deepEqual(JSON.parse(String(deleteClientRes.json["resultJson"])), {
        deleted: true,
        id: createdClientUuid,
      });

      assert.ok(mockKc.getTokenRequestCount() >= 8);
    } finally {
      await pluginServer.close();
      await mockKc.close();
    }
  });
});
