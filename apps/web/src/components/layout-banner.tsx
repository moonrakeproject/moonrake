import * as React from "react";
import { createPortal } from "react-dom";
import { cn } from "@/lib/utils";

export type LayoutBannerTone = "warning" | "critical" | "info" | "neutral";

export const LAYOUT_BANNER_PRIORITY: {
  readonly changeset: number;
  readonly critical: number;
  readonly notice: number;
  readonly extension: number;
} = {
  changeset: 100,
  critical: 80,
  notice: 50,
  extension: 20,
};

interface BannerRegistration {
  readonly id: string;
  readonly priority: number;
}

interface LayoutBannerContextValue {
  readonly slotEl: HTMLElement | null;
  readonly activeId: string | null;
  readonly register: (id: string, priority: number) => void;
  readonly unregister: (id: string) => void;
}

const LayoutBannerContext = React.createContext<LayoutBannerContextValue>({
  slotEl: null,
  activeId: null,
  register: () => {},
  unregister: () => {},
});

function pickActiveBannerId(
  registrations: readonly BannerRegistration[],
): string | null {
  let winner: BannerRegistration | null = null;
  for (const entry of registrations) {
    if (!winner || entry.priority > winner.priority) {
      winner = entry;
    }
  }
  return winner ? winner.id : null;
}

const TONE_CLASSES: Readonly<Record<LayoutBannerTone, string>> = {
  warning:
    "border-severity-warning/20 before:bg-severity-warning/[0.07]",
  critical:
    "border-severity-critical/25 before:bg-severity-critical/[0.08]",
  info: "border-severity-info/20 before:bg-severity-info/[0.07]",
  neutral: "border-border before:bg-muted/40",
};

export interface LayoutBannerProviderArgs {
  children: React.ReactNode;
}

export function LayoutBannerProvider({ children }: LayoutBannerProviderArgs) {
  const [slotEl, setSlotEl] = React.useState<HTMLElement | null>(null);
  const [registrations, setRegistrations] = React.useState<
    readonly BannerRegistration[]
  >([]);

  const register = React.useCallback((id: string, priority: number) => {
    setRegistrations((prev) => {
      const existing = prev.find((item) => item.id === id);
      if (existing && existing.priority === priority) return prev;
      return [...prev.filter((item) => item.id !== id), { id, priority }];
    });
  }, []);

  const unregister = React.useCallback((id: string) => {
    setRegistrations((prev) => {
      if (!prev.some((item) => item.id === id)) return prev;
      return prev.filter((item) => item.id !== id);
    });
  }, []);

  const activeId = React.useMemo(
    () => pickActiveBannerId(registrations),
    [registrations],
  );

  const value = React.useMemo(
    () => ({ slotEl, activeId, register, unregister }),
    [slotEl, activeId, register, unregister],
  );

  return (
    <LayoutBannerContext.Provider value={value}>
      <LayoutBannerSlotRefContext.Provider value={setSlotEl}>
        {children}
      </LayoutBannerSlotRefContext.Provider>
    </LayoutBannerContext.Provider>
  );
}

const LayoutBannerSlotRefContext = React.createContext<
  (el: HTMLElement | null) => void
>(() => {});

/**
 * Host anchor rendered once at the top of `SidebarInset`. Only the
 * highest-priority active `LayoutBanner` portals into this slot.
 */
export function LayoutBannerSlot() {
  const setSlotEl = React.useContext(LayoutBannerSlotRefContext);
  return (
    <div
      ref={setSlotEl}
      data-slot="layout-banner-slot"
      className="pointer-events-none absolute inset-x-0 top-0 z-30"
    />
  );
}

export interface LayoutBannerArgs {
  readonly id: string;
  readonly priority: number;
  readonly active?: boolean;
  readonly tone?: LayoutBannerTone;
  readonly className?: string;
  readonly testId?: string;
  readonly children: React.ReactNode;
}

export function LayoutBanner({
  id,
  priority,
  active = true,
  tone = "neutral",
  className,
  testId,
  children,
}: LayoutBannerArgs) {
  const { slotEl, activeId, register, unregister } =
    React.useContext(LayoutBannerContext);

  React.useEffect(() => {
    if (!active) {
      unregister(id);
      return;
    }
    register(id, priority);
    return () => unregister(id);
  }, [active, id, priority, register, unregister]);

  if (!active || activeId !== id || !slotEl) {
    return null;
  }

  return createPortal(
    <div
      data-slot="layout-banner"
      data-testid={testId}
      className={cn(
        "pointer-events-auto relative flex h-9 items-center justify-between gap-3 border-b bg-background/85 px-4 text-xs backdrop-blur-md animate-in fade-in-0 duration-150 before:pointer-events-none before:absolute before:inset-0",
        TONE_CLASSES[tone],
        className,
      )}
    >
      {children}
    </div>,
    slotEl,
  );
}
