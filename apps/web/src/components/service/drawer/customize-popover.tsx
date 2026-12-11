import { Eye, EyeSlash, SlidersHorizontal } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";

export interface CustomizeVisibilityItem {
  readonly key: string;
  readonly label: string;
  readonly subtitle?: string;
  readonly hidden: boolean;
  readonly onToggle: () => void;
}

export interface CustomizeVisibilityPopoverProps {
  readonly title: string;
  readonly items: readonly CustomizeVisibilityItem[];
  readonly hiddenCount: number;
  readonly onReset: () => void;
  readonly buttonLabel?: string;
  readonly align?: "left" | "right";
  readonly testId?: string;
}

export function CustomizeVisibilityPopover({
  title,
  items,
  hiddenCount,
  onReset,
  buttonLabel = "Customize",
  align = "right",
  testId = "customize-visibility-trigger",
}: CustomizeVisibilityPopoverProps) {
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;

    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target;
      if (
        containerRef.current &&
        target instanceof Node &&
        !containerRef.current.contains(target)
      ) {
        setOpen(false);
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
      }
    };

    document.addEventListener("mousedown", handlePointerDown);
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [open]);

  if (items.length === 0) return null;

  return (
    <div ref={containerRef} className="relative inline-flex">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-haspopup="menu"
        data-testid={testId}
        className={cn(
          "inline-flex h-6.5 cursor-pointer items-center gap-1 rounded-[5px] px-2 text-[11.5px] font-medium transition-colors",
          open || hiddenCount > 0
            ? "bg-muted text-foreground"
            : "text-muted-foreground hover:bg-muted/70 hover:text-foreground",
        )}
      >
        <SlidersHorizontal className="size-3" weight="regular" />
        <span>{buttonLabel}</span>
        {hiddenCount > 0 && (
          <span className="rounded bg-background/80 px-1 text-[10px] tabular-nums text-muted-foreground">
            {hiddenCount} hidden
          </span>
        )}
      </button>

      {open && (
        <div
          role="menu"
          className={cn(
            "absolute top-full z-50 mt-1.5 w-64 rounded-lg border border-border bg-popover p-2 text-popover-foreground shadow-lg",
            align === "right" ? "right-0" : "left-0",
          )}
        >
          <div className="flex items-center justify-between gap-2 px-2 py-1">
            <span className="text-[11px] font-semibold tracking-wide text-muted-foreground uppercase">
              {title}
            </span>
            {hiddenCount > 0 && (
              <button
                type="button"
                onClick={onReset}
                data-testid={`${testId}-reset`}
                className="cursor-pointer rounded px-1.5 py-0.5 text-[11px] font-medium text-primary hover:bg-primary/10 transition-colors"
              >
                Reset hidden
              </button>
            )}
          </div>

          <div className="mt-1 max-h-56 space-y-0.5 overflow-y-auto">
            {items.map((item) => (
              <button
                key={item.key}
                type="button"
                role="menuitemcheckbox"
                aria-checked={!item.hidden}
                onClick={item.onToggle}
                className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors hover:bg-muted/70"
              >
                <span className="min-w-0 flex-1">
                  <span
                    className={cn(
                      "block truncate font-medium",
                      item.hidden && "text-muted-foreground line-through",
                    )}
                  >
                    {item.label}
                  </span>
                  {item.subtitle && (
                    <span className="block truncate font-mono text-[10.5px] text-muted-foreground">
                      {item.subtitle}
                    </span>
                  )}
                </span>
                <span className="shrink-0 text-muted-foreground">
                  {item.hidden ? (
                    <EyeSlash className="size-3.5" weight="regular" />
                  ) : (
                    <Eye className="size-3.5 text-primary" weight="regular" />
                  )}
                </span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
