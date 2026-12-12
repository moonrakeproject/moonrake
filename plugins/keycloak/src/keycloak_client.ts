import { PluginError, type PluginErrorCode } from "@moonrake/plugin";

export interface KeycloakConnection {
  readonly baseUrl: string;
  readonly adminUser: string;
  readonly adminPassword: string;
}

export interface ResolveKeycloakConnectionArgs {
  readonly outputs: Readonly<Record<string, string>>;
  readonly settings: Readonly<Record<string, unknown>>;
}

export interface KeycloakRealm {
  readonly id: string;
  readonly realm: string;
  readonly displayName: string;
  readonly enabled: boolean;
  readonly registrationAllowed: boolean;
  readonly loginWithEmailAllowed: boolean;
}

export interface KeycloakUser {
  readonly id: string;
  readonly username: string;
  readonly email: string;
  readonly firstName: string;
  readonly lastName: string;
  readonly enabled: boolean;
  readonly emailVerified: boolean;
  readonly createdTimestamp?: number;
}

export interface KeycloakClient {
  readonly id: string;
  readonly clientId: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly protocol: string;
  readonly publicClient: boolean;
  readonly serviceAccountsEnabled: boolean;
  readonly redirectUris: readonly string[];
}

export interface KeycloakClientSecret {
  readonly type: string;
  readonly value: string;
}

export interface GetAdminTokenArgs {
  readonly connection: KeycloakConnection;
  readonly signal?: AbortSignal;
  readonly fetchFn?: typeof fetch;
}

export interface ListRealmsArgs {
  readonly connection: KeycloakConnection;
  readonly signal?: AbortSignal;
  readonly fetchFn?: typeof fetch;
}

export interface CreateRealmArgs {
  readonly connection: KeycloakConnection;
  readonly realm: string;
  readonly displayName?: string;
  readonly enabled?: boolean;
  readonly signal?: AbortSignal;
  readonly fetchFn?: typeof fetch;
}

export interface ListUsersArgs {
  readonly connection: KeycloakConnection;
  readonly realm: string;
  readonly search?: string;
  readonly max?: number;
  readonly signal?: AbortSignal;
  readonly fetchFn?: typeof fetch;
}

export interface CreateUserArgs {
  readonly connection: KeycloakConnection;
  readonly realm: string;
  readonly username: string;
  readonly email?: string;
  readonly firstName?: string;
  readonly lastName?: string;
  readonly password?: string;
  readonly temporaryPassword?: boolean;
  readonly enabled?: boolean;
  readonly emailVerified?: boolean;
  readonly signal?: AbortSignal;
  readonly fetchFn?: typeof fetch;
}

export interface DeleteUserArgs {
  readonly connection: KeycloakConnection;
  readonly realm: string;
  readonly userId: string;
  readonly signal?: AbortSignal;
  readonly fetchFn?: typeof fetch;
}

export interface ListClientsArgs {
  readonly connection: KeycloakConnection;
  readonly realm: string;
  readonly clientId?: string;
  readonly signal?: AbortSignal;
  readonly fetchFn?: typeof fetch;
}

export interface CreateClientArgs {
  readonly connection: KeycloakConnection;
  readonly realm: string;
  readonly clientId: string;
  readonly name?: string;
  readonly publicClient?: boolean;
  readonly serviceAccountsEnabled?: boolean;
  readonly redirectUris?: readonly string[];
  readonly enabled?: boolean;
  readonly signal?: AbortSignal;
  readonly fetchFn?: typeof fetch;
}

export interface DeleteClientArgs {
  readonly connection: KeycloakConnection;
  readonly realm: string;
  readonly id: string;
  readonly signal?: AbortSignal;
  readonly fetchFn?: typeof fetch;
}

export interface GetClientSecretArgs {
  readonly connection: KeycloakConnection;
  readonly realm: string;
  readonly id: string;
  readonly signal?: AbortSignal;
  readonly fetchFn?: typeof fetch;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(
  record: Record<string, unknown>,
  key: string,
  fallback = "",
): string {
  const value = record[key];
  return typeof value === "string" ? value : fallback;
}

function readBoolean(
  record: Record<string, unknown>,
  key: string,
  fallback = false,
): boolean {
  const value = record[key];
  return typeof value === "boolean" ? value : fallback;
}

function readNumber(
  record: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function readStringArray(
  record: Record<string, unknown>,
  key: string,
): readonly string[] {
  const value = record[key];
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === "string") {
      out.push(item);
    }
  }
  return out;
}

