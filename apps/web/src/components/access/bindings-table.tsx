import {
  ActionButton,
  Button,
  DataTable,
  type DataTableColumn,
  StatusBadge,
  Tooltip,
  TooltipTrigger,
} from "@moonrake/ui";
import { Trash2Icon, UserIcon, UsersIcon } from "lucide-react";
import { useMemo } from "react";
import { toast } from "sonner";
import type * as api from "@/lib/api";
import { getBuiltinRoleMeta } from "./roles";

export interface BindingsTableArgs {
  bindings: readonly api.AccessBinding[];
  isLoading?: boolean;
  canManage: boolean;
  showOrigin?: boolean;
  emptyTitle?: string;
  emptyDescription?: string;
  onDelete: (binding: api.AccessBinding) => Promise<void>;
}

export function BindingsTable({
  bindings,
  isLoading = false,
  canManage,
  showOrigin = false,
  emptyTitle = "No access bindings",
  emptyDescription = "Add a binding to grant users or groups access.",
  onDelete,
}: BindingsTableArgs) {
  const columns = useMemo<DataTableColumn<api.AccessBinding>[]>(() => {
    const cols: DataTableColumn<api.AccessBinding>[] = [
      {
        id: "subjects",
        header: "Subjects",
        accessor: (row) => row.subjects.map((s) => `${s.kind}:${s.name}`).join(", "),
        cell: (row) => (
          <div className="flex flex-wrap gap-1.5">
            {row.subjects.length === 0 ? (
              <span className="text-muted-foreground">—</span>
            ) : (
              row.subjects.map((subject) => (
                <span
                  key={`${subject.kind}:${subject.name}`}
                  className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/50 px-1.5 py-0.5 font-mono text-[11px] text-foreground"
                >
                  {subject.kind === "Group" ? (
                    <UsersIcon className="size-3 text-muted-foreground" />
                  ) : (
                    <UserIcon className="size-3 text-muted-foreground" />
                  )}
                  <span className="text-muted-foreground">{subject.kind}:</span>
                  <span>{subject.name}</span>
                </span>
              ))
            )}
          </div>
        ),
      },
      {
        id: "role",
        header: "Grant",
        accessor: (row) =>
          row.action ? `${row.action.plugin}:${row.action.action}` : row.roleName,
        cell: (row) => {
          if (row.action) {
            return (
              <div className="flex items-center gap-1.5">
                <StatusBadge tone="info" size="sm">
                  Action
                </StatusBadge>
                <span className="font-mono text-xs">
                  {row.action.plugin}:{row.action.action}
                </span>
              </div>
            );
          }
          const meta = getBuiltinRoleMeta(row.roleName);
          if (meta) {
            return (
              <div className="flex items-center gap-2">
                <StatusBadge tone={meta.tone} size="sm">
                  {meta.label}
                </StatusBadge>
                <span className="font-mono text-[11px] text-muted-foreground">
                  {row.roleName}
                </span>
              </div>
            );
          }
          return (
            <span className="font-mono text-xs text-foreground">
              {row.roleName}
            </span>
          );
        },
      },
    ];

    if (showOrigin) {
      cols.push({
        id: "origin",
        header: "Source",
        accessor: (row) => (row.propagated ? "Inherited" : "Local"),
        cell: (row) =>
          row.propagated ? (
            <StatusBadge
              tone="info"
              size="sm"
              data-testid="binding-inherited-badge"
              title={
                row.propagatedFrom
                  ? `Inherited from project binding ${row.propagatedFrom}`
                  : "Inherited from project"
              }
            >
              Inherited
            </StatusBadge>
          ) : (
            <StatusBadge tone="neutral" size="sm">
              Local
            </StatusBadge>
          ),
      });
    }

    cols.push({
      id: "name",
      header: "Binding",
      accessor: (row) => row.name,
      cell: (row) => (
        <span className="font-mono text-[11px] text-muted-foreground">
          {row.name}
        </span>
      ),
    });

    if (canManage) {
      cols.push({
        id: "actions",
        header: "",
        align: "right",
        width: 48,
        cell: (row) => {
          if (row.propagated) {
            return (
              <TooltipTrigger delay={200}>
                <span className="inline-flex">
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    isDisabled
                    aria-label={`Cannot delete inherited binding ${row.name}`}
                    data-testid="binding-delete-disabled"
                  >
                    <Trash2Icon className="size-3.5" />
                  </Button>
                </span>
                <Tooltip placement="left">
                  Inherited from project — remove the project binding instead
                </Tooltip>
              </TooltipTrigger>
            );
          }

          return (
            <ActionButton
              size="icon-xs"
              variant="ghost"
              aria-label={`Delete binding ${row.name}`}
              className="text-muted-foreground hover:text-destructive"
              data-testid="binding-delete-button"
              icon={<Trash2Icon className="size-3.5" />}
              confirm={{
                title: "Delete access binding?",
                description: `This removes ${row.name} and revokes the access it grants.`,
                confirmLabel: "Delete",
              }}
              onAction={async () => {
                await onDelete(row);
                toast.success(`Removed binding ${row.name}`);
              }}
              onError={(err) =>
                toast.error(
                  err instanceof Error
                    ? err.message
                    : "Failed to remove binding",
                )
              }
            />
          );
        },
      });
    }

    return cols;
  }, [canManage, onDelete, showOrigin]);

  return (
    <DataTable
      data={bindings}
      columns={columns}
      getRowId={(row) => `${row.scope}:${row.environment ?? ""}:${row.name}`}
      isLoading={isLoading}
      loadingRows={3}
      pageSize={0}
      emptyTitle={emptyTitle}
      emptyDescription={emptyDescription}
    />
  );
}
