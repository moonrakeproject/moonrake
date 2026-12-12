import { ArrowsInSimple, ArrowsOutSimple, X } from "@phosphor-icons/react";
import { motion, type Transition } from "motion/react";
import { useEffect, useState } from "react";
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  useIsMobile,
} from "@moonrake/ui";
import { cn } from "@/lib/utils";

export interface DrawerTab {
  id: string;
  label: string;
  content: React.ReactNode;
  dividerBefore?: boolean;
  onHover?: () => void;
  // Fired on every click of the tab trigger (even when already active) — used
  // to reset a tab's internal drill-in (e.g. close the deployment detail).
  onActivate?: () => void;
  // Optional control rendered right-aligned in the tab bar while this tab
  // is active (e.g. the Metrics range selector).
  headerRight?: React.ReactNode;
}

export interface ComponentDrawerShellProps {
  name: React.ReactNode;
  icon?: React.ReactNode;
  headerMeta?: React.ReactNode;
  headerActions?: React.ReactNode;
  tabs: DrawerTab[];
  tabBarRight?: React.ReactNode;
  defaultTab?: string;
  // Controlled active tab. When provided, the caller owns tab state (used to
  // switch tabs programmatically, e.g. opening a deployment from Overview).
  activeTab?: string;
  onTabChange?: (id: string) => void;
  banner?: React.ReactNode;
  footer?: React.ReactNode;
  skipEntryAnimation?: boolean;
  expanded?: boolean;
  expandedContent?: React.ReactNode;
  onClose: () => void;
}

// --- Overview building blocks ---

export interface Threshold {
  warning: number;
  critical: number;
}

export interface SparklineData {
  title: string;
  data: Record<string, unknown>[];
  dataKey: string;
  unit: string;
  threshold?: Threshold;
}

export interface LatencyChartData {
  data: Record<string, unknown>[];
  keys: { dataKey: string; label: string; threshold?: Threshold }[];
  unit?: string;
}

export type DetailView = "events" | "logs" | "metrics" | null;

export interface OverviewProps {
  metricsArea?: React.ReactNode;
  logsArea?: React.ReactNode;
  deploymentsArea?: React.ReactNode;
}

export function Overview({
  metricsArea,
  logsArea,
  deploymentsArea,
}: OverviewProps) {
  const showLogs = logsArea !== undefined;
  return (
    <div className="flex flex-col gap-5 h-full">
      {metricsArea && (
        <div className="shrink-0 border-b pb-5">{metricsArea}</div>
      )}
      {showLogs && (
        <div className="flex-1 min-h-0 flex flex-col sm:flex-row gap-3">
          <div className="flex-1 min-w-0 min-h-0">{logsArea}</div>
          {deploymentsArea && (
            <div className="flex-1 min-w-0 min-h-0 overflow-y-auto">
              {deploymentsArea}
            </div>
          )}
        </div>
      )}
    </div>
  );
}


// --- Drawer shell ---

const drawerTransition: Transition = {
  type: "spring",
  stiffness: 400,
  damping: 32,
  mass: 0.8,
};

