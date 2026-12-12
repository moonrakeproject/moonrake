import {
  Button,
  DataTable,
  type DataTableColumn,
  EmptyState,
  ErrorState,
  StatusBadge,
  Tooltip,
  TooltipTrigger,
} from "@moonrake/ui";
import { useQuery } from "@tanstack/react-query";
import {
  ArrowUpCircleIcon,
  FolderCogIcon,
  GlobeIcon,
  PlusIcon,
  PuzzleIcon,
  Trash2Icon,
} from "lucide-react";
import { useMemo, useState } from "react";
import * as api from "@/lib/api";
import { useGlobalCan } from "@/lib/auth";
import { InstallPluginDialog } from "./install-plugin-dialog";
import { pluginUtils } from "./plugin-utils";
import { RemovePluginDialog } from "./remove-plugin-dialog";
import { ScopePluginDialog } from "./scope-plugin-dialog";

export default function Plugins() {
  const canGlobal = useGlobalCan();
  const canList = canGlobal("plugins.list");
  const canManage = canGlobal("plugins.manage");

  const pluginsQuery = useQuery({
    ...api.plugins.list(),
    enabled: canList,
  });

  const [installOpen, setInstallOpen] = useState(false);
  const [updatingPlugin, setUpdatingPlugin] = useState<api.Plugin | null>(null);
  const [scopingPlugin, setScopingPlugin] = useState<api.Plugin | null>(null);
  const [removingPlugin, setRemovingPlugin] = useState<api.Plugin | null>(null);

  const columns = useMemo<DataTableColumn<api.Plugin>[]>(() => {
    const cols: DataTableColumn<api.Plugin>[] = [
      {
        id: "name",
        header: "Plugin",
        sortable: true,
        accessor: (row) => `${row.name} ${row.ref}`,
        sortValue: (row) => row.name,
        cell: (row) => (
          <div className="min-w-0 space-y-0.5">
            <div className="flex items-center gap-1.5">
              <span className="truncate font-medium text-foreground">
                {row.name}
              </span>
              {!row.enabled && (
                <StatusBadge tone="neutral" size="sm">
                  Disabled
                </StatusBadge>
              )}
            </div>
            <div
              className="max-w-64 truncate font-mono text-[11px] text-muted-foreground"
              title={row.ref}
            >
              {row.ref}
            </div>
          </div>
        ),
      },
      {
        id: "status",
        header: "Status",
        sortable: true,
        accessor: (row) => row.status.phase,
        cell: (row) => {
          const meta = pluginUtils.getPhaseMeta(row.status.phase);
          const conditionMsg = pluginUtils.getLatestConditionMessage(
            row.status.conditions,
          );
          const badge = (
            <StatusBadge
              tone={meta.tone}
              size="sm"
              dot={meta.dot}
              pulse={meta.pulse}
              data-testid={`plugin-status-${row.name}`}
            >
              {meta.label}
            </StatusBadge>
          );
          if (conditionMsg && row.status.phase !== "Ready") {
            return (
              <TooltipTrigger delay={200}>
                <span className="inline-flex">{badge}</span>
                <Tooltip placement="top" className="max-w-xs">
                  {conditionMsg}
                </Tooltip>
              </TooltipTrigger>
            );
          }
          return badge;
        },
      },
      {
        id: "version",
        header: "Version",
        sortable: true,
        accessor: (row) => row.status.version ?? "",
        cell: (row) => {
          const shortDigest = pluginUtils.formatShortDigest(
            row.status.resolvedDigest,
          );
          if (!row.status.version && !shortDigest) {
            return <span className="text-muted-foreground">—</span>;
          }
          return (
            <div className="space-y-0.5">
              <div className="font-mono text-xs text-foreground">
                {row.status.version ?? "—"}
              </div>
              {shortDigest && (
                <div
                  className="font-mono text-[11px] text-muted-foreground"
                  title={row.status.resolvedDigest}
                >
                  {shortDigest}
                </div>
              )}
            </div>
          );
        },
      },
      {
        id: "scope",
        header: "Scope",
        accessor: (row) =>
          row.scope.type === "Cluster"
            ? "Cluster"
            : (row.scope.projects ?? []).join(", "),
        cell: (row) => {
          if (row.scope.type === "Cluster") {
            return (
              <StatusBadge tone="info" size="sm">
                <GlobeIcon className="size-3" />
                Cluster
              </StatusBadge>
            );
          }
          const scopedProjects = row.scope.projects ?? [];
          if (scopedProjects.length === 0) {
            return (
              <StatusBadge tone="neutral" size="sm">
                No projects
              </StatusBadge>
            );
          }
          const visible = scopedProjects.slice(0, 2);
          const remaining = scopedProjects.length - visible.length;
          return (
            <div className="flex flex-wrap items-center gap-1">
              {visible.map((proj) => (
                <span
                  key={proj}
                  className="inline-flex items-center rounded-md border border-border bg-muted/50 px-1.5 py-0.5 font-mono text-[11px] text-foreground"
                >
                  {proj}
                </span>
              ))}
              {remaining > 0 && (
                <TooltipTrigger delay={200}>
                  <span className="inline-flex cursor-default items-center rounded-md border border-border bg-muted/40 px-1.5 py-0.5 text-[11px] text-muted-foreground">
                    +{remaining}
                  </span>
                  <Tooltip placement="top">
                    {scopedProjects.join(", ")}
                  </Tooltip>
                </TooltipTrigger>
              )}
            </div>
          );
        },
      },
      {
        id: "contributes",
        header: "Contributes",
        filterable: false,
        cell: (row) => {
          const componentTypeCount = row.status.componentTypes?.length ?? 0;
          const panelCount = row.status.panels?.length ?? 0;
          const actionCount = row.status.actions?.length ?? 0;

          if (
            componentTypeCount === 0 &&
            panelCount === 0 &&
            actionCount === 0
          ) {
            return <span className="text-muted-foreground">—</span>;
          }

          return (
            <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground tabular-nums">
              <span className="rounded border border-border bg-muted/40 px-1.5 py-0.5">
                {componentTypeCount}{" "}
                {componentTypeCount === 1 ? "type" : "types"}
              </span>
              <span className="rounded border border-border bg-muted/40 px-1.5 py-0.5">
                {panelCount} {panelCount === 1 ? "panel" : "panels"}
              </span>
              <span className="rounded border border-border bg-muted/40 px-1.5 py-0.5">
                {actionCount} {actionCount === 1 ? "action" : "actions"}
              </span>
            </div>
          );
        },
      },
      {
        id: "capabilities",
        header: "Capabilities",
        accessor: (row) => (row.approvedCapabilities ?? []).join(", "),
        cell: (row) => {
          const caps = row.approvedCapabilities ?? [];
          if (caps.length === 0) {
            return <span className="text-muted-foreground">—</span>;
          }
          return (
            <div className="flex flex-wrap items-center gap-1">
              {caps.map((cap) => {
                const meta = pluginUtils.getCapabilityMeta(cap);
                return (
                  <TooltipTrigger key={cap} delay={200}>
                    <span className="inline-flex">
                      <StatusBadge
                        tone={meta.mutating ? "warning" : "info"}
                        size="sm"
                      >
                        <span className="font-mono">{cap}</span>
                      </StatusBadge>
                    </span>
                    <Tooltip placement="top">{meta.description}</Tooltip>
                  </TooltipTrigger>
                );
              })}
            </div>
          );
        },
      },
    ];

    if (canManage) {
      cols.push({
        id: "actions",
        header: "",
        align: "right",
        filterable: false,
        cell: (row) => (
          <div className="flex items-center justify-end gap-1">
            <Button
              size="xs"
              variant="outline"
              onPress={() => setUpdatingPlugin(row)}
              data-testid={`plugin-update-${row.name}`}
            >
              <ArrowUpCircleIcon className="size-3" />
              Update
            </Button>
            <Button
              size="xs"
              variant="outline"
              onPress={() => setScopingPlugin(row)}
              data-testid={`plugin-scope-${row.name}`}
            >
              <FolderCogIcon className="size-3" />
              Scope
            </Button>
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={`Remove ${row.name}`}
              className="text-muted-foreground hover:text-destructive"
              onPress={() => setRemovingPlugin(row)}
              data-testid={`plugin-remove-${row.name}`}
            >
              <Trash2Icon className="size-3.5" />
            </Button>
          </div>
        ),
      });
    }

    return cols;
  }, [canManage]);

  if (!canList) {
    return (
      <ErrorState
        title="Access denied"
        message="You need permission to view installed plugins."
      />
    );
  }

  const plugins = pluginsQuery.data ?? [];

  return (
    <div className="space-y-6" data-testid="plugins-page">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold">Plugins</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Install, review capabilities, scope, and manage cluster plugins.
          </p>
        </div>

        {canManage && (
          <Button
            size="sm"
            onPress={() => setInstallOpen(true)}
            data-testid="plugin-install-button"
          >
            <PlusIcon className="size-3.5" />
            Install plugin
          </Button>
        )}
      </div>

      {pluginsQuery.isError ? (
        <ErrorState
          title="Unable to load plugins"
          error={pluginsQuery.error}
          onRetry={() => {
            void pluginsQuery.refetch();
          }}
        />
      ) : (
        <DataTable
          data={plugins}
          columns={columns}
          getRowId={(row) => row.name}
          isLoading={pluginsQuery.isLoading}
          loadingRows={3}
          searchable={plugins.length > 0}
          searchPlaceholder="Filter plugins..."
          pageSize={0}
          emptyState={
            <EmptyState
              compact
              icon={<PuzzleIcon />}
              title="No plugins installed"
              description="Install a plugin from a pinned OCI reference to add component types, panels, and actions."
              action={
                canManage ? (
                  <Button
                    size="sm"
                    onPress={() => setInstallOpen(true)}
                    data-testid="plugin-empty-install-button"
                  >
                    <PlusIcon className="size-3.5" />
                    Install plugin
                  </Button>
                ) : undefined
              }
            />
          }
        />
      )}

      <InstallPluginDialog
        open={installOpen}
        onOpenChange={setInstallOpen}
      />

      <InstallPluginDialog
        open={updatingPlugin !== null}
        onOpenChange={(open) => {
          if (!open) setUpdatingPlugin(null);
        }}
        existingPlugin={updatingPlugin}
      />

      <ScopePluginDialog
        plugin={scopingPlugin}
        open={scopingPlugin !== null}
        onOpenChange={(open) => {
          if (!open) setScopingPlugin(null);
        }}
      />

      <RemovePluginDialog
        plugin={removingPlugin}
        open={removingPlugin !== null}
        onOpenChange={(open) => {
          if (!open) setRemovingPlugin(null);
        }}
      />
    </div>
  );
}