function trimTrailingSlash(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

function resolveConnection(
  args: ResolveKeycloakConnectionArgs,
): KeycloakConnection {
  const rawUrl =
    args.outputs["KEYCLOAK_INTERNAL_URL"]?.trim() ||
    args.outputs["KEYCLOAK_URL"]?.trim() ||
    "";
  if (rawUrl.length === 0) {
    throw new PluginError(
      "PRECONDITION_FAILED",
      "Keycloak connection not configured: missing KEYCLOAK_INTERNAL_URL or KEYCLOAK_URL output",
    );
  }

  const settingAdmin =
    typeof args.settings["adminUser"] === "string"
      ? args.settings["adminUser"]
      : undefined;
  const adminUser =
    args.outputs["KEYCLOAK_ADMIN_USER"]?.trim() || settingAdmin || "admin";
  const adminPassword = args.outputs["KEYCLOAK_ADMIN_PASSWORD"] ?? "";
  if (adminPassword.length === 0) {
    throw new PluginError(
      "PRECONDITION_FAILED",
      "Keycloak credentials not configured: missing KEYCLOAK_ADMIN_PASSWORD output",
    );
  }

  return {
    baseUrl: trimTrailingSlash(rawUrl),
    adminUser,
    adminPassword,
  };
}

function extractLocationId(locationHeader: string | null): string {
  if (!locationHeader) return "";
  const cleaned = locationHeader.trim().replace(/\/+$/, "");
  const lastSlash = cleaned.lastIndexOf("/");
  return lastSlash >= 0 ? cleaned.slice(lastSlash + 1) : cleaned;
}

async function readErrorBody(response: Response): Promise<string> {
  const text = (await response.text()).trim();
  if (text.length === 0) {
    return response.statusText || "Request failed";
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (isPlainRecord(parsed)) {
      const errorMessage =
        readString(parsed, "errorMessage") ||
        readString(parsed, "error_description") ||
        readString(parsed, "error");
      if (errorMessage.length > 0) {
        return errorMessage;
      }
    }
  } catch {
    // Keep plain text response body.
  }
  return text;
}

function mapHttpStatusToErrorCode(status: number): PluginErrorCode {
  if (status === 400) return "BAD_REQUEST";
  if (status === 401) return "UNAUTHORIZED";
  if (status === 403) return "FORBIDDEN";
  if (status === 404) return "NOT_FOUND";
  if (status === 409) return "CONFLICT";
  if (status === 502 || status === 503 || status === 504) return "UNAVAILABLE";
  return "INTERNAL";
}

async function getAdminToken(args: GetAdminTokenArgs): Promise<string> {
  const fetchImpl = args.fetchFn ?? fetch;
  const tokenUrl = `${args.connection.baseUrl}/realms/master/protocol/openid-connect/token`;
  const form = new URLSearchParams();
  form.set("grant_type", "password");
  form.set("client_id", "admin-cli");
  form.set("username", args.connection.adminUser);
  form.set("password", args.connection.adminPassword);

  const response = await fetchImpl(tokenUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: form.toString(),
    signal: args.signal,
  });

  if (!response.ok) {
    const detail = await readErrorBody(response);
    throw new PluginError(
      mapHttpStatusToErrorCode(response.status),
      `Keycloak token exchange failed (${response.status}): ${detail}`,
    );
  }

  const parsed: unknown = await response.json();
  if (!isPlainRecord(parsed)) {
    throw new PluginError(
      "INTERNAL",
      "Keycloak token response was not a JSON object",
    );
  }
  const token = readString(parsed, "access_token");
  if (token.length === 0) {
    throw new PluginError(
      "INTERNAL",
      "Keycloak token response did not include access_token",
    );
  }
  return token;
}

async function adminRequest(args: {
  readonly connection: KeycloakConnection;
  readonly method: "GET" | "POST" | "PUT" | "DELETE";
  readonly path: string;
  readonly body?: unknown;
  readonly signal?: AbortSignal;
  readonly fetchFn?: typeof fetch;
}): Promise<Response> {
  const fetchImpl = args.fetchFn ?? fetch;
  const token = await getAdminToken({
    connection: args.connection,
    signal: args.signal,
    fetchFn: fetchImpl,
  });

  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
  };
  let serializedBody: string | undefined;
  if (args.body !== undefined) {
    headers["Content-Type"] = "application/json";
    serializedBody = JSON.stringify(args.body);
  }

  const response = await fetchImpl(`${args.connection.baseUrl}${args.path}`, {
    method: args.method,
    headers,
    body: serializedBody,
    signal: args.signal,
  });

  if (!response.ok) {
    const detail = await readErrorBody(response);
    throw new PluginError(
      mapHttpStatusToErrorCode(response.status),
      `Keycloak Admin API ${args.method} ${args.path} failed (${response.status}): ${detail}`,
    );
  }

  return response;
}

