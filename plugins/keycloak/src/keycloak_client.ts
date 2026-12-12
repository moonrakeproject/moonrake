import KcAdminClient, { NetworkError } from "@keycloak/keycloak-admin-client";
import { PluginError } from "@moonrake/plugin";

export type KeycloakRealmRep = Awaited<
  ReturnType<KcAdminClient["realms"]["find"]>
>[number];
export type KeycloakUserRep = Awaited<
  ReturnType<KcAdminClient["users"]["find"]>
>[number];
export type KeycloakClientRep = Awaited<
  ReturnType<KcAdminClient["clients"]["find"]>
>[number];
export type KeycloakCredentialRep = Awaited<
  ReturnType<KcAdminClient["clients"]["getClientSecret"]>
>;

export interface KeycloakAdminApi {
  readonly realms: {
    readonly find: () => Promise<KeycloakRealmRep[]>;
    readonly create: (
      payload: KeycloakRealmRep,
    ) => Promise<{ realmName: string }>;
  };
  readonly users: {
    readonly find: (payload: {
      realm: string;
      search?: string;
      max?: number;
    }) => Promise<KeycloakUserRep[]>;
    readonly create: (
      payload: KeycloakUserRep & { realm: string },
    ) => Promise<{ id: string }>;
    readonly del: (payload: { realm: string; id: string }) => Promise<void>;
  };
  readonly clients: {
    readonly find: (payload: {
      realm: string;
      clientId?: string;
    }) => Promise<KeycloakClientRep[]>;
    readonly create: (
      payload: KeycloakClientRep & { realm: string },
    ) => Promise<{ id: string }>;
    readonly del: (payload: { realm: string; id: string }) => Promise<void>;
    readonly getClientSecret: (payload: {
      realm: string;
      id: string;
    }) => Promise<KeycloakCredentialRep>;
  };
}

export interface KeycloakConnection {
  readonly baseUrl: string;
  readonly adminUser: string;
  readonly adminPassword: string;
}

export type KeycloakClientFactory = (
  connection: KeycloakConnection,
) => Promise<KeycloakAdminApi>;