export function ComponentDrawerShell({
  name,
  icon,
  headerMeta,
  headerActions,
  tabs,
  tabBarRight,
  defaultTab,
  activeTab,
  onTabChange,
  banner,
  footer,
  skipEntryAnimation,
  expanded,
  expandedContent,
  onClose,
}: ComponentDrawerShellProps) {
  const initialTab = defaultTab ?? tabs[0]?.id;
  // Internal full-screen toggle (the header maximize button). Distinct from
  // the external `expanded` prop, which swaps in `expandedContent` wholesale.
  const [fullscreen, setFullscreen] = useState(false);
  const isFull = expanded || fullscreen;

  // Animate maxWidth in pixels: motion can't interpolate calc()/min() CSS
  // strings, which caused the width to snap/overshoot mid-transition. Track
  // the viewport width and resolve the docked cap (min(72rem, vw - 2rem)).
  const [vw, setVw] = useState(() =>
    typeof window === "undefined" ? 1280 : window.innerWidth,
  );
  useEffect(() => {
    const onResize = () => setVw(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (
        document.querySelector(
          '[data-slot="dialog-overlay"], [data-slot="alert-dialog-overlay"], [data-slot="dropdown-menu-content"], [role="dialog"], [role="alertdialog"], [role="menu"]',
        )
      ) {
        return;
      }
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);
  const isMobile = useIsMobile();
  // Mobile = full-width bottom sheet (no gutter, taller, both top corners
  // rounded). Desktop = docked bottom-right card capped at 72rem.
  const dockedMaxW = isMobile
    ? vw
    : Math.min(1152, Math.max(560, Math.round(vw * 0.56)));
  const dockedHeight = isMobile ? "92%" : "78%";
  const dockedTopRadius = isMobile ? 16 : 12;
  const dockedRightRadius = isMobile ? 16 : 0;

  return (
    <>
      <motion.div
        className="absolute inset-0 z-40 bg-black/[0.025] dark:bg-black/20"
        data-testid="component.drawer.backdrop"
        initial={skipEntryAnimation ? false : { opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        transition={{ duration: 0.15 }}
        onClick={isFull ? undefined : onClose}
      />

      <motion.div
        data-testid="component.drawer"
        className="absolute z-50 flex flex-col bg-card dark:bg-[oklch(0.185_0.0018_34)] shadow-[-16px_-10px_44px_-18px_rgba(14,22,23,0.16)] dark:shadow-[-16px_-10px_44px_-14px_rgba(0,0,0,0.72),inset_0_1px_0_rgba(255,255,255,0.05)] overflow-hidden"
        initial={
          skipEntryAnimation
            ? false
            : {
                opacity: 0,
                scale: isMobile ? 1 : 0.97,
                x: 0,
                y: isMobile ? 24 : 14,
                bottom: 0,
                right: 0,
                width: "100%",
                maxWidth: dockedMaxW,
                height: dockedHeight,
                borderTopLeftRadius: dockedTopRadius,
                borderTopRightRadius: dockedRightRadius,
                borderTopWidth: 1,
                borderLeftWidth: isMobile ? 0 : 1,
                borderRightWidth: 0,
                borderBottomWidth: 0,
              }
        }
        animate={
          isFull
            ? {
                opacity: 1,
                scale: 1,
                x: 0,
                y: 0,
                bottom: 0,
                right: 0,
                width: "100%",
                maxWidth: vw,
                height: "100%",
                borderTopLeftRadius: 0,
                borderTopRightRadius: 0,
                borderTopWidth: 0,
                borderLeftWidth: 0,
                borderRightWidth: 0,
                borderBottomWidth: 0,
              }
            : {
                opacity: 1,
                scale: 1,
                x: 0,
                y: 0,
                bottom: 0,
                right: 0,
                width: "100%",
                maxWidth: dockedMaxW,
                height: dockedHeight,
                borderTopLeftRadius: dockedTopRadius,
                borderTopRightRadius: dockedRightRadius,
                borderTopWidth: 1,
                borderLeftWidth: isMobile ? 0 : 1,
                borderRightWidth: 0,
                borderBottomWidth: 0,
              }
        }
        exit={{ opacity: 0, scale: 0.98, x: 10, y: 10 }}
        transition={drawerTransition}
        style={{
          minHeight: "24rem",
          borderColor: "var(--border)",
          borderStyle: "solid",
        }}
      >
        {expanded ? (
          expandedContent
        ) : (
          <>
            <div className="flex h-11 items-center gap-2 px-5 shrink-0">
              <div className="flex min-w-0 flex-1 items-center gap-2">
                {icon && (
                  <span className="shrink-0 text-muted-foreground">
                    {icon}
                  </span>
                )}
                {typeof name === "string" ? (
                  <p className="min-w-0 truncate text-[14px] font-semibold tracking-[-0.02em]">
                    {name}
                  </p>
                ) : (
                  <div className="min-w-0 truncate">{name}</div>
                )}
                {headerMeta && (
                  <div className="flex min-w-0 shrink items-center overflow-hidden">
                    {headerMeta}
                  </div>
                )}
              </div>
              <div className="ml-auto flex items-center gap-1.5 shrink-0">
                {headerActions}
                {headerActions && (
                  <span className="mx-0.5 h-4 w-px bg-border/80" aria-hidden="true" />
                )}
                {/* Full-screen toggle is desktop-only; the mobile sheet is already
                    effectively full-bleed. */}
                {!isMobile && (
                  <button
                    type="button"
                    onClick={() => setFullscreen((v) => !v)}
                    aria-label={fullscreen ? "Exit full screen" : "Full screen"}
                    title={fullscreen ? "Exit full screen" : "Full screen"}
                    data-testid="component.drawer.fullscreen"
                    className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-[6px] text-muted-foreground hover:bg-muted hover:text-foreground transition-colors focus-visible:ring-2 focus-visible:ring-ring/50"
                  >
                    {fullscreen ? (
                      <ArrowsInSimple className="size-3.5" weight="regular" />
                    ) : (
                      <ArrowsOutSimple className="size-3.5" weight="regular" />
                    )}
                  </button>
                )}
                <button
                  type="button"
                  onClick={onClose}
                  aria-label="Close drawer"
                  title="Close (Esc)"
                  className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-[6px] text-muted-foreground hover:bg-muted hover:text-foreground transition-colors focus-visible:ring-2 focus-visible:ring-ring/50"
                >
                  <X className="size-3.5" weight="regular" />
                </button>
              </div>
            </div>

            {tabs.length > 0 && (
              <ComponentDrawerTabs
                key={initialTab}
                initialTab={initialTab}
                activeTab={activeTab}
                onTabChange={onTabChange}
                tabs={tabs}
                tabBarRight={tabBarRight}
                banner={banner}
              />
            )}

            {footer}
          </>
        )}
      </motion.div>
    </>
  );
}

function ComponentDrawerTabs({
  initialTab,
  activeTab: controlledTab,
  onTabChange,
  tabs,
  tabBarRight,
  banner,
}: {
  initialTab?: string;
  activeTab?: string;
  onTabChange?: (id: string) => void;
  tabs: DrawerTab[];
  tabBarRight?: React.ReactNode;
  banner?: React.ReactNode;
}) {
  const [internalTab, setInternalTab] = useState(initialTab);
  const activeTab = controlledTab ?? internalTab;
  const setActiveTab = onTabChange ?? setInternalTab;
  const headerRight = tabs.find((t) => t.id === activeTab)?.headerRight;

  return (
    <Tabs
      selectedKey={activeTab}
      onSelectionChange={(key) => setActiveTab(String(key))}
      className="flex flex-col flex-1 min-h-0"
    >
      {tabs.length > 1 && (
        <div className="flex h-9 shrink-0 items-center justify-between gap-3 border-b border-border px-5">
          <TabsList
            variant="line"
            className="h-9 group-data-horizontal/tabs:h-9 w-auto justify-start gap-5 border-b-0 p-0 overflow-x-auto [&>*]:flex-none"
          >
            {tabs.map((tab) => (
              <TabsTrigger
                key={tab.id}
                id={tab.id}
                data-testid={`component.drawer.tab.${tab.id}`}
                data-divider-before={tab.dividerBefore ? "true" : undefined}
                onHoverStart={tab.onHover}
                onFocus={tab.onHover}
                onPress={tab.onActivate ? () => tab.onActivate?.() : undefined}
                className={cn(
                  "h-full px-0 text-[12.5px]",
                  tab.dividerBefore &&
                    "ml-5 before:pointer-events-none before:absolute before:-left-5 before:top-1/2 before:h-3.5 before:w-px before:-translate-y-1/2 before:bg-border/80 before:content-['']",
                )}
              >
                {tab.label}
              </TabsTrigger>
            ))}
          </TabsList>
          {(headerRight || tabBarRight) && (
            <div className="flex items-center gap-2 shrink-0">
              {headerRight}
              {tabBarRight}
            </div>
          )}
        </div>
      )}
      {banner}
      {tabs.map((tab) => (
        <TabsContent
          key={tab.id}
          id={tab.id}
          className="flex-1 min-h-0"
        >
          {tab.content}
        </TabsContent>
      ))}
    </Tabs>
  );
}