function parseRealm(raw: unknown): KeycloakRealm | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const realm = readString(raw, "realm");
  if (realm.length === 0) return undefined;
  return {
    id: readString(raw, "id", realm),
    realm,
    displayName: readString(raw, "displayName"),
    enabled: readBoolean(raw, "enabled", true),
    registrationAllowed: readBoolean(raw, "registrationAllowed", false),
    loginWithEmailAllowed: readBoolean(raw, "loginWithEmailAllowed", true),
  };
}

function parseUser(raw: unknown): KeycloakUser | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const id = readString(raw, "id");
  const username = readString(raw, "username");
  if (id.length === 0 && username.length === 0) return undefined;
  return {
    id,
    username,
    email: readString(raw, "email"),
    firstName: readString(raw, "firstName"),
    lastName: readString(raw, "lastName"),
    enabled: readBoolean(raw, "enabled", true),
    emailVerified: readBoolean(raw, "emailVerified", false),
    createdTimestamp: readNumber(raw, "createdTimestamp"),
  };
}

function parseClient(raw: unknown): KeycloakClient | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const id = readString(raw, "id");
  const clientId = readString(raw, "clientId");
  if (id.length === 0 && clientId.length === 0) return undefined;
  return {
    id,
    clientId,
    name: readString(raw, "name"),
    enabled: readBoolean(raw, "enabled", true),
    protocol: readString(raw, "protocol", "openid-connect"),
    publicClient: readBoolean(raw, "publicClient", false),
    serviceAccountsEnabled: readBoolean(raw, "serviceAccountsEnabled", false),
    redirectUris: readStringArray(raw, "redirectUris"),
  };
}

async function listRealms(
  args: ListRealmsArgs,
): Promise<readonly KeycloakRealm[]> {
  const response = await adminRequest({
    connection: args.connection,
    method: "GET",
    path: "/admin/realms",
    signal: args.signal,
    fetchFn: args.fetchFn,
  });
  const parsed: unknown = await response.json();
  if (!Array.isArray(parsed)) return [];
  const realms: KeycloakRealm[] = [];
  for (const item of parsed) {
    const realm = parseRealm(item);
    if (realm !== undefined) {
      realms.push(realm);
    }
  }
  return realms;
}

async function createRealm(
  args: CreateRealmArgs,
): Promise<{ readonly realm: string; readonly enabled: boolean }> {
  const enabled = args.enabled ?? true;
  await adminRequest({
    connection: args.connection,
    method: "POST",
    path: "/admin/realms",
    body: {
      realm: args.realm,
      ...(args.displayName ? { displayName: args.displayName } : {}),
      enabled,
    },
    signal: args.signal,
    fetchFn: args.fetchFn,
  });
  return { realm: args.realm, enabled };
}

async function listUsers(
  args: ListUsersArgs,
): Promise<readonly KeycloakUser[]> {
  const params = new URLSearchParams();
  if (args.search && args.search.trim().length > 0) {
    params.set("search", args.search.trim());
  }
  if (args.max !== undefined) {
    params.set("max", String(args.max));
  }
  const qs = params.toString();
  const encodedRealm = encodeURIComponent(args.realm);
  const path = `/admin/realms/${encodedRealm}/users${qs ? `?${qs}` : ""}`;

  const response = await adminRequest({
    connection: args.connection,
    method: "GET",
    path,
    signal: args.signal,
    fetchFn: args.fetchFn,
  });
  const parsed: unknown = await response.json();
  if (!Array.isArray(parsed)) return [];
  const users: KeycloakUser[] = [];
  for (const item of parsed) {
    const user = parseUser(item);
    if (user !== undefined) {
      users.push(user);
    }
  }
  return users;
}

