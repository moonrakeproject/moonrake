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
import { useEffect, useMemo, useState } from "react";
import { api } from "../../api.ts";

export default function KeycloakAdminPanel() {
  const { component } = api.useComponent("keycloak");
  const utils = api.useUtils();
  const canCreateRealm = api.keycloak.realms.create.useCan();
  const canCreateUser = api.keycloak.users.create.useCan();
  const canDeleteUser = api.keycloak.users.del.useCan();
  const canCreateClient = api.keycloak.clients.create.useCan();
  const canDeleteClient = api.keycloak.clients.del.useCan();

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

  const realmsQuery = api.keycloak.realms.list.useQuery();
  const realms = realmsQuery.data?.realms ?? [];

  useEffect(() => {
    if (realms.length === 0) return;
    setSelectedRealm((prev) =>
      prev && realms.some((r) => r.realm === prev)
        ? prev
        : (realms[0]?.realm ?? ""),
    );
  }, [realms]);

  const usersQuery = api.keycloak.users.list.useQuery(
    { realm: selectedRealm },
    { enabled: selectedRealm.length > 0 },
  );
  const clientsQuery = api.keycloak.clients.list.useQuery(
    { realm: selectedRealm },
    { enabled: selectedRealm.length > 0 },
  );

  const createRealm = api.keycloak.realms.create.useMutation({
    onSuccess: (created) => {
      setNewRealmName("");
      setNewRealmDisplayName("");
      utils.keycloak.realms.list.invalidate();
      setSelectedRealm(created.realm);
    },
  });
  const createUser = api.keycloak.users.create.useMutation({
    onSuccess: () => {
      setNewUsername("");
      setNewEmail("");
      setNewPassword("");
      utils.keycloak.users.list.invalidate();
    },
  });
  const deleteUser = api.keycloak.users.del.useMutation({
    onSuccess: () => {
      utils.keycloak.users.list.invalidate();
    },
  });
  const createClient = api.keycloak.clients.create.useMutation({
    onSuccess: () => {
      setNewClientId("");
      setNewRedirectUri("");
      utils.keycloak.clients.list.invalidate();
    },
  });
  const deleteClient = api.keycloak.clients.del.useMutation({
    onSuccess: () => {
      utils.keycloak.clients.list.invalidate();
    },
  });

  const users = usersQuery.data?.users ?? [];
  const clients = clientsQuery.data?.clients ?? [];
  type UserRow = (typeof users)[number];
  type ClientRow = (typeof clients)[number];

  const activeRealmObj = useMemo(
    () => realms.find((r) => r.realm === selectedRealm),
    [realms, selectedRealm],
  );

  const userColumns = useMemo<readonly DataTableColumn<UserRow>[]>(() => {
    const cols: DataTableColumn<UserRow>[] = [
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
              try {
                await deleteUser.mutateAsync({
                  realm: selectedRealm,
                  userId: row.id,
                });
              } catch {
                // Error surfaced via mutationError.
              }
            }}
          >
            Delete
          </ActionButton>
        ),
      });
    }
    return cols;
  }, [canDeleteUser, deleteUser, selectedRealm]);

  const clientColumns = useMemo<readonly DataTableColumn<ClientRow>[]>(() => {
    const cols: DataTableColumn<ClientRow>[] = [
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
              try {
                await deleteClient.mutateAsync({
                  realm: selectedRealm,
                  id: row.id,
                });
              } catch {
                // Error surfaced via mutationError.
              }
            }}
          >
            Delete
          </ActionButton>
        ),
      });
    }
    return cols;
  }, [canDeleteClient, deleteClient, selectedRealm]);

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
          <p className="text-[11px] text-muted-foreground">{component}</p>
        </div>
        <ActionButton
          variant="outline"
          size="xs"
          isLoading={realmsQuery.isFetching}
          loadingLabel="..."
          onAction={async () => {
            await realmsQuery.refetch();
          }}
        >
          Refresh
        </ActionButton>
      </div>

      {realmsQuery.error && (
        <ErrorState
          title="Failed to load realms"
          error={realmsQuery.error}
          onRetry={() => {
            void realmsQuery.refetch();
          }}
          compact
        />
      )}

      <div className="flex flex-1 flex-col gap-1 overflow-auto">
        {realms.length === 0 && !realmsQuery.isLoading && !realmsQuery.error ? (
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
            isLoading={createRealm.isPending}
            isDisabled={newRealmName.trim().length === 0}
            loadingLabel="Creating..."
            onAction={async () => {
              const realmId = newRealmName.trim();
              if (!realmId) return;
              try {
                await createRealm.mutateAsync({
                  realm: realmId,
                  displayName: newRealmDisplayName.trim() || undefined,
                  enabled: true,
                });
              } catch {
                // Error surfaced via mutationError.
              }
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
                isLoading={usersQuery.isFetching || clientsQuery.isFetching}
                onAction={async () => {
                  await Promise.all([
                    usersQuery.refetch(),
                    clientsQuery.refetch(),
                  ]);
                }}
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
              {usersQuery.error && (
                <ErrorState
                  title="Failed to load users"
                  error={usersQuery.error}
                  onRetry={() => {
                    void usersQuery.refetch();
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
                    isLoading={createUser.isPending}
                    isDisabled={newUsername.trim().length === 0}
                    loadingLabel="Adding..."
                    onAction={async () => {
                      const username = newUsername.trim();
                      if (!username) return;
                      try {
                        await createUser.mutateAsync({
                          realm: selectedRealm,
                          username,
                          email: newEmail.trim() || undefined,
                          password: newPassword || undefined,
                        });
                      } catch {
                        // Error surfaced via mutationError.
                      }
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
                isLoading={usersQuery.isLoading && users.length === 0}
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
              {clientsQuery.error && (
                <ErrorState
                  title="Failed to load clients"
                  error={clientsQuery.error}
                  onRetry={() => {
                    void clientsQuery.refetch();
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
                    isLoading={createClient.isPending}
                    isDisabled={newClientId.trim().length === 0}
                    loadingLabel="Adding..."
                    onAction={async () => {
                      const clientId = newClientId.trim();
                      if (!clientId) return;
                      const redirectUris = newRedirectUri.trim()
                        ? [newRedirectUri.trim()]
                        : [];
                      try {
                        await createClient.mutateAsync({
                          realm: selectedRealm,
                          clientId,
                          publicClient: newPublicClient,
                          redirectUris,
                        });
                      } catch {
                        // Error surfaced via mutationError.
                      }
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
                isLoading={clientsQuery.isLoading && clients.length === 0}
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
