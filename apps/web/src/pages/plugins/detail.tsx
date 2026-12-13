import {
  Button,
  CopyButton,
  ErrorState,
  MonoChip,
  SectionCard,
  SectionCardContent,
  SectionCardHeader,
  Skeleton,
} from "@moonrake/ui";
import {
  ArrowsClockwise,
  CaretRight,
  FolderSimple,
  Globe,
  ShieldCheck,
  SlidersHorizontal,
  Trash,
  WarningCircle,
} from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import * as api from "@/lib/api";
import { useGlobalCan } from "@/lib/auth";
import { cn } from "@/lib/utils";
import { InstallPluginDialog } from "./install-plugin-dialog";
import {
  PluginIconTile,
  PluginStatusPill,
  pluginDisplay,
} from "./plugin-display";
import { pluginUtils } from "./plugin-utils";
import { RemovePluginDialog } from "./remove-plugin-dialog";
import { ScopePluginDialog } from "./scope-plugin-dialog";

function PluginDetailSkeleton() {
  return (
    <div className="space-y-6" aria-busy="true" aria-label="Loading plugin">
      <Skeleton className="h-4 w-36 rounded-sm" />
      <div className="flex items-start justify-between gap-4 border-b border-border pb-6">
        <div className="flex items-center gap-4">
          <Skeleton className="size-11 rounded-lg" />
          <div className="space-y-2">
            <Skeleton className="h-6 w-44 rounded-sm" />
            <Skeleton className="h-4 w-72 rounded-sm" />
          </div>
        </div>
        <div className="flex gap-2">
          <Skeleton className="h-8 w-24 rounded-md" />
          <Skeleton className="h-8 w-24 rounded-md" />
        </div>
      </div>
      <div className="space-y-4">
        <Skeleton className="h-40 w-full rounded-[10px]" />
        <Skeleton className="h-32 w-full rounded-[10px]" />
      </div>
    </div>
  );
}

