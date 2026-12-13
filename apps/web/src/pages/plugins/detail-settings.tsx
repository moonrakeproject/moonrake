import { ActionButton, Button, PageSection, StatusBadge } from "@moonrake/ui";
import {
  ArrowsClockwise,
  FolderSimple,
  Globe,
  PauseCircle,
  PlayCircle,
  SlidersHorizontal,
  Trash,
} from "@phosphor-icons/react";
import { useMutation } from "@tanstack/react-query";
import { Link } from "react-router";
import { toast } from "sonner";
import * as api from "@/lib/api";
import { pluginDisplay } from "./plugin-display";

export interface PluginSettingsTabArgs {
  plugin: api.Plugin;
  dependentsCount?: number;
  onUpdateVersion: () => void;
  onEditScope: () => void;
  onRemove: () => void;
}

export function PluginSettingsTab({
  plugin,
  dependentsCount,
  onUpdateVersion,
  onEditScope,
  onRemove,
}: PluginSettingsTabArgs) {
  const updateMutation = useMutation(api.plugins.update);
  const title = pluginDisplay.resolveTitle(plugin);
  const version = pluginDisplay.formatVersion(plugin.status.version);
  const scopeProjects = plugin.scope.projects ?? [];

  const handleToggleEnabled = async () => {
    const nextEnabled = !plugin.enabled;
    await updateMutation.mutateAsync({
      name: plugin.name,
      enabled: nextEnabled,
    });
    toast.success(
      nextEnabled
        ? `Enabled plugin ${plugin.name}`
        : `Disabled plugin ${plugin.name}`,
    );
  };

  return (
    <div className="space-y-8" data-testid="plugin-tab-settings">
      <PageSection
        bordered={false}
        title="Availability"
        description="Pause panels and actions without stopping workloads."
      >
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-center gap-2 text-xs">
            <StatusBadge
              variant="plain"
              tone={plugin.enabled ? "success" : "neutral"}
              size="sm"
              dot
            >
              {plugin.enabled ? "Enabled" : "Disabled"}
            </StatusBadge>
            <span className="text-muted-foreground">
              · {plugin.enabled ? "Backend active" : "Backend paused"}
            </span>
          </div>

          {plugin.enabled ? (
            <ActionButton
              size="sm"
              variant="outline"
              className="shrink-0 self-start sm:self-center"
              icon={<PauseCircle weight="regular" className="size-3.5" />}
              isLoading={updateMutation.isPending}
              loadingLabel="Disabling..."
              data-testid={`plugin-toggle-enabled-${plugin.name}`}
              confirm={{
                title: `Disable ${title}?`,
                description:
                  "Panels and actions will pause until re-enabled. Existing workloads keep running.",
                confirmLabel: "Disable",
              }}
              onAction={handleToggleEnabled}
              onError={(err) =>
                toast.error(
                  err instanceof Error
                    ? err.message
                    : "Failed to disable plugin",
                )
              }
            >
              Disable
            </ActionButton>
          ) : (
            <ActionButton
              size="sm"
              className="shrink-0 self-start sm:self-center"
              icon={<PlayCircle weight="regular" className="size-3.5" />}
              isLoading={updateMutation.isPending}
              loadingLabel="Enabling..."
              data-testid={`plugin-toggle-enabled-${plugin.name}`}
              onAction={handleToggleEnabled}
              onError={(err) =>
                toast.error(
                  err instanceof Error
                    ? err.message
                    : "Failed to enable plugin",
                )
              }
            >
              Enable
            </ActionButton>
          )}
        </div>
      </PageSection>

      <PageSection
        title="OCI artifact"
        description="Pin a new version tag or digest."
      >
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0 space-y-1">
            <div className="flex min-w-0 items-center gap-2 text-xs">
              <span
                className="min-w-0 truncate font-mono text-foreground"
                title={plugin.ref}
              >
                {plugin.ref}
              </span>
              {version && (
                <span className="shrink-0 font-mono text-muted-foreground tabular-nums">
                  {version}
                </span>
              )}
            </div>
            {plugin.pullSecretRef?.name && (
              <p className="text-xs text-muted-foreground">
                Pull secret{" "}
                <span className="font-mono text-foreground/85">
                  {plugin.pullSecretRef.name}
                </span>
              </p>
            )}
          </div>
          <Button
            size="sm"
            variant="outline"
            className="shrink-0 self-start sm:self-center"
            onPress={onUpdateVersion}
          >
            <ArrowsClockwise weight="regular" className="size-3.5" />
            Update
          </Button>
        </div>
      </PageSection>

      <PageSection
        title="Project visibility"
        description="Projects allowed to use this plugin."
      >
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0">
            {plugin.scope.type === "Cluster" ? (
              <div className="flex items-center gap-2 text-xs text-foreground">
                <Globe
                  weight="regular"
                  className="size-4 shrink-0 text-muted-foreground"
                />
                <span className="font-medium">All projects</span>
              </div>
            ) : scopeProjects.length === 0 ? (
              <div className="flex items-center gap-2 text-xs text-muted-foreground">
                <FolderSimple weight="regular" className="size-4 shrink-0" />
                <span>No projects assigned</span>
              </div>
            ) : (
              <div className="flex flex-wrap gap-x-4 gap-y-1.5">
                {scopeProjects.map((project) => (
                  <Link
                    key={project}
                    to={`/projects/${encodeURIComponent(project)}`}
                    className="inline-flex items-center gap-1.5 font-mono text-xs text-foreground underline-offset-4 transition-colors hover:text-primary hover:underline"
                  >
                    <FolderSimple
                      weight="regular"
                      className="size-3.5 text-muted-foreground"
                    />
                    {project}
                  </Link>
                ))}
              </div>
            )}
          </div>
          <Button
            size="sm"
            variant="outline"
            className="shrink-0 self-start sm:self-center"
            onPress={onEditScope}
            data-testid={`plugin-scope-${plugin.name}`}
          >
            <SlidersHorizontal weight="regular" className="size-3.5" />
            Change scope
          </Button>
        </div>
      </PageSection>

      <PageSection
        title="Remove plugin"
        description="Uninstall this plugin and its permissions."
      >
        <div className="flex flex-col gap-3 rounded-lg border border-destructive/25 bg-destructive/[0.04] px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0 space-y-0.5">
            <h3 className="font-mono text-[13px] font-medium text-destructive">
              {plugin.name}
            </h3>
            <p className="text-xs text-muted-foreground">
              {typeof dependentsCount === "number" && dependentsCount > 0
                ? `${dependentsCount} active ${dependentsCount === 1 ? "component depends" : "components depend"} on it.`
                : "No active components depend on it."}
            </p>
          </div>
          <Button
            variant="destructive"
            size="sm"
            className="shrink-0 self-start sm:self-center"
            onPress={onRemove}
            data-testid={`plugin-remove-${plugin.name}`}
          >
            <Trash weight="regular" className="size-3.5" />
            Remove
          </Button>
        </div>
      </PageSection>
    </div>
  );
}
