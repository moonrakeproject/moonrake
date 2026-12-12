import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as http from "node:http";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { NetworkError } from "@keycloak/keycloak-admin-client";
import {
  createCanProxy,
  PluginError,
  serializeManifest,
  toManifestPanels,
} from "@moonrake/plugin";
import { PLUGIN_TOKEN_HEADER } from "@moonrake/plugin/server";
import { createTestCaller, createTestServer } from "@moonrake/plugin/test";
import { type KeycloakAdminApi, keycloakClient } from "./keycloak_client.ts";
import panels from "./panels.ts";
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

function makeNetworkError(status: number, message: string): NetworkError {
  return new NetworkError(message, {
    response: new Response(JSON.stringify({ errorMessage: message }), {
      status,
      headers: { "content-type": "application/json" },
    }),
    responseData: { errorMessage: message },
  });
}

function createInMemoryAdminApi(): KeycloakAdminApi {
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

  return {
    realms: {
      async find() {
        return [...realms.values()];
      },
      async create(payload) {
        const realmName = payload.realm ?? "";
        if (realms.has(realmName)) {
          throw makeNetworkError(409, "Realm already exists");
        }
        realms.set(realmName, {
          id: realmName,
          realm: realmName,
          displayName: payload.displayName ?? "",
          enabled: payload.enabled ?? true,
          registrationAllowed: false,
          loginWithEmailAllowed: true,
        });
        usersByRealm.set(realmName, []);
        clientsByRealm.set(realmName, []);
        return { realmName };
      },
    },
    users: {
      async find(payload) {
        const list = usersByRealm.get(payload.realm);
        if (!list) {
          throw makeNetworkError(404, "Realm not found");
        }
        return list;
      },
      async create(payload) {
        const list = usersByRealm.get(payload.realm);
        if (!list) {
          throw makeNetworkError(404, "Realm not found");
        }
        const id = `usr-${idSeq++}`;
        list.push({
          id,
          username: payload.username ?? "",
          email: payload.email ?? "",
          firstName: payload.firstName ?? "",
          lastName: payload.lastName ?? "",
          enabled: payload.enabled ?? true,
          emailVerified: payload.emailVerified ?? false,
          createdTimestamp: 1700000000000,
        });
        return { id };
      },
      async del(payload) {
        const list = usersByRealm.get(payload.realm);
        if (!list) {
          throw makeNetworkError(404, "Realm not found");
        }
        const idx = list.findIndex((u) => u.id === payload.id);
        if (idx === -1) {
          throw makeNetworkError(404, "User not found");
        }
        list.splice(idx, 1);
      },
    },
    clients: {
      async find(payload) {
        const list = clientsByRealm.get(payload.realm);
        if (!list) {
          throw makeNetworkError(404, "Realm not found");
        }
        return list;
      },
      async create(payload) {
        const list = clientsByRealm.get(payload.realm);
        if (!list) {
          throw makeNetworkError(404, "Realm not found");
        }
        const id = `cli-${idSeq++}`;
        list.push({
          id,
          clientId: payload.clientId ?? "",
          name: payload.name ?? "",
          enabled: payload.enabled ?? true,
          protocol: payload.protocol ?? "openid-connect",
          publicClient: payload.publicClient ?? false,
          serviceAccountsEnabled: payload.serviceAccountsEnabled ?? false,
          redirectUris: [...(payload.redirectUris ?? [])],
          secret: `secret-for-${id}`,
        });
        return { id };
      },
      async del(payload) {
        const list = clientsByRealm.get(payload.realm);
        if (!list) {
          throw makeNetworkError(404, "Realm not found");
        }
        const idx = list.findIndex((c) => c.id === payload.id);
        if (idx === -1) {
          throw makeNetworkError(404, "Client not found");
        }
        list.splice(idx, 1);
      },
      async getClientSecret(payload) {
        const list = clientsByRealm.get(payload.realm) ?? [];
        const found = list.find((c) => c.id === payload.id);
        if (!found) {
          throw makeNetworkError(404, "Client not found");
        }
        return { type: "secret", value: found.secret };
      },
    },
  };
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
      const pathname = parsedUrl.pathname.replace(/\/+$/, "");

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
  it("compiles databaseUrl with varRef/writeOnly metadata, zero K8s permissions, lazy panel, and matching snapshot", () => {
    const manifest = serializeManifest(plugin, {
      panels: toManifestPanels(panels),
      uiEntry: "entry.js",
      pluginApiVersion: "0.1.0",
    });

    assert.equal(manifest.name, "keycloak");
    assert.equal(manifest.uiEntry, "entry.js");
    assert.equal(manifest.componentTypes.length, 1);
    assert.equal(manifest.componentTypes[0]?.id, "keycloak");
    assert.equal(manifest.componentTypes[0]?.schemaVersion, 1);
    assert.equal(manifest.declaredPermissions, undefined);

    const dbProp =
      manifest.componentTypes[0]?.settingsSchema.properties["databaseUrl"];
    assert.ok(dbProp !== undefined);
    assert.equal(dbProp.writeOnly, true);
    assert.deepEqual(dbProp.examples, ["${{ postgres.DATABASE_URL }}"]);
    assert.equal(dbProp["x-moonrake"]?.varRef, true);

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

    const defaultVersion: "26.1" = "26.1";
    const defaultProxyHeaders: "xforwarded" = "xforwarded";
    const baseSettings = {
      databaseUrl: "",
      version: defaultVersion,
      adminUser: "admin",
      hostname: "",
      proxyHeaders: defaultProxyHeaders,
      replicas: 1,
      cpu: "500m",
      memory: "1Gi",
    };
    const panelComponent = {
      name: "sso",
      type: "keycloak",
      project: "demo",
      environment: "prod",
    };
    assert.equal(
      panels[0]?.visible?.({
        can: createCanProxy<typeof plugin.actions>(new Set(["list-realms"])),
        settings: baseSettings,
        component: panelComponent,
      }),
      true,
    );
    assert.equal(
      panels[0]?.visible?.({
        can: createCanProxy<typeof plugin.actions>(new Set()),
        settings: baseSettings,
        component: panelComponent,
      }),
      false,
    );

    const pluginDir = dirname(dirname(fileURLToPath(import.meta.url)));
    const snapshotPath = join(
      pluginDir,
      "migrations",
      "meta",
      "keycloak_v1.snapshot.json",
    );
    const snapshotRaw: unknown = JSON.parse(readFileSync(snapshotPath, "utf8"));
    assert.ok(isPlainRecord(snapshotRaw));
    assert.deepEqual(
      canonicalize(snapshotRaw),
      canonicalize(manifest.componentTypes[0]?.settingsSchema),
    );
  });

  it("performs offline realm/user/client CRUD and error mapping via mockable client factory", async () => {
    const fakeApi = createInMemoryAdminApi();
    keycloakClient.setClientFactory(async () => fakeApi);

    try {
      const caller = createTestCaller(plugin, {
        project: "demo",
        environment: "prod",
        component: "sso",
        componentType: "keycloak",
        settings: {
          databaseUrl: "${{ postgres.DATABASE_URL }}",
          adminUser: "kc-admin",
        },
        outputs: {
          KEYCLOAK_INTERNAL_URL: "http://sso.demo-prod.svc:8080",
          KEYCLOAK_URL: "http://sso.demo-prod.svc:8080",
          KEYCLOAK_ADMIN_USER: "kc-admin",
          KEYCLOAK_ADMIN_PASSWORD: "kc-super-secret",
        },
      });

      const initialRealms = await caller.listRealms();
      assert.equal(initialRealms.realms.length, 1);
      assert.equal(initialRealms.realms[0]?.realm, "master");

      const createdRealm = await caller.createRealm({
        realm: "acme",
        displayName: "Acme Corp",
      });
      assert.deepEqual(createdRealm, { realm: "acme", enabled: true });

      // Duplicate realm maps NetworkError 409 -> CONFLICT
      await assert.rejects(
        () => caller.createRealm({ realm: "acme" }),
        (err: unknown) => {
          assert.ok(err instanceof PluginError);
          assert.equal(err.code, "CONFLICT");
          return true;
        },
      );

      const createdUser = await caller.createUser({
        realm: "acme",
        username: "jdoe",
        email: "jdoe@acme.test",
        password: "initial-password-123",
      });
      assert.ok(createdUser.id.startsWith("usr-"));
      assert.equal(createdUser.username, "jdoe");

      const usersList = await caller.listUsers({ realm: "acme" });
      assert.equal(usersList.users.length, 1);

      const deletedUser = await caller.deleteUser({
        realm: "acme",
        userId: createdUser.id,
      });
      assert.deepEqual(deletedUser, { deleted: true, userId: createdUser.id });

      // Deleting missing user maps NetworkError 404 -> NOT_FOUND
      await assert.rejects(
        () => caller.deleteUser({ realm: "acme", userId: createdUser.id }),
        (err: unknown) => {
          assert.ok(err instanceof PluginError);
          assert.equal(err.code, "NOT_FOUND");
          return true;
        },
      );

      const createdClient = await caller.createClient({
        realm: "acme",
        clientId: "web-app",
        publicClient: false,
        serviceAccountsEnabled: true,
        redirectUris: ["https://app.acme.test/callback"],
      });
      assert.ok(createdClient.id.startsWith("cli-"));

      const secret = await keycloakClient.getClientSecret({
        connection: {
          baseUrl: "http://sso.demo-prod.svc:8080",
          adminUser: "kc-admin",
          adminPassword: "kc-super-secret",
        },
        realm: "acme",
        id: createdClient.id,
      });
      assert.equal(secret.type, "secret");
      assert.equal(secret.value, `secret-for-${createdClient.id}`);

      const clientsList = await caller.listClients({ realm: "acme" });
      assert.equal(clientsList.clients.length, 1);

      const deletedClient = await caller.deleteClient({
        realm: "acme",
        id: createdClient.id,
      });
      assert.deepEqual(deletedClient, { deleted: true, id: createdClient.id });

      // Missing required output maps to PRECONDITION_FAILED
      const unreadyCaller = createTestCaller(plugin, {
        project: "demo",
        environment: "prod",
        component: "sso",
        componentType: "keycloak",
        outputs: {},
      });
      await assert.rejects(
        () => unreadyCaller.listRealms(),
        (err: unknown) => {
          assert.ok(err instanceof PluginError);
          assert.equal(err.code, "PRECONDITION_FAILED");
          return true;
        },
      );
    } finally {
      keycloakClient.resetClientFactory();
    }
  });

  it("handles realm/user/client actions and auth over ConnectRPC via official KcAdminClient", async () => {
    const mockKc = await startMockKeycloak();
    const token = "keycloak-test-token";
    const testServer = await createTestServer(plugin, {
      token,
      pluginApiVersion: "0.1.0",
      context: {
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
        outputs: {
          KEYCLOAK_INTERNAL_URL: mockKc.baseUrl,
          KEYCLOAK_URL: mockKc.baseUrl,
          KEYCLOAK_ADMIN_USER: "kc-admin",
          KEYCLOAK_ADMIN_PASSWORD: "kc-super-secret",
        },
      },
    });

    try {
      // 1. Health RPC
      const health = await callConnectRpc({
        baseUrl: testServer.url,
        method: "Health",
        body: {},
      });
      assert.equal(health.status, 200);
      assert.equal(health.json["status"], "ok");

      // 2. Unauthenticated request rejected
      const unauth = await callConnectRpc({
        baseUrl: testServer.url,
        method: "InvokeAction",
        body: {
          action: "list-realms",
          payloadJson: "{}",
        },
      });
      assert.equal(unauth.status, 401);

      // 3. Typed ConnectRPC calls via testServer.caller using real KcAdminClient
      const realms = await testServer.caller.listRealms();
      assert.equal(realms.realms.length, 1);

      const createdRealm = await testServer.caller.createRealm({
        realm: "demo-realm",
        displayName: "Demo Realm",
      });
      assert.deepEqual(createdRealm, { realm: "demo-realm", enabled: true });

      const createdUser = await testServer.caller.createUser({
        realm: "demo-realm",
        username: "alice",
        email: "alice@demo.test",
      });
      assert.ok(createdUser.id.startsWith("usr-"));

      const users = await testServer.caller.listUsers({ realm: "demo-realm" });
      assert.equal(users.users.length, 1);

      const createdClient = await testServer.caller.createClient({
        realm: "demo-realm",
        clientId: "spa-client",
        publicClient: true,
        redirectUris: ["https://spa.demo.test/*"],
      });
      assert.ok(createdClient.id.startsWith("cli-"));

      const clients = await testServer.caller.listClients({
        realm: "demo-realm",
      });
      assert.equal(clients.clients.length, 1);

      assert.ok(mockKc.getTokenRequestCount() >= 6);
    } finally {
      await testServer.close();
      await mockKc.close();
    }
  });
});
