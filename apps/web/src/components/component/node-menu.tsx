import {
  GearSix,
  Pulse,
  Scroll,
  SidebarSimple,
  Trash,
} from "@phosphor-icons/react";
import { useEffect, useRef } from "react";
import { cn } from "@/lib/utils";

export function NodeContextMenu({
  x,
  y,
  onOpen,
  onOpenTab,
  onDelete,
  onClose,
}: {
  x: number;
  y: number;
  onOpen: () => void;
  onOpenTab: (tab: "logs" | "events" | "settings") => void;
  /** Omitted when the user may not delete the component. */
  onDelete?: () => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const firstItem = ref.current?.querySelector<HTMLButtonElement>(
      '[role="menuitem"]',
    );
    firstItem?.focus();
  }, []);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (e.target instanceof Node && !ref.current?.contains(e.target)) {
        onClose();
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      const items = Array.from(
        ref.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ??
          [],
      );
      if (items.length === 0) return;
      e.preventDefault();
      const idx = items.findIndex((el) => el === document.activeElement);
      const nextIdx =
        e.key === "ArrowDown"
          ? (idx + 1) % items.length
          : (idx - 1 + items.length) % items.length;
      items[nextIdx]?.focus();
    };
    document.addEventListener("mousedown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown, true);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [onClose]);

  const left = Math.max(8, Math.min(x, window.innerWidth - 204));
  const top = Math.max(8, Math.min(y, window.innerHeight - 224));

  return (
    <div
      ref={ref}
      role="menu"
      aria-label="Component actions"
      style={{ left, top }}
      className="fixed z-50 w-48 rounded-md border bg-popover p-1 text-popover-foreground shadow-md animate-in fade-in-0 zoom-in-95 duration-100"
    >
      <MenuItem onClick={onOpen} testId="component.node-menu.open">
        <SidebarSimple className="size-3.5" weight="regular" />
        Open
      </MenuItem>
      <MenuItem
        onClick={() => onOpenTab("logs")}
        testId="component.node-menu.logs"
      >
        <Scroll className="size-3.5" weight="regular" />
        Logs
      </MenuItem>
      <MenuItem
        onClick={() => onOpenTab("events")}
        testId="component.node-menu.events"
      >
        <Pulse className="size-3.5" weight="regular" />
        Events
      </MenuItem>
      <MenuItem
        onClick={() => onOpenTab("settings")}
        testId="component.node-menu.settings"
      >
        <GearSix className="size-3.5" weight="regular" />
        Settings
      </MenuItem>
      {onDelete && (
        <>
          <div className="my-1 h-px bg-border" />
          <MenuItem
            onClick={onDelete}
            variant="danger"
            testId="component.node-menu.delete"
          >
            <Trash className="size-3.5" weight="regular" />
            Delete
          </MenuItem>
        </>
      )}
    </div>
  );
}

function MenuItem({
  children,
  onClick,
  variant,
  testId,
}: {
  children: React.ReactNode;
  onClick: () => void;
  variant?: "danger";
  testId?: string;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      onClick={onClick}
      data-testid={testId}
      className={cn(
        "flex w-full cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm outline-none transition-colors hover:bg-accent focus-visible:bg-accent",
        variant === "danger" &&
          "text-destructive hover:bg-destructive/10 focus-visible:bg-destructive/10",
      )}
    >
      {children}
    </button>
  );
}