async function createUser(
  args: CreateUserArgs,
): Promise<{ readonly id: string; readonly username: string }> {
  const encodedRealm = encodeURIComponent(args.realm);
  const payload: Record<string, unknown> = {
    username: args.username,
    enabled: args.enabled ?? true,
    emailVerified: args.emailVerified ?? false,
  };
  if (args.email) payload["email"] = args.email;
  if (args.firstName) payload["firstName"] = args.firstName;
  if (args.lastName) payload["lastName"] = args.lastName;
  if (args.password) {
    payload["credentials"] = [
      {
        type: "password",
        value: args.password,
        temporary: args.temporaryPassword ?? false,
      },
    ];
  }

  const response = await adminRequest({
    connection: args.connection,
    method: "POST",
    path: `/admin/realms/${encodedRealm}/users`,
    body: payload,
    signal: args.signal,
    fetchFn: args.fetchFn,
  });

  return {
    id: extractLocationId(response.headers.get("location")),
    username: args.username,
  };
}

async function deleteUser(
  args: DeleteUserArgs,
): Promise<{ readonly deleted: boolean; readonly userId: string }> {
  const encodedRealm = encodeURIComponent(args.realm);
  const encodedUser = encodeURIComponent(args.userId);
  await adminRequest({
    connection: args.connection,
    method: "DELETE",
    path: `/admin/realms/${encodedRealm}/users/${encodedUser}`,
    signal: args.signal,
    fetchFn: args.fetchFn,
  });
  return { deleted: true, userId: args.userId };
}

async function listClients(
  args: ListClientsArgs,
): Promise<readonly KeycloakClient[]> {
  const params = new URLSearchParams();
  if (args.clientId && args.clientId.trim().length > 0) {
    params.set("clientId", args.clientId.trim());
  }
  const qs = params.toString();
  const encodedRealm = encodeURIComponent(args.realm);
  const path = `/admin/realms/${encodedRealm}/clients${qs ? `?${qs}` : ""}`;

  const response = await adminRequest({
    connection: args.connection,
    method: "GET",
    path,
    signal: args.signal,
    fetchFn: args.fetchFn,
  });
  const parsed: unknown = await response.json();
  if (!Array.isArray(parsed)) return [];
  const clients: KeycloakClient[] = [];
  for (const item of parsed) {
    const client = parseClient(item);
    if (client !== undefined) {
      clients.push(client);
    }
  }
  return clients;
}

async function createClient(
  args: CreateClientArgs,
): Promise<{ readonly id: string; readonly clientId: string }> {
  const encodedRealm = encodeURIComponent(args.realm);
  const publicClient = args.publicClient ?? false;
  const response = await adminRequest({
    connection: args.connection,
    method: "POST",
    path: `/admin/realms/${encodedRealm}/clients`,
    body: {
      clientId: args.clientId,
      ...(args.name ? { name: args.name } : {}),
      enabled: args.enabled ?? true,
      protocol: "openid-connect",
      publicClient,
      standardFlowEnabled: true,
      serviceAccountsEnabled:
        !publicClient && Boolean(args.serviceAccountsEnabled),
      redirectUris: [...(args.redirectUris ?? [])],
    },
    signal: args.signal,
    fetchFn: args.fetchFn,
  });

  return {
    id: extractLocationId(response.headers.get("location")),
    clientId: args.clientId,
  };
}

async function deleteClient(
  args: DeleteClientArgs,
): Promise<{ readonly deleted: boolean; readonly id: string }> {
  const encodedRealm = encodeURIComponent(args.realm);
  const encodedId = encodeURIComponent(args.id);
  await adminRequest({
    connection: args.connection,
    method: "DELETE",
    path: `/admin/realms/${encodedRealm}/clients/${encodedId}`,
    signal: args.signal,
    fetchFn: args.fetchFn,
  });
  return { deleted: true, id: args.id };
}

async function getClientSecret(
  args: GetClientSecretArgs,
): Promise<KeycloakClientSecret> {
  const encodedRealm = encodeURIComponent(args.realm);
  const encodedId = encodeURIComponent(args.id);
  const response = await adminRequest({
    connection: args.connection,
    method: "GET",
    path: `/admin/realms/${encodedRealm}/clients/${encodedId}/client-secret`,
    signal: args.signal,
    fetchFn: args.fetchFn,
  });
  const parsed: unknown = await response.json();
  if (!isPlainRecord(parsed)) {
    throw new PluginError(
      "INTERNAL",
      "Keycloak client-secret response was not a JSON object",
    );
  }
  return {
    type: readString(parsed, "type", "secret"),
    value: readString(parsed, "value"),
  };
}

export const keycloakClient = {
  resolveConnection,
  getAdminToken,
  listRealms,
  createRealm,
  listUsers,
  createUser,
  deleteUser,
  listClients,
  createClient,
  deleteClient,
  getClientSecret,
};
