import { CopyButton } from "@moonrake/ui";
import { ArrowUpRight } from "@phosphor-icons/react";
import type * as api from "@/lib/api";
import { externalUrl } from "@/lib/safe-url";
import { LogsPanel } from "../logs/panel";

export interface OverviewTabProps {
  project: string;
  env: string;
  componentName: string;
  component?: api.Component;
  instance?: api.Instance;
}

export function OverviewTab({
  project,
  env,
  componentName,
  component,
  instance,
}: OverviewTabProps) {
  const readyCond = instance?.status.conditions?.find(
    (c) => c.type === "Ready",
  );
  const sourceConfig = component?.spec.source?.config;
  const runningImage =
    instance?.status.image ||
    (sourceConfig
      ? `${sourceConfig.image}:${sourceConfig.tag || "latest"}`
      : "");

  const imageRepo = runningImage.split("@")[0]?.split(":")[0] || runningImage;
  const safeUrl = externalUrl.format(instance?.status.url);
  const pinnedDigest =
    instance?.spec.release?.type === "pin"
      ? instance.spec.release.config?.digest
          ?.replace(/^sha256:/, "")
          .slice(0, 7)
      : null;
  const trackTag =
    instance?.spec.release?.config?.tag || sourceConfig?.tag || "latest";

  return (
    <div className="flex flex-col h-full">
      {readyCond && readyCond.status !== "True" && readyCond.message && (
        <p className="border-b border-border px-5 py-2 text-xs text-muted-foreground shrink-0">
          {readyCond.message}
        </p>
      )}

      {/* Single compact inline metadata bar — zero boilerplate labels or empty grid cells */}
      <div className="flex flex-wrap items-center gap-x-3.5 gap-y-1.5 border-b border-border px-5 py-2.5 text-[12px] shrink-0">
        {safeUrl && (
          <a
            href={safeUrl.href}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 font-mono font-medium text-foreground hover:text-primary transition-colors"
          >
            <span>{safeUrl.host}</span>
            <ArrowUpRight
              className="size-3 text-muted-foreground/65"
              weight="regular"
            />
          </a>
        )}

        {safeUrl && imageRepo && (
          <span className="text-muted-foreground/30 select-none">&middot;</span>
        )}

        {imageRepo && (
          <span className="inline-flex items-center gap-1 min-w-0">
            <span
              className="truncate font-mono text-[11.5px] text-muted-foreground"
              title={runningImage}
            >
              {imageRepo}
            </span>
            <CopyButton
              value={runningImage}
              title="Copy image reference"
              className="size-5"
            />
          </span>
        )}

        <span className="text-muted-foreground/30 select-none">&middot;</span>

        <span className="inline-flex items-center gap-1.5 font-mono text-[11.5px] text-foreground/85">
          {pinnedDigest ? (
            <>
              <span>{pinnedDigest}</span>
              <span className="font-sans text-[11px] text-muted-foreground/70">
                pinned
              </span>
            </>
          ) : (
            <span>tracking {trackTag}</span>
          )}
        </span>
      </div>

      {/* Edge-to-edge full-bleed recessed log stream */}
      <div className="flex-1 min-h-0 flex flex-col">
        <LogsPanel
          project={project}
          env={env}
          component={componentName}
          compact
          flush
        />
      </div>
    </div>
  );
}
