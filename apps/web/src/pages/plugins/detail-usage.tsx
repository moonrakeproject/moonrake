import {
  Button,
  EmptyState,
  ErrorState,
  SearchInput,
  Skeleton,
} from "@moonrake/ui";
import {
  ArrowUpRight,
  Cube,
  FolderSimple,
  Stack,
  TerminalWindow,
} from "@phosphor-icons/react";
import { useMemo, useState } from "react";
import { Link } from "react-router";
import type * as api from "@/lib/api";

export interface PluginUsageTabArgs {
  plugin: api.Plugin;
  dependents?: api.PluginDependentsResponse;
  isLoading: boolean;
  isError: boolean;
  error: Error | null;
  onRetry: () => void;
}

function UsageLoadingSkeleton() {
  return (
    <div
      role="status"
      className="space-y-3"
      aria-busy="true"
      aria-label="Loading usage"
    >
      <Skeleton className="h-14 w-full rounded-md" />
      <Skeleton className="h-14 w-full rounded-md" />
    </div>
  );
}

export function PluginUsageTab({
  plugin,
  dependents,
  isLoading,
  isError,
  error,
  onRetry,
}: PluginUsageTabArgs) {
  const [filterQuery, setFilterQuery] = useState("");

  const projects = useMemo(
    () => dependents?.projects ?? [],
    [dependents?.projects],
  );
  const totalComponents = dependents?.totalComponents ?? 0;
  const totalEnvironments = useMemo(
    () => projects.reduce((sum, proj) => sum + proj.environments.length, 0),
    [projects],
  );

  const normalizedQuery = filterQuery.trim().toLowerCase();
  const filteredProjects = useMemo(() => {
    if (!normalizedQuery) return projects;
    return projects
      .map((proj) => {
        if (proj.project.toLowerCase().includes(normalizedQuery)) {
          return proj;
        }
        const matchingEnvs = proj.environments
          .map((env) => {
            if (env.environment.toLowerCase().includes(normalizedQuery)) {
              return env;
            }
            const matchingComps = env.components.filter((comp) =>
              comp.toLowerCase().includes(normalizedQuery),
            );
            return matchingComps.length > 0
              ? { ...env, components: matchingComps }
              : null;
          })
          .filter((env): env is api.PluginDependentEnvironment => env !== null);
        return matchingEnvs.length > 0
          ? { ...proj, environments: matchingEnvs }
          : null;
      })
      .filter((proj): proj is api.PluginDependentProject => proj !== null);
  }, [projects, normalizedQuery]);

  if (plugin.dev) {
    return (
      <div data-testid="plugin-tab-usage">
        <EmptyState
          icon={<TerminalWindow weight="regular" />}
          title="Unavailable in dev mode"
          description="Install the plugin to track active component usage."
        />
      </div>
    );
  }

  if (isLoading) {
    return (
      <div data-testid="plugin-tab-usage">
        <UsageLoadingSkeleton />
      </div>
    );
  }

  if (isError) {
    return (
      <div data-testid="plugin-tab-usage">
        <ErrorState
          title="Unable to load usage"
          error={error}
          onRetry={onRetry}
        />
      </div>
    );
  }

  if (totalComponents === 0) {
    return (
      <div data-testid="plugin-tab-usage">
        <EmptyState
          icon={<Cube weight="regular" />}
          title="Not in use"
          description="No components currently depend on this plugin."
        />
      </div>
    );
  }

  return (
    <div className="space-y-4" data-testid="plugin-tab-usage">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="font-mono text-xs text-muted-foreground tabular-nums">
          {totalComponents} {totalComponents === 1 ? "component" : "components"}{" "}
          · {projects.length} {projects.length === 1 ? "project" : "projects"} ·{" "}
          {totalEnvironments}{" "}
          {totalEnvironments === 1 ? "environment" : "environments"}
        </p>

        {totalComponents > 6 && (
          <SearchInput
            value={filterQuery}
            onValueChange={setFilterQuery}
            placeholder="Filter usage..."
            aria-label="Filter dependent components"
          />
        )}
      </div>

      {filteredProjects.length === 0 ? (
        <div className="border-t border-border py-10 text-center">
          <p className="text-[13px] font-medium text-foreground">
            No matches for &ldquo;{filterQuery.trim()}&rdquo;
          </p>
          <Button
            size="xs"
            variant="outline"
            className="mt-3"
            onPress={() => setFilterQuery("")}
          >
            Clear
          </Button>
        </div>
      ) : (
        <div className="divide-y divide-border border-t border-border">
          {filteredProjects.map((proj) => {
            const projectCount = proj.environments.reduce(
              (sum, env) => sum + env.components.length,
              0,
            );
            return (
              <section
                key={proj.project}
                className="space-y-3 py-4"
                data-testid={`plugin-usage-project-${proj.project}`}
              >
                <div className="flex items-center gap-2">
                  <Link
                    to={`/projects/${encodeURIComponent(proj.project)}`}
                    className="inline-flex items-center gap-1.5 text-[13.5px] font-medium text-foreground transition-colors hover:text-primary"
                  >
                    <FolderSimple
                      weight="regular"
                      className="size-4 text-muted-foreground"
                    />
                    <span className="font-mono">{proj.project}</span>
                    <ArrowUpRight
                      weight="regular"
                      className="size-3.5 text-muted-foreground"
                    />
                  </Link>
                  <span className="font-mono text-[11px] text-muted-foreground/80 tabular-nums">
                    {projectCount}
                  </span>
                </div>

                <div className="space-y-2 pl-4">
                  {proj.environments.map((env) => {
                    const canvasPath = `/projects/${encodeURIComponent(proj.project)}/environments/${encodeURIComponent(env.environment)}/components`;
                    return (
                      <div
                        key={env.environment}
                        className="flex flex-col gap-2 text-xs sm:flex-row sm:items-center sm:gap-6"
                      >
                        <Link
                          to={canvasPath}
                          className="inline-flex w-32 shrink-0 items-center gap-1.5 font-mono text-muted-foreground transition-colors hover:text-foreground"
                        >
                          <Stack
                            weight="regular"
                            className="size-3.5 shrink-0"
                          />
                          <span className="truncate">{env.environment}</span>
                        </Link>
                        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                          {env.components.map((componentName) => (
                            <Link
                              key={componentName}
                              to={canvasPath}
                              className="inline-flex items-center gap-1.5 font-mono text-xs text-foreground underline-offset-4 transition-colors hover:text-primary hover:underline"
                            >
                              <Cube
                                weight="regular"
                                className="size-3 text-muted-foreground"
                              />
                              {componentName}
                            </Link>
                          ))}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}