export interface ResolveKeycloakConnectionArgs {
  readonly outputs: Readonly<Record<string, string>>;
  readonly settings: Readonly<Record<string, unknown>>;
  readonly requireOutput?: (
    key: "KEYCLOAK_INTERNAL_URL" | "KEYCLOAK_ADMIN_PASSWORD",
  ) => string;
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

export interface ListRealmsArgs {
  readonly connection: KeycloakConnection;
  readonly client?: KeycloakAdminApi;
}

export interface CreateRealmArgs {
  readonly connection: KeycloakConnection;
  readonly client?: KeycloakAdminApi;
  readonly realm: string;
  readonly displayName?: string;
  readonly enabled?: boolean;
}

export interface ListUsersArgs {
  readonly connection: KeycloakConnection;
  readonly client?: KeycloakAdminApi;
  readonly realm: string;
  readonly search?: string;
  readonly max?: number;
}

export interface CreateUserArgs {
  readonly connection: KeycloakConnection;
  readonly client?: KeycloakAdminApi;
  readonly realm: string;
  readonly username: string;
  readonly email?: string;
  readonly firstName?: string;
  readonly lastName?: string;
  readonly password?: string;
  readonly temporaryPassword?: boolean;
  readonly enabled?: boolean;
  readonly emailVerified?: boolean;
}

export interface DeleteUserArgs {
  readonly connection: KeycloakConnection;
  readonly client?: KeycloakAdminApi;
  readonly realm: string;
  readonly userId: string;
}

export interface ListClientsArgs {
  readonly connection: KeycloakConnection;
  readonly client?: KeycloakAdminApi;
  readonly realm: string;
  readonly clientId?: string;
}

export interface CreateClientArgs {
  readonly connection: KeycloakConnection;
  readonly client?: KeycloakAdminApi;
  readonly realm: string;
  readonly clientId: string;
  readonly name?: string;
  readonly publicClient?: boolean;
  readonly serviceAccountsEnabled?: boolean;
  readonly redirectUris?: readonly string[];
  readonly enabled?: boolean;
}

export interface DeleteClientArgs {
  readonly connection: KeycloakConnection;
  readonly client?: KeycloakAdminApi;
  readonly realm: string;
  readonly id: string;
}

export interface GetClientSecretArgs {
  readonly connection: KeycloakConnection;
  readonly client?: KeycloakAdminApi;
  readonly realm: string;
  readonly id: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function trimTrailingSlash(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

function extractKeycloakErrorMessage(data: unknown): string | undefined {
  if (typeof data === "string" && data.trim().length > 0) {
    return data.trim();
  }
  if (!isPlainRecord(data)) {
    return undefined;
  }
  for (const key of ["errorMessage", "error_description", "error"]) {
    const val = data[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

function mapKeycloakError(err: unknown): PluginError {
  if (err instanceof PluginError) {
    return err;
  }
  if (err instanceof NetworkError) {
    const detail = extractKeycloakErrorMessage(err.responseData) ?? err.message;
    return PluginError.fromHttpStatus(
      err.response.status,
      `Keycloak Admin API error (${err.response.status}): ${detail}`,
      { cause: err },
    );
  }
  return PluginError.fromError(err, "Keycloak request failed");
}

function resolveConnection(
  args: ResolveKeycloakConnectionArgs,
): KeycloakConnection {
  const rawUrl =
    args.outputs["KEYCLOAK_INTERNAL_URL"]?.trim() ||
    args.outputs["KEYCLOAK_URL"]?.trim() ||
    (args.requireOutput ? args.requireOutput("KEYCLOAK_INTERNAL_URL") : "");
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
  const adminPassword = args.requireOutput
    ? args.requireOutput("KEYCLOAK_ADMIN_PASSWORD")
    : (args.outputs["KEYCLOAK_ADMIN_PASSWORD"] ?? "");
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

async function createSdkClient(
  connection: KeycloakConnection,
): Promise<KeycloakAdminApi> {
  const kc = new KcAdminClient({
    baseUrl: connection.baseUrl,
    realmName: "master",
  });
  try {
    await kc.auth({
      grantType: "password",
      clientId: "admin-cli",
      username: connection.adminUser,
      password: connection.adminPassword,
    });
  } catch (err) {
    throw mapKeycloakError(err);
  }
  return kc;
}

let activeClientFactory: KeycloakClientFactory = createSdkClient;

function setClientFactory(factory: KeycloakClientFactory): void {
  activeClientFactory = factory;
}

function resetClientFactory(): void {
  activeClientFactory = createSdkClient;
}

function getClientFactory(): KeycloakClientFactory {
  return activeClientFactory;
}

async function resolveClient(args: {
  readonly connection: KeycloakConnection;
  readonly client?: KeycloakAdminApi;
}): Promise<KeycloakAdminApi> {
  if (args.client !== undefined) {
    return args.client;
  }
  return await activeClientFactory(args.connection);
}

function mapRealm(raw: KeycloakRealmRep): KeycloakRealm | undefined {
  const realm = raw.realm ?? "";
  if (realm.length === 0) return undefined;
  return {
    id: raw.id ?? realm,
    realm,
    displayName: raw.displayName ?? "",
    enabled: raw.enabled ?? true,
    registrationAllowed: raw.registrationAllowed ?? false,
    loginWithEmailAllowed: raw.loginWithEmailAllowed ?? true,
  };
}

function mapUser(raw: KeycloakUserRep): KeycloakUser | undefined {
  const id = raw.id ?? "";
  const username = raw.username ?? "";
  if (id.length === 0 && username.length === 0) return undefined;
  return {
    id,
    username,
    email: raw.email ?? "",
    firstName: raw.firstName ?? "",
    lastName: raw.lastName ?? "",
    enabled: raw.enabled ?? true,
    emailVerified: raw.emailVerified ?? false,
    createdTimestamp:
      typeof raw.createdTimestamp === "number" &&
      Number.isFinite(raw.createdTimestamp)
        ? raw.createdTimestamp
        : undefined,
  };
}

function mapClient(raw: KeycloakClientRep): KeycloakClient | undefined {
  const id = raw.id ?? "";
  const clientId = raw.clientId ?? "";
  if (id.length === 0 && clientId.length === 0) return undefined;
  return {
    id,
    clientId,
    name: raw.name ?? "",
    enabled: raw.enabled ?? true,
    protocol: raw.protocol ?? "openid-connect",
    publicClient: raw.publicClient ?? false,
    serviceAccountsEnabled: raw.serviceAccountsEnabled ?? false,
    redirectUris: Array.isArray(raw.redirectUris)
      ? raw.redirectUris.filter((u): u is string => typeof u === "string")
      : [],
  };
}

async function listRealms(
  args: ListRealmsArgs,
): Promise<readonly KeycloakRealm[]> {
  try {
    const kc = await resolveClient(args);
    const rawRealms = await kc.realms.find();
    const realms: KeycloakRealm[] = [];
    for (const item of rawRealms) {
      const mapped = mapRealm(item);
      if (mapped !== undefined) {
        realms.push(mapped);
      }
    }
    return realms;
  } catch (err) {
    throw mapKeycloakError(err);
  }
}

async function createRealm(
  args: CreateRealmArgs,
): Promise<{ readonly realm: string; readonly enabled: boolean }> {
  const enabled = args.enabled ?? true;
  try {
    const kc = await resolveClient(args);
    await kc.realms.create({
      realm: args.realm,
      ...(args.displayName ? { displayName: args.displayName } : {}),
      enabled,
    });
    return { realm: args.realm, enabled };
  } catch (err) {
    throw mapKeycloakError(err);
  }
}

async function listUsers(
  args: ListUsersArgs,
): Promise<readonly KeycloakUser[]> {
  try {
    const kc = await resolveClient(args);
    const rawUsers = await kc.users.find({
      realm: args.realm,
      ...(args.search && args.search.trim().length > 0
        ? { search: args.search.trim() }
        : {}),
      ...(args.max !== undefined ? { max: args.max } : {}),
    });
    const users: KeycloakUser[] = [];
    for (const item of rawUsers) {
      const mapped = mapUser(item);
      if (mapped !== undefined) {
        users.push(mapped);
      }
    }
    return users;
  } catch (err) {
    throw mapKeycloakError(err);
  }
}

async function createUser(
  args: CreateUserArgs,
): Promise<{ readonly id: string; readonly username: string }> {
  try {
    const kc = await resolveClient(args);
    const created = await kc.users.create({
      realm: args.realm,
      username: args.username,
      enabled: args.enabled ?? true,
      emailVerified: args.emailVerified ?? false,
      ...(args.email ? { email: args.email } : {}),
      ...(args.firstName ? { firstName: args.firstName } : {}),
      ...(args.lastName ? { lastName: args.lastName } : {}),
      ...(args.password
        ? {
            credentials: [
              {
                type: "password",
                value: args.password,
                temporary: args.temporaryPassword ?? false,
              },
            ],
          }
        : {}),
    });
    return {
      id: created.id,
      username: args.username,
    };
  } catch (err) {
    throw mapKeycloakError(err);
  }
}

async function deleteUser(
  args: DeleteUserArgs,
): Promise<{ readonly deleted: boolean; readonly userId: string }> {
  try {
    const kc = await resolveClient(args);
    await kc.users.del({
      realm: args.realm,
      id: args.userId,
    });
    return { deleted: true, userId: args.userId };
  } catch (err) {
    throw mapKeycloakError(err);
  }
}

async function listClients(
  args: ListClientsArgs,
): Promise<readonly KeycloakClient[]> {
  try {
    const kc = await resolveClient(args);
    const rawClients = await kc.clients.find({
      realm: args.realm,
      ...(args.clientId && args.clientId.trim().length > 0
        ? { clientId: args.clientId.trim() }
        : {}),
    });
    const clients: KeycloakClient[] = [];
    for (const item of rawClients) {
      const mapped = mapClient(item);
      if (mapped !== undefined) {
        clients.push(mapped);
      }
    }
    return clients;
  } catch (err) {
    throw mapKeycloakError(err);
  }
}

async function createClient(
  args: CreateClientArgs,
): Promise<{ readonly id: string; readonly clientId: string }> {
  const publicClient = args.publicClient ?? false;
  try {
    const kc = await resolveClient(args);
    const created = await kc.clients.create({
      realm: args.realm,
      clientId: args.clientId,
      ...(args.name ? { name: args.name } : {}),
      enabled: args.enabled ?? true,
      protocol: "openid-connect",
      publicClient,
      standardFlowEnabled: true,
      serviceAccountsEnabled:
        !publicClient && Boolean(args.serviceAccountsEnabled),
      redirectUris: [...(args.redirectUris ?? [])],
    });
    return {
      id: created.id,
      clientId: args.clientId,
    };
  } catch (err) {
    throw mapKeycloakError(err);
  }
}

async function deleteClient(
  args: DeleteClientArgs,
): Promise<{ readonly deleted: boolean; readonly id: string }> {
  try {
    const kc = await resolveClient(args);
    await kc.clients.del({
      realm: args.realm,
      id: args.id,
    });
    return { deleted: true, id: args.id };
  } catch (err) {
    throw mapKeycloakError(err);
  }
}

async function getClientSecret(
  args: GetClientSecretArgs,
): Promise<KeycloakClientSecret> {
  try {
    const kc = await resolveClient(args);
    const secret = await kc.clients.getClientSecret({
      realm: args.realm,
      id: args.id,
    });
    return {
      type: secret.type ?? "secret",
      value: secret.value ?? "",
    };
  } catch (err) {
    throw mapKeycloakError(err);
  }
}

export const keycloakClient = {
  resolveConnection,
  createAdminClient: createSdkClient,
  setClientFactory,
  resetClientFactory,
  getClientFactory,
  mapError: mapKeycloakError,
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
