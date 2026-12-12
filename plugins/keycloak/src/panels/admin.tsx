import { useAction, useCanAction, useComponent } from "@moonrake/plugin/react";
import {
  ActionButton,
  Button,
  DataTable,
  type DataTableColumn,
  EmptyState,
  ErrorState,
  Input,
  JsonViewer,
  SplitPane,
  StatusBadge,
} from "@moonrake/ui";
import { useCallback, useEffect, useMemo, useState } from "react";

interface RealmItem {
  readonly id: string;
  readonly realm: string;
  readonly displayName: string;
  readonly enabled: boolean;
  readonly registrationAllowed: boolean;
  readonly loginWithEmailAllowed: boolean;
}

interface UserItem {
  readonly id: string;
  readonly username: string;
  readonly email: string;
  readonly firstName: string;
  readonly lastName: string;
  readonly enabled: boolean;
  readonly emailVerified: boolean;
  readonly createdTimestamp?: number;
}

interface ClientItem {
  readonly id: string;
  readonly clientId: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly protocol: string;
  readonly publicClient: boolean;
  readonly serviceAccountsEnabled: boolean;
  readonly redirectUris: readonly string[];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(obj: Record<string, unknown>, key: string): string {
  const val = obj[key];
  return typeof val === "string" ? val : "";
}

function bool(
  obj: Record<string, unknown>,
  key: string,
  fallback = false,
): boolean {
  const val = obj[key];
  return typeof val === "boolean" ? val : fallback;
}

function strArray(
  obj: Record<string, unknown>,
  key: string,
): readonly string[] {
  const val = obj[key];
  if (!Array.isArray(val)) return [];
  return val.filter((item): item is string => typeof item === "string");
}

function parseRealmsResponse(raw: unknown): readonly RealmItem[] {
  if (!isPlainRecord(raw) || !Array.isArray(raw["realms"])) return [];
  const out: RealmItem[] = [];
  for (const item of raw["realms"]) {
    if (!isPlainRecord(item)) continue;
    const realm = str(item, "realm");
    if (!realm) continue;
    out.push({
      id: str(item, "id") || realm,
      realm,
      displayName: str(item, "displayName"),
      enabled: bool(item, "enabled", true),
      registrationAllowed: bool(item, "registrationAllowed"),
      loginWithEmailAllowed: bool(item, "loginWithEmailAllowed", true),
    });
  }
  return out;
}

function parseUsersResponse(raw: unknown): readonly UserItem[] {
  if (!isPlainRecord(raw) || !Array.isArray(raw["users"])) return [];
  const out: UserItem[] = [];
  for (const item of raw["users"]) {
    if (!isPlainRecord(item)) continue;
    const ts = item["createdTimestamp"];
    out.push({
      id: str(item, "id"),
      username: str(item, "username"),
      email: str(item, "email"),
      firstName: str(item, "firstName"),
      lastName: str(item, "lastName"),
      enabled: bool(item, "enabled", true),
      emailVerified: bool(item, "emailVerified"),
      createdTimestamp: typeof ts === "number" ? ts : undefined,
    });
  }
  return out;
}

function parseClientsResponse(raw: unknown): readonly ClientItem[] {
  if (!isPlainRecord(raw) || !Array.isArray(raw["clients"])) return [];
  const out: ClientItem[] = [];
  for (const item of raw["clients"]) {
    if (!isPlainRecord(item)) continue;
    out.push({
      id: str(item, "id"),
      clientId: str(item, "clientId"),
      name: str(item, "name"),
      enabled: bool(item, "enabled", true),
      protocol: str(item, "protocol") || "openid-connect",
      publicClient: bool(item, "publicClient"),
      serviceAccountsEnabled: bool(item, "serviceAccountsEnabled"),
      redirectUris: strArray(item, "redirectUris"),
    });
  }
  return out;
}

export default function KeycloakAdminPanel() {
  const { component } = useComponent();
  const canCreateRealm = useCanAction("create-realm");
  const canCreateUser = useCanAction("create-user");
  const canDeleteUser = useCanAction("delete-user");
  const canCreateClient = useCanAction("create-client");
  const canDeleteClient = useCanAction("delete-client");

  const [selectedRealm, setSelectedRealm] = useState<string>("");
  const [activeTab, setActiveTab] = useState<"users" | "clients">("users");
  const [inspectedRecord, setInspectedRecord] = useState<{
    readonly label: string;
    readonly value: unknown;
  } | null>(null);

  // Create realm form state
  const [newRealmName, setNewRealmName] = useState("");
  const [newRealmDisplayName, setNewRealmDisplayName] = useState("");

  // Create user form state
  const [newUsername, setNewUsername] = useState("");
  const [newEmail, setNewEmail] = useState("");
  const [newPassword, setNewPassword] = useState("");

  // Create client form state
  const [newClientId, setNewClientId] = useState("");
  const [newRedirectUri, setNewRedirectUri] = useState("");
  const [newPublicClient, setNewPublicClient] = useState(true);

  const listRealms = useAction<Record<string, never>, readonly RealmItem[]>(
    "list-realms",
    { parse: parseRealmsResponse },
  );
  const createRealm = useAction<{
    readonly realm: string;
    readonly displayName?: string;
    readonly enabled?: boolean;
  }>("create-realm");
  const listUsers = useAction<{ readonly realm: string }, readonly UserItem[]>(
    "list-users",
    { parse: parseUsersResponse },
  );
  const createUser = useAction<{
    readonly realm: string;
    readonly username: string;
    readonly email?: string;
    readonly password?: string;
  }>("create-user");
  const deleteUser = useAction<{
    readonly realm: string;
    readonly userId: string;
  }>("delete-user");
  const listClients = useAction<
    { readonly realm: string },
    readonly ClientItem[]
  >("list-clients", { parse: parseClientsResponse });
  const createClient = useAction<{
    readonly realm: string;
    readonly clientId: string;
    readonly publicClient?: boolean;
    readonly redirectUris?: readonly string[];
  }>("create-client");
  const deleteClient = useAction<{
    readonly realm: string;
    readonly id: string;
  }>("delete-client");

  const runListRealms = listRealms.run;
  const runListUsers = listUsers.run;
  const runListClients = listClients.run;

  const refreshRealms = useCallback(async () => {
    const realms = await runListRealms({});
    setSelectedRealm((prev) => {
      if (prev && realms.some((r) => r.realm === prev)) {
        return prev;
      }
      return realms[0]?.realm ?? "";
    });
  }, [runListRealms]);

  const refreshRealmEntities = useCallback(
    async (realmName: string) => {
      if (!realmName) return;
      await Promise.all([
        runListUsers({ realm: realmName }),
        runListClients({ realm: realmName }),
      ]);
    },
    [runListClients, runListUsers],
  );

  useEffect(() => {
    void refreshRealms();
  }, [refreshRealms]);

  useEffect(() => {
    if (selectedRealm) {
      void refreshRealmEntities(selectedRealm);
    }
  }, [refreshRealmEntities, selectedRealm]);

  const realms = listRealms.data ?? [];
  const users = listUsers.data ?? [];
  const clients = listClients.data ?? [];
  const activeRealmObj = useMemo(
    () => realms.find((r) => r.realm === selectedRealm),
    [realms, selectedRealm],
  );

  const userColumns = useMemo<readonly DataTableColumn<UserItem>[]>(() => {
    const cols: DataTableColumn<UserItem>[] = [
      {
        id: "username",
        header: "Username",
        accessor: (row) => row.username,
        sortable: true,
        cell: (row) => (
          <span className="font-mono font-medium">{row.username}</span>
        ),
      },
      {
        id: "email",
        header: "Email",
        accessor: (row) => row.email,
        sortable: true,
      },
      {
        id: "status",
        header: "Status",
        accessor: (row) => row.enabled,
        sortable: true,
        cell: (row) => (
          <StatusBadge tone={row.enabled ? "success" : "neutral"} size="sm" dot>
            {row.enabled ? "Enabled" : "Disabled"}
          </StatusBadge>
        ),
      },
    ];
    if (canDeleteUser) {
      cols.push({
        id: "actions",
        header: "",
        align: "right",
        cell: (row) => (
          <ActionButton
            variant="destructive"
            size="xs"
            confirm={{
              title: `Delete user "${row.username}"?`,
              description: `This permanently deletes user "${row.username}" from realm "${selectedRealm}".`,
              confirmLabel: "Delete",
            }}
            onAction={async () => {
              await deleteUser.run({
                realm: selectedRealm,
                userId: row.id,
              });
              await runListUsers({ realm: selectedRealm });
            }}
          >
            Delete
          </ActionButton>
        ),
      });
    }
    return cols;
  }, [canDeleteUser, deleteUser, runListUsers, selectedRealm]);

  const clientColumns = useMemo<readonly DataTableColumn<ClientItem>[]>(() => {
    const cols: DataTableColumn<ClientItem>[] = [
      {
        id: "clientId",
        header: "Client ID",
        accessor: (row) => row.clientId,
        sortable: true,
        cell: (row) => (
          <span className="font-mono font-medium">{row.clientId}</span>
        ),
      },
      {
        id: "type",
        header: "Access Type",
        accessor: (row) => (row.publicClient ? "Public" : "Confidential"),
        sortable: true,
        cell: (row) => (
          <StatusBadge tone={row.publicClient ? "info" : "warning"} size="sm">
            {row.publicClient ? "Public" : "Confidential"}
          </StatusBadge>
        ),
      },
      {
        id: "protocol",
        header: "Protocol",
        accessor: (row) => row.protocol,
        sortable: true,
        cell: (row) => (
          <span className="font-mono text-xs">{row.protocol}</span>
        ),
      },
      {
        id: "enabled",
        header: "Status",
        accessor: (row) => row.enabled,
        sortable: true,
        cell: (row) => (
          <StatusBadge tone={row.enabled ? "success" : "neutral"} size="sm" dot>
            {row.enabled ? "Enabled" : "Disabled"}
          </StatusBadge>
        ),
      },
    ];
    if (canDeleteClient) {
      cols.push({
        id: "actions",
        header: "",
        align: "right",
        cell: (row) => (
          <ActionButton
            variant="destructive"
            size="xs"
            confirm={{
              title: `Delete client "${row.clientId}"?`,
              description: `Applications using "${row.clientId}" in realm "${selectedRealm}" will no longer authenticate.`,
              confirmLabel: "Delete",
            }}
            onAction={async () => {
              await deleteClient.run({
                realm: selectedRealm,
                id: row.id,
              });
              await runListClients({ realm: selectedRealm });
            }}
          >
            Delete
          </ActionButton>
        ),
      });
    }
    return cols;
  }, [canDeleteClient, deleteClient, runListClients, selectedRealm]);

  const mutationError =
    createRealm.error ??
    createUser.error ??
    deleteUser.error ??
    createClient.error ??
    deleteClient.error;

  const leftPane = (
    <div className="flex h-full flex-col gap-3 p-3">
      <div className="flex items-center justify-between gap-2">
        <div>
          <h3 className="text-xs font-semibold tracking-wider text-muted-foreground uppercase">
            Realms
          </h3>
          <p className="text-[11px] text-muted-foreground">{component.name}</p>
        </div>
        <ActionButton
          variant="outline"
          size="xs"
          isLoading={listRealms.isLoading}
          loadingLabel="..."
          onAction={refreshRealms}
        >
          Refresh
        </ActionButton>
      </div>

      {listRealms.error && (
        <ErrorState
          title="Failed to load realms"
          error={listRealms.error}
          onRetry={() => {
            void refreshRealms();
          }}
          compact
        />
      )}

      <div className="flex flex-1 flex-col gap-1 overflow-auto">
        {realms.length === 0 && !listRealms.isLoading && !listRealms.error ? (
          <EmptyState title="No realms found" compact />
        ) : (
          realms.map((realm) => {
            const isActive = realm.realm === selectedRealm;
            return (
              <button
                key={realm.realm}
                type="button"
                onClick={() => {
                  setSelectedRealm(realm.realm);
                  setInspectedRecord({
                    label: `realm:${realm.realm}`,
                    value: realm,
                  });
                }}
                className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-md border px-2.5 py-2 text-left text-xs transition-colors ${
                  isActive
                    ? "border-primary bg-primary/10 text-foreground"
                    : "border-transparent hover:bg-muted/60 text-muted-foreground"
                }`}
              >
                <div className="min-w-0">
                  <div className="truncate font-mono font-medium text-foreground">
                    {realm.realm}
                  </div>
                  {realm.displayName && (
                    <div className="truncate text-[11px] text-muted-foreground">
                      {realm.displayName}
                    </div>
                  )}
                </div>
                <StatusBadge
                  tone={realm.enabled ? "success" : "neutral"}
                  size="sm"
                  dot
                >
                  {realm.enabled ? "On" : "Off"}
                </StatusBadge>
              </button>
            );
          })
        )}
      </div>

      {canCreateRealm && (
        <div className="space-y-2 border-t border-border pt-3">
          <div className="text-xs font-medium text-foreground">
            Create Realm
          </div>
          <Input
            value={newRealmName}
            onChange={(e) => setNewRealmName(e.target.value)}
            placeholder="realm-id"
            className="font-mono text-xs"
          />
          <Input
            value={newRealmDisplayName}
            onChange={(e) => setNewRealmDisplayName(e.target.value)}
            placeholder="Display name (optional)"
            className="text-xs"
          />
          <ActionButton
            size="sm"
            className="w-full"
            isLoading={createRealm.isLoading}
            isDisabled={newRealmName.trim().length === 0}
            loadingLabel="Creating..."
            onAction={async () => {
              const realmId = newRealmName.trim();
              if (!realmId) return;
              await createRealm.run({
                realm: realmId,
                displayName: newRealmDisplayName.trim() || undefined,
                enabled: true,
              });
              setNewRealmName("");
              setNewRealmDisplayName("");
              await refreshRealms();
              setSelectedRealm(realmId);
            }}
          >
            Create Realm
          </ActionButton>
        </div>
      )}
    </div>
  );

  const rightPane = (
    <div className="flex h-full flex-col gap-4 overflow-auto p-4">
      {!selectedRealm ? (
        <EmptyState
          title="Select a realm"
          description="Choose a Keycloak realm from the left sidebar to manage its users and OIDC clients."
        />
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="flex items-center gap-2">
                <h2 className="font-mono text-base font-semibold">
                  {selectedRealm}
                </h2>
                {activeRealmObj && (
                  <StatusBadge
                    tone={activeRealmObj.enabled ? "success" : "neutral"}
                    size="sm"
                    dot
                  >
                    {activeRealmObj.enabled ? "Enabled" : "Disabled"}
                  </StatusBadge>
                )}
              </div>
              <p className="text-xs text-muted-foreground">
                {users.length} users · {clients.length} clients
              </p>
            </div>

            <div className="flex items-center gap-1.5">
              <Button
                variant={activeTab === "users" ? "default" : "outline"}
                size="sm"
                onPress={() => setActiveTab("users")}
              >
                Users ({users.length})
              </Button>
              <Button
                variant={activeTab === "clients" ? "default" : "outline"}
                size="sm"
                onPress={() => setActiveTab("clients")}
              >
                Clients ({clients.length})
              </Button>
              <ActionButton
                variant="outline"
                size="sm"
                isLoading={listUsers.isLoading || listClients.isLoading}
                onAction={() => refreshRealmEntities(selectedRealm)}
              >
                Refresh
              </ActionButton>
            </div>
          </div>

          {mutationError && (
            <ErrorState title="Action failed" error={mutationError} compact />
          )}

          {activeTab === "users" ? (
            <div className="flex flex-col gap-3">
              {listUsers.error && (
                <ErrorState
                  title="Failed to load users"
                  error={listUsers.error}
                  onRetry={() => {
                    void runListUsers({ realm: selectedRealm });
                  }}
                  compact
                />
              )}

              {canCreateUser && (
                <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-card p-2.5">
                  <Input
                    value={newUsername}
                    onChange={(e) => setNewUsername(e.target.value)}
                    placeholder="username"
                    className="min-w-32 flex-1 font-mono text-xs"
                  />
                  <Input
                    value={newEmail}
                    onChange={(e) => setNewEmail(e.target.value)}
                    placeholder="email@example.com"
                    className="min-w-40 flex-1 text-xs"
                  />
                  <Input
                    type="password"
                    value={newPassword}
                    onChange={(e) => setNewPassword(e.target.value)}
                    placeholder="initial password"
                    className="min-w-36 flex-1 text-xs"
                  />
                  <ActionButton
                    size="sm"
                    isLoading={createUser.isLoading}
                    isDisabled={newUsername.trim().length === 0}
                    loadingLabel="Adding..."
                    onAction={async () => {
                      const username = newUsername.trim();
                      if (!username) return;
                      await createUser.run({
                        realm: selectedRealm,
                        username,
                        email: newEmail.trim() || undefined,
                        password: newPassword || undefined,
                      });
                      setNewUsername("");
                      setNewEmail("");
                      setNewPassword("");
                      await runListUsers({ realm: selectedRealm });
                    }}
                  >
                    Add User
                  </ActionButton>
                </div>
              )}

              <DataTable
                data={users}
                columns={userColumns}
                getRowId={(row) => row.id || row.username}
                searchable
                searchPlaceholder="Filter users..."
                isLoading={listUsers.isLoading && users.length === 0}
                onRowClick={(row) =>
                  setInspectedRecord({
                    label: `user:${row.username}`,
                    value: row,
                  })
                }
                emptyTitle="No users in this realm"
                emptyDescription="Create a user above to add accounts to this realm."
                compact
              />
            </div>
          ) : (
            <div className="flex flex-col gap-3">
              {listClients.error && (
                <ErrorState
                  title="Failed to load clients"
                  error={listClients.error}
                  onRetry={() => {
                    void runListClients({ realm: selectedRealm });
                  }}
                  compact
                />
              )}

              {canCreateClient && (
                <div className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-card p-2.5">
                  <Input
                    value={newClientId}
                    onChange={(e) => setNewClientId(e.target.value)}
                    placeholder="client-id"
                    className="min-w-32 flex-1 font-mono text-xs"
                  />
                  <Input
                    value={newRedirectUri}
                    onChange={(e) => setNewRedirectUri(e.target.value)}
                    placeholder="https://app.example.com/*"
                    className="min-w-48 flex-1 font-mono text-xs"
                  />
                  <label className="inline-flex cursor-pointer items-center gap-1.5 px-1 text-xs text-muted-foreground">
                    <input
                      type="checkbox"
                      checked={newPublicClient}
                      onChange={(e) => setNewPublicClient(e.target.checked)}
                      className="size-3.5 cursor-pointer rounded border-border accent-primary"
                    />
                    Public
                  </label>
                  <ActionButton
                    size="sm"
                    isLoading={createClient.isLoading}
                    isDisabled={newClientId.trim().length === 0}
                    loadingLabel="Adding..."
                    onAction={async () => {
                      const clientId = newClientId.trim();
                      if (!clientId) return;
                      const redirectUris = newRedirectUri.trim()
                        ? [newRedirectUri.trim()]
                        : [];
                      await createClient.run({
                        realm: selectedRealm,
                        clientId,
                        publicClient: newPublicClient,
                        redirectUris,
                      });
                      setNewClientId("");
                      setNewRedirectUri("");
                      await runListClients({ realm: selectedRealm });
                    }}
                  >
                    Add Client
                  </ActionButton>
                </div>
              )}

              <DataTable
                data={clients}
                columns={clientColumns}
                getRowId={(row) => row.id || row.clientId}
                searchable
                searchPlaceholder="Filter clients..."
                isLoading={listClients.isLoading && clients.length === 0}
                onRowClick={(row) =>
                  setInspectedRecord({
                    label: `client:${row.clientId}`,
                    value: row,
                  })
                }
                emptyTitle="No clients in this realm"
                emptyDescription="Create an OIDC client above to connect applications."
                compact
              />
            </div>
          )}

          {inspectedRecord && (
            <JsonViewer
              rootName={inspectedRecord.label}
              value={inspectedRecord.value}
              defaultExpandedDepth={2}
              searchable
              copyable
            />
          )}
        </>
      )}
    </div>
  );

  return (
    <div className="h-[640px] w-full overflow-hidden rounded-lg border border-border bg-background">
      <SplitPane
        direction="horizontal"
        defaultSize={26}
        minSize={18}
        maxSize={45}
        first={leftPane}
        second={rightPane}
      />
    </div>
  );
}
