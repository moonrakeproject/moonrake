import type * as React from "react";
import { useCallback, useRef, useState } from "react";
import { cn } from "../lib/utils";

export interface SplitPaneProps {
  direction?: "horizontal" | "vertical";
  defaultSize?: number;
  size?: number;
  onSizeChange?: (size: number) => void;
  minSize?: number;
  maxSize?: number;
  first: React.ReactNode;
  second: React.ReactNode;
  disabled?: boolean;
  className?: string;
  firstClassName?: string;
  secondClassName?: string;
}

function clampSize(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function SplitPane({
  direction = "horizontal",
  defaultSize = 50,
  size: controlledSize,
  onSizeChange,
  minSize = 15,
  maxSize = 85,
  first,
  second,
  disabled = false,
  className,
  firstClassName,
  secondClassName,
}: SplitPaneProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [uncontrolledSize, setUncontrolledSize] = useState(() =>
    clampSize(defaultSize, minSize, maxSize),
  );
  const [dragging, setDragging] = useState(false);

  const currentSize = clampSize(
    controlledSize ?? uncontrolledSize,
    minSize,
    maxSize,
  );

  const updateSize = useCallback(
    (next: number) => {
      const clamped = clampSize(next, minSize, maxSize);
      if (controlledSize === undefined) {
        setUncontrolledSize(clamped);
      }
      onSizeChange?.(clamped);
    },
    [controlledSize, maxSize, minSize, onSizeChange],
  );

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (disabled) return;
      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);
      setDragging(true);
    },
    [disabled],
  );

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!dragging || disabled) return;
      const container = containerRef.current;
      if (!container) return;
      const rect = container.getBoundingClientRect();
      if (direction === "horizontal") {
        if (rect.width <= 0) return;
        const pct = ((e.clientX - rect.left) / rect.width) * 100;
        updateSize(pct);
      } else {
        if (rect.height <= 0) return;
        const pct = ((e.clientY - rect.top) / rect.height) * 100;
        updateSize(pct);
      }
    },
    [direction, disabled, dragging, updateSize],
  );

  const handlePointerUp = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!dragging) return;
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
      setDragging(false);
    },
    [dragging],
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (disabled) return;
      const step = e.shiftKey ? 10 : 2;
      if (direction === "horizontal") {
        if (e.key === "ArrowLeft") {
          e.preventDefault();
          updateSize(currentSize - step);
        } else if (e.key === "ArrowRight") {
          e.preventDefault();
          updateSize(currentSize + step);
        }
      } else {
        if (e.key === "ArrowUp") {
          e.preventDefault();
          updateSize(currentSize - step);
        } else if (e.key === "ArrowDown") {
          e.preventDefault();
          updateSize(currentSize + step);
        }
      }
      if (e.key === "Home") {
        e.preventDefault();
        updateSize(minSize);
      } else if (e.key === "End") {
        e.preventDefault();
        updateSize(maxSize);
      }
    },
    [currentSize, direction, disabled, maxSize, minSize, updateSize],
  );

  const isHorizontal = direction === "horizontal";

  return (
    <div
      ref={containerRef}
      data-slot="split-pane"
      data-direction={direction}
      className={cn(
        "flex size-full min-h-0 min-w-0 overflow-hidden",
        isHorizontal ? "flex-row" : "flex-col",
        dragging && "select-none",
        className,
      )}
    >
      <div
        data-slot="split-pane-first"
        className={cn("min-h-0 min-w-0 overflow-hidden", firstClassName)}
        style={{ flexBasis: `${currentSize}%`, flexGrow: 0, flexShrink: 0 }}
      >
        {first}
      </div>

      <div
        role="separator"
        tabIndex={disabled ? -1 : 0}
        aria-orientation={isHorizontal ? "vertical" : "horizontal"}
        aria-valuenow={Math.round(currentSize)}
        aria-valuemin={minSize}
        aria-valuemax={maxSize}
        aria-label="Resize panels"
        data-slot="split-pane-handle"
        data-dragging={dragging || undefined}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onDoubleClick={() => {
          if (!disabled) updateSize(defaultSize);
        }}
        onKeyDown={handleKeyDown}
        className={cn(
          "group/handle relative shrink-0 bg-border transition-colors outline-none focus-visible:bg-primary",
          isHorizontal
            ? "w-px cursor-col-resize after:absolute after:inset-y-0 after:-inset-x-1.5"
            : "h-px cursor-row-resize after:absolute after:inset-x-0 after:-inset-y-1.5",
          !disabled && "hover:bg-primary/60 data-[dragging=true]:bg-primary",
          disabled && "pointer-events-none opacity-50",
        )}
      />

      <div
        data-slot="split-pane-second"
        className={cn("min-h-0 min-w-0 flex-1 overflow-hidden", secondClassName)}
      >
        {second}
      </div>
    </div>
  );
}

export { SplitPane };