export default function PluginDetail() {
  const { name } = useParams();
  const navigate = useNavigate();
  const canGlobal = useGlobalCan();
  const canList = canGlobal("plugins.list");
  const canManage = canGlobal("plugins.manage");

  const pluginQuery = useQuery({
    ...api.plugins.get(name ?? ""),
    enabled: canList && Boolean(name),
  });

  const [updateOpen, setUpdateOpen] = useState(false);
  const [scopeOpen, setScopeOpen] = useState(false);
  const [removeOpen, setRemoveOpen] = useState(false);

  if (!canList) {
    return (
      <ErrorState
        tone="neutral"
        title="Access denied"
        message="You need permission to view installed plugins."
      />
    );
  }

  if (pluginQuery.isLoading) {
    return <PluginDetailSkeleton />;
  }

  if (pluginQuery.isError || !pluginQuery.data) {
    return (
      <div className="space-y-4">
        <nav aria-label="Breadcrumb">
          <Link
            to="/plugins"
            className="inline-flex items-center gap-1 text-xs text-muted-foreground transition-colors hover:text-foreground"
          >
            Plugins
          </Link>
        </nav>
        <ErrorState
          title="Unable to load plugin"
          error={pluginQuery.error}
          onRetry={() => {
            void pluginQuery.refetch();
          }}
        />
      </div>
    );
  }

  const plugin = pluginQuery.data;
  const title = pluginDisplay.resolveTitle(plugin);
  const description = pluginDisplay.resolveDescription(plugin);
  const version = pluginDisplay.formatVersion(plugin.status.version);
  const conditionMsg = pluginUtils.getLatestConditionMessage(
    plugin.status.conditions,
  );
  const phaseMeta = pluginUtils.getPhaseMeta(plugin.status.phase);
  const types = plugin.status.componentTypes ?? [];
  const panels = plugin.status.panels ?? [];
  const actions = plugin.status.actions ?? [];
  const typeIds = new Set(types.map((t) => t.id));
  const sharedPanels = panels.filter(
    (p) =>
      p.componentTypes.includes("*") ||
      !p.componentTypes.some((id) => typeIds.has(id)),
  );
  const sharedActions = actions.filter(
    (a) =>
      a.componentTypes.includes("*") ||
      !a.componentTypes.some((id) => typeIds.has(id)),
  );
  const capabilities = plugin.approvedCapabilities ?? [];
  const runtimePermissions = Object.entries(
    plugin.approvedRuntimePermissions ?? {},
  ).filter(([, perms]) => perms.length > 0);
  const scopeProjects = plugin.scope.projects ?? [];

  return (
    <div className="space-y-6" data-testid="plugin-detail-page">
      {/* Breadcrumb */}
      <nav
        aria-label="Breadcrumb"
        className="flex items-center gap-1.5 text-xs text-muted-foreground"
      >
        <Link
          to="/plugins"
          className="transition-colors hover:text-foreground"
        >
          Plugins
        </Link>
        <CaretRight weight="regular" className="size-3 opacity-60" />
        <span className="font-medium text-foreground">{title}</span>
      </nav>

      {/* Header */}
      <div className="flex flex-col gap-4 border-b border-border pb-6 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex min-w-0 items-start gap-4">
          <PluginIconTile name={plugin.name} size="lg" />
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2.5">
              <h1 className="text-[22px] font-semibold leading-tight tracking-[-0.025em] text-foreground">
                {title}
              </h1>
              <PluginStatusPill plugin={plugin} size="default" />
              {version && <MonoChip tone="muted">{version}</MonoChip>}
            </div>
            <p className="max-w-2xl text-[13px] leading-relaxed text-muted-foreground">
              {description}
            </p>
          </div>
        </div>

        {canManage && (
          <div className="flex shrink-0 items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              onPress={() => setScopeOpen(true)}
              data-testid={`plugin-scope-${plugin.name}`}
            >
              <SlidersHorizontal weight="regular" className="size-3.5" />
              Change scope
            </Button>
            <Button
              size="sm"
              onPress={() => setUpdateOpen(true)}
              data-testid={`plugin-update-${plugin.name}`}
            >
              <ArrowsClockwise weight="regular" className="size-3.5" />
              Update version
            </Button>
          </div>
        )}
      </div>

      {/* Condition notice when not Ready */}
      {conditionMsg && plugin.status.phase !== "Ready" && (
        <div
          className={cn(
            "flex items-start gap-2.5 rounded-lg border px-4 py-3 text-xs",
            phaseMeta.tone === "critical"
              ? "border-severity-critical/30 bg-severity-critical-bg text-severity-critical"
              : "border-severity-warning/30 bg-severity-warning-bg text-severity-warning",
          )}
        >
          <WarningCircle
            weight="regular"
            className="mt-0.5 size-4 shrink-0"
          />
          <span className="leading-relaxed">{conditionMsg}</span>
        </div>
      )}

      {/* Main sections */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        <div className="space-y-6 lg:col-span-8">
          {/* OCI Artifact */}
          <SectionCard>
            <SectionCardHeader
              title="OCI artifact"
              description="Pinned image reference and resolved digest running in the cluster."
            />
            <SectionCardContent className="divide-y divide-border p-0">
              <div className="grid grid-cols-1 gap-1 px-5 py-3.5 sm:grid-cols-12 sm:items-center sm:gap-4">
                <div className="text-xs font-medium text-muted-foreground sm:col-span-3">
                  Plugin name
                </div>
                <div className="font-mono text-xs text-foreground sm:col-span-9">
                  {plugin.name}
                </div>
              </div>

              <div className="grid grid-cols-1 gap-1 px-5 py-3.5 sm:grid-cols-12 sm:items-center sm:gap-4">
                <div className="text-xs font-medium text-muted-foreground sm:col-span-3">
                  Reference
                </div>
                <div className="flex min-w-0 items-center justify-between gap-2 sm:col-span-9">
                  <span className="truncate font-mono text-xs text-foreground">
                    {plugin.ref}
                  </span>
                  <CopyButton value={plugin.ref} title="Copy reference" />
                </div>
              </div>

              {plugin.status.resolvedDigest && (
                <div className="grid grid-cols-1 gap-1 px-5 py-3.5 sm:grid-cols-12 sm:items-center sm:gap-4">
                  <div className="text-xs font-medium text-muted-foreground sm:col-span-3">
                    Digest
                  </div>
                  <div className="flex min-w-0 items-center justify-between gap-2 sm:col-span-9">
                    <span className="truncate font-mono text-xs text-muted-foreground">
                      {plugin.status.resolvedDigest}
                    </span>
                    <CopyButton
                      value={plugin.status.resolvedDigest}
                      title="Copy digest"
                    />
                  </div>
                </div>
              )}
            </SectionCardContent>
          </SectionCard>

          {/* Components */}
          <SectionCard>
            <SectionCardHeader
              title="Components"
              description="Component types, panels, and actions provided by this plugin."
            />
            <SectionCardContent className="p-0">
              {types.length === 0 &&
              sharedPanels.length === 0 &&
              sharedActions.length === 0 ? (
                <p className="px-5 py-4 text-xs text-muted-foreground">
                  No components or extensions reported yet.
                </p>
              ) : (
                <div className="divide-y divide-border">
                  {types.map((ct) => {
                    const ctPanels = panels.filter((p) =>
                      p.componentTypes.includes(ct.id),
                    );
                    const ctActions = actions.filter((a) =>
                      a.componentTypes.includes(ct.id),
                    );
                    const runtimes = ct.supportedRuntimes ?? [];
                    const isPortable =
                      runtimes.length === 0 ||
                      runtimes.includes("*") ||
                      Boolean(ct.coreResource);
                    const providers = ct.providers ?? [];
                    return (
                      <div key={ct.id} className="space-y-3 px-5 py-4">
                        <div className="flex items-start gap-3">
                          <PluginIconTile name={ct.id} size="sm" />
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-[13.5px] font-medium text-foreground">
                                {ct.displayName || ct.id}
                              </span>
                              <span className="font-mono text-[11px] text-muted-foreground">
                                {ct.id}
                              </span>
                              <MonoChip tone={isPortable ? "muted" : "warning"}>
                                {isPortable
                                  ? "Portable"
                                  : `${runtimes.join(", ")} only`}
                              </MonoChip>
                            </div>
                            {ct.description && (
                              <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                                {ct.description}
                              </p>
                            )}
                          </div>
                        </div>

                        {(providers.length > 0 ||
                          ctPanels.length > 0 ||
                          ctActions.length > 0) && (
                          <div className="space-y-2.5 pl-11">
                            {providers.length > 0 && (
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="mr-1 text-[11px] font-medium text-muted-foreground">
                                  Providers
                                </span>
                                {providers.map((p) => (
                                  <MonoChip
                                    key={p.id}
                                    tone={p.available ? "muted" : "warning"}
                                    title={
                                      p.available
                                        ? p.description || p.displayName || p.id
                                        : p.unavailableReason || "Unavailable"
                                    }
                                  >
                                    {p.displayName || p.id}
                                    {!p.available ? " (unavailable)" : ""}
                                  </MonoChip>
                                ))}
                              </div>
                            )}
                            {ctPanels.length > 0 && (
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="mr-1 text-[11px] font-medium text-muted-foreground">
                                  Panels
                                </span>
                                {ctPanels.map((p) => (
                                  <span
                                    key={p.id}
                                    className="inline-flex items-center rounded-md border border-border bg-muted/30 px-2 py-0.5 text-[11.5px] font-medium text-foreground/90"
                                  >
                                    {p.title || p.id}
                                  </span>
                                ))}
                              </div>
                            )}

                            {ctActions.length > 0 && (
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="mr-1 text-[11px] font-medium text-muted-foreground">
                                  Actions ({ctActions.length})
                                </span>
                                {ctActions.map((a) => (
                                  <MonoChip
                                    key={a.id}
                                    tone="muted"
                                    title={a.displayName || a.id}
                                  >
                                    {a.id}
                                  </MonoChip>
                                ))}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}

                  {(sharedPanels.length > 0 || sharedActions.length > 0) && (
                    <div className="space-y-2.5 bg-muted/15 px-5 py-4">
                      <div className="text-xs font-medium text-muted-foreground">
                        Shared extensions
                      </div>
                      {sharedPanels.length > 0 && (
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="mr-1 text-[11px] font-medium text-muted-foreground">
                            Panels
                          </span>
                          {sharedPanels.map((p) => (
                            <span
                              key={p.id}
                              className="inline-flex items-center rounded-md border border-border bg-muted/30 px-2 py-0.5 text-[11.5px] font-medium text-foreground/90"
                            >
                              {p.title || p.id}
                            </span>
                          ))}
                        </div>
                      )}
                      {sharedActions.length > 0 && (
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="mr-1 text-[11px] font-medium text-muted-foreground">
                            Actions ({sharedActions.length})
                          </span>
                          {sharedActions.map((a) => (
                            <MonoChip
                              key={a.id}
                              tone="muted"
                              title={a.displayName || a.id}
                            >
                              {a.id}
                            </MonoChip>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </SectionCardContent>
          </SectionCard>
        </div>

        {/* Right column: Visibility + Permissions */}
        <div className="space-y-6 lg:col-span-4">
          <SectionCard>
            <SectionCardHeader
              title="Project visibility"
              action={
                canManage ? (
                  <Button
                    size="xs"
                    variant="outline"
                    onPress={() => setScopeOpen(true)}
                  >
                    Edit
                  </Button>
                ) : undefined
              }
            />
            <SectionCardContent>
              {plugin.scope.type === "Cluster" ? (
                <div className="flex items-start gap-2.5 text-xs">
                  <Globe
                    weight="regular"
                    className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                  />
                  <div>
                    <div className="font-medium text-foreground">
                      All projects
                    </div>
                    <p className="mt-0.5 text-muted-foreground">
                      Available on every project canvas in this cluster.
                    </p>
                  </div>
                </div>
              ) : scopeProjects.length === 0 ? (
                <div className="flex items-start gap-2.5 text-xs">
                  <FolderSimple
                    weight="regular"
                    className="mt-0.5 size-4 shrink-0 text-muted-foreground"
                  />
                  <div>
                    <div className="font-medium text-foreground">
                      No projects assigned
                    </div>
                    <p className="mt-0.5 text-muted-foreground">
                      Assign projects to make this plugin available on their
                      canvas.
                    </p>
                  </div>
                </div>
              ) : (
                <div className="space-y-2.5">
                  <p className="text-xs text-muted-foreground">
                    Enabled for {scopeProjects.length}{" "}
                    {scopeProjects.length === 1 ? "project" : "projects"}:
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {scopeProjects.map((project) => (
                      <Link
                        key={project}
                        to={`/projects/${encodeURIComponent(project)}`}
                        className="inline-flex items-center rounded-md border border-border bg-muted/35 px-2.5 py-1 font-mono text-[11.5px] text-foreground transition-colors hover:border-border-strong hover:bg-muted/60"
                      >
                        {project}
                      </Link>
                    ))}
                  </div>
                </div>
              )}
            </SectionCardContent>
          </SectionCard>

          <SectionCard>
            <SectionCardHeader title="Permissions" />
            <SectionCardContent className="space-y-4">
              {capabilities.length === 0 && runtimePermissions.length === 0 ? (
                <p className="text-xs leading-relaxed text-muted-foreground">
                  This plugin requires no elevated cluster permissions.
                </p>
              ) : (
                <>
                  {capabilities.length > 0 && (
                    <ul className="space-y-3">
                      {capabilities.map((cap) => {
                        const meta = pluginUtils.getCapabilityMeta(cap);
                        return (
                          <li
                            key={cap}
                            className="flex items-start gap-2.5 text-xs"
                          >
                            <ShieldCheck
                              weight="regular"
                              className="mt-0.5 size-4 shrink-0 text-foreground/75"
                            />
                            <div className="min-w-0">
                              <div className="font-medium text-foreground">
                                {meta.label}
                              </div>
                              {meta.description && (
                                <p className="mt-0.5 text-muted-foreground">
                                  {meta.description}
                                </p>
                              )}
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  )}

                  {runtimePermissions.length > 0 && (
                    <div className="space-y-2 border-t border-border pt-3">
                      <div className="text-[11px] font-medium text-muted-foreground">
                        Approved runtime resources
                      </div>
                      {runtimePermissions.map(([rt, perms]) => (
                        <div key={rt} className="space-y-1">
                          <div className="text-[11px] font-medium capitalize text-foreground">
                            {rt}
                          </div>
                          <div className="flex flex-wrap gap-1">
                            {perms.map((perm) => (
                              <MonoChip key={perm} tone="muted">
                                {perm}
                              </MonoChip>
                            ))}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </>
              )}
            </SectionCardContent>
          </SectionCard>
        </div>
      </div>

      {/* Danger Zone */}
      {canManage && (
        <div className="flex flex-col gap-3 rounded-[10px] border border-destructive/25 bg-destructive/[0.04] p-5 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0">
            <h3 className="text-[13.5px] font-medium text-destructive">
              Remove plugin
            </h3>
            <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
              Uninstall <span className="font-mono">{plugin.name}</span> from
              the cluster. Active components depending on it must be removed
              first or force-removed.
            </p>
          </div>
          <Button
            variant="destructive"
            size="sm"
            className="shrink-0 self-start sm:self-center"
            onPress={() => setRemoveOpen(true)}
            data-testid={`plugin-remove-${plugin.name}`}
          >
            <Trash weight="regular" className="size-3.5" />
            Remove plugin
          </Button>
        </div>
      )}

      <InstallPluginDialog
        open={updateOpen}
        onOpenChange={setUpdateOpen}
        existingPlugin={plugin}
      />

      <ScopePluginDialog
        plugin={plugin}
        open={scopeOpen}
        onOpenChange={setScopeOpen}
      />

      <RemovePluginDialog
        plugin={plugin}
        open={removeOpen}
        onOpenChange={setRemoveOpen}
        onRemoved={() => {
          void navigate("/plugins");
        }}
      />
    </div>
  );
}
