import { CheckIcon, ChevronDownIcon, CopyIcon } from "lucide-react";
import * as React from "react";
import { cn } from "../lib/utils";
import { Button } from "./button";

export interface SelectProps
  extends Omit<React.ComponentProps<"select">, "size"> {
  selectSize?: "default" | "sm" | "xs";
  wrapperClassName?: string;
}

function Select({
  selectSize = "sm",
  className,
  wrapperClassName,
  children,
  ...props
}: SelectProps) {
  return (
    <div
      data-slot="select"
      className={cn("relative inline-flex w-full items-center", wrapperClassName)}
    >
      <select
        className={cn(
          "w-full min-w-0 cursor-pointer appearance-none rounded-md border border-input bg-card pr-8 text-foreground transition-colors outline-none [color-scheme:light] dark:[color-scheme:dark] hover:border-border-strong focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/45 disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-2 aria-invalid:ring-destructive/20 dark:bg-white/[0.03] [&>option]:bg-popover [&>option]:text-popover-foreground",
          selectSize === "xs"
            ? "h-7 px-2 text-xs"
            : selectSize === "sm"
              ? "h-8 px-2.5 text-[13px]"
              : "h-9 px-3 text-sm",
          className,
        )}
        {...props}
      >
        {children}
      </select>
      <ChevronDownIcon
        aria-hidden="true"
        className="pointer-events-none absolute right-2.5 size-3.5 text-muted-foreground"
      />
    </div>
  );
}

export interface CheckboxProps
  extends Omit<React.ComponentProps<"input">, "type"> {
  label?: React.ReactNode;
  description?: React.ReactNode;
  containerClassName?: string;
}

function Checkbox({
  label,
  description,
  className,
  containerClassName,
  id,
  checked,
  disabled,
  ...props
}: CheckboxProps) {
  const generatedId = React.useId();
  const inputId = id ?? generatedId;

  return (
    <label
      htmlFor={inputId}
      data-slot="checkbox"
      className={cn(
        "inline-flex items-start gap-2.5 select-none",
        disabled ? "cursor-not-allowed opacity-50" : "cursor-pointer",
        containerClassName,
      )}
    >
      <span className="relative mt-0.5 flex size-4 shrink-0 items-center justify-center">
        <input
          id={inputId}
          type="checkbox"
          checked={checked}
          disabled={disabled}
          className={cn(
            "peer absolute inset-0 m-0 size-4 cursor-pointer appearance-none rounded-[4px] border border-border-strong bg-card transition-colors outline-none hover:border-foreground/40 focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/45 checked:border-primary checked:bg-primary disabled:cursor-not-allowed dark:bg-white/[0.04] dark:checked:border-primary dark:checked:bg-primary",
            className,
          )}
          {...props}
        />
        <CheckIcon
          aria-hidden="true"
          className="pointer-events-none relative z-10 size-3 stroke-[2.75] text-primary-foreground opacity-0 transition-opacity peer-checked:opacity-100"
        />
      </span>
      {(label || description) && (
        <span className="min-w-0 space-y-0.5">
          {label && (
            <span className="block text-[13px] font-medium leading-snug text-foreground">
              {label}
            </span>
          )}
          {description && (
            <span className="block text-xs leading-relaxed text-muted-foreground">
              {description}
            </span>
          )}
        </span>
      )}
    </label>
  );
}

export interface SwitchProps
  extends Omit<React.ComponentProps<"input">, "type"> {
  label?: React.ReactNode;
  description?: React.ReactNode;
  containerClassName?: string;
}

function Switch({
  label,
  description,
  className,
  containerClassName,
  id,
  checked,
  disabled,
  ...props
}: SwitchProps) {
  const generatedId = React.useId();
  const inputId = id ?? generatedId;

  return (
    <label
      htmlFor={inputId}
      data-slot="switch"
      className={cn(
        "inline-flex items-center gap-2.5 select-none",
        disabled ? "cursor-not-allowed opacity-50" : "cursor-pointer",
        containerClassName,
      )}
    >
      <span className="relative inline-flex h-5 w-9 shrink-0 items-center">
        <input
          id={inputId}
          type="checkbox"
          role="switch"
          checked={checked}
          disabled={disabled}
          className={cn(
            "peer absolute inset-0 m-0 h-5 w-9 cursor-pointer appearance-none rounded-full border border-border-strong bg-muted transition-colors outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/45 checked:border-primary checked:bg-primary disabled:cursor-not-allowed dark:bg-white/[0.08] dark:checked:border-primary dark:checked:bg-primary",
            className,
          )}
          {...props}
        />
        <span
          aria-hidden="true"
          className="pointer-events-none relative z-10 ml-0.5 size-3.5 rounded-full bg-white shadow-xs transition-transform duration-150 peer-checked:translate-x-4"
        />
      </span>
      {(label || description) && (
        <span className="min-w-0 space-y-0.5">
          {label && (
            <span className="block text-[13px] font-medium leading-snug text-foreground">
              {label}
            </span>
          )}
          {description && (
            <span className="block text-xs leading-relaxed text-muted-foreground">
              {description}
            </span>
          )}
        </span>
      )}
    </label>
  );
}

export interface SegmentedOption<T extends string> {
  value: T;
  label: React.ReactNode;
  icon?: React.ReactNode;
  disabled?: boolean;
  testId?: string;
}

export interface SegmentedControlProps<T extends string> {
  value: T;
  onChange: (value: T) => void;
  options: readonly SegmentedOption<T>[];
  disabled?: boolean;
  className?: string;
  "aria-label"?: string;
}

function SegmentedControl<T extends string>({
  value,
  onChange,
  options,
  disabled = false,
  className,
  "aria-label": ariaLabel,
}: SegmentedControlProps<T>) {
  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      data-slot="segmented-control"
      className={cn(
        "grid gap-1 rounded-lg border border-border bg-surface p-1",
        className,
      )}
      style={{
        gridTemplateColumns: `repeat(${Math.max(1, options.length)}, minmax(0, 1fr))`,
      }}
    >
      {options.map((opt) => {
        const selected = opt.value === value;
        const isDisabled = disabled || opt.disabled;
        return (
          <button
            key={opt.value}
            type="button"
            role="radio"
            aria-checked={selected}
            disabled={isDisabled}
            data-testid={opt.testId}
            onClick={() => onChange(opt.value)}
            className={cn(
              "inline-flex h-8 cursor-pointer items-center justify-center gap-1.5 rounded-md px-3 text-xs font-medium transition-all outline-none focus-visible:ring-2 focus-visible:ring-ring/45 disabled:pointer-events-none disabled:opacity-50 [&_svg]:size-3.5",
              selected
                ? "border border-border bg-card text-foreground shadow-[0_1px_2px_rgba(0,0,0,0.08)] dark:border-white/[0.1] dark:bg-surface-elevated dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.06)]"
                : "border border-transparent text-muted-foreground hover:text-foreground",
            )}
          >
            {opt.icon}
            <span className="truncate">{opt.label}</span>
          </button>
        );
      })}
    </div>
  );
}

export interface MonoChipProps extends React.ComponentProps<"span"> {
  tone?: "default" | "accent" | "warning" | "muted";
}

function MonoChip({
  tone = "default",
  className,
  ...props
}: MonoChipProps) {
  return (
    <span
      data-slot="mono-chip"
      className={cn(
        "inline-flex items-center gap-1 rounded-[5px] border px-1.5 py-0.5 font-mono text-[11px] leading-tight",
        tone === "accent"
          ? "border-primary/25 bg-primary/8 text-primary"
          : tone === "warning"
            ? "border-severity-warning/30 bg-severity-warning/10 text-severity-warning-text"
            : tone === "muted"
              ? "border-transparent bg-muted/60 text-muted-foreground"
              : "border-border bg-muted/45 text-foreground/85 dark:bg-white/[0.04]",
        className,
      )}
      {...props}
    />
  );
}

export interface ClipboardWriter {
  writeText?: (value: string) => Promise<void>;
}

export interface CreateCopyControllerArgs {
  onCopiedChange: (copied: boolean) => void;
  resetDelayMs?: number;
  getClipboard?: () => ClipboardWriter | undefined;
}

export interface CopyController {
  copy(value: string): void;
  dispose(): void;
}

const COPY_RESET_DELAY_MS = 1400;

function defaultGetClipboard(): ClipboardWriter | undefined {
  if (typeof navigator === "undefined") return undefined;
  return navigator.clipboard;
}

function createController({
  onCopiedChange,
  resetDelayMs = COPY_RESET_DELAY_MS,
  getClipboard = defaultGetClipboard,
}: CreateCopyControllerArgs): CopyController {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  return {
    copy(value: string) {
      if (disposed) return;
      const clipboard = getClipboard();
      if (!clipboard || typeof clipboard.writeText !== "function") {
        return;
      }
      try {
        void Promise.resolve(clipboard.writeText(value))
          .then(() => {
            if (disposed) return;
            onCopiedChange(true);
            clearTimer();
            timer = setTimeout(() => {
              timer = null;
              if (!disposed) onCopiedChange(false);
            }, resetDelayMs);
          })
          .catch(() => {});
      } catch {
        // Ignore synchronous clipboard errors
      }
    },
    dispose() {
      disposed = true;
      clearTimer();
    },
  };
}

const copyButton = { createController };

export interface CopyButtonProps {
  value: string;
  label?: string;
  copiedLabel?: string;
  title?: string;
  size?: "xs" | "icon-xs";
  variant?: "ghost" | "outline";
  className?: string;
  "data-testid"?: string;
}

function CopyButton({
  value,
  label,
  copiedLabel = "Copied",
  title = "Copy to clipboard",
  size,
  variant = "ghost",
  className,
  "data-testid": testId,
}: CopyButtonProps) {
  const [copied, setCopied] = React.useState(false);
  const controllerRef = React.useRef<CopyController | null>(null);

  React.useEffect(() => {
    const controller = copyButton.createController({
      onCopiedChange: setCopied,
    });
    controllerRef.current = controller;
    return () => {
      controller.dispose();
      controllerRef.current = null;
    };
  }, []);

  const handleCopy = () => {
    controllerRef.current?.copy(value);
  };

  const resolvedSize = size ?? (label ? "xs" : "icon-xs");

  return (
    <Button
      type="button"
      variant={variant}
      size={resolvedSize}
      onPress={handleCopy}
      aria-label={label ?? title}
      data-testid={testId}
      className={cn(
        "text-muted-foreground hover:text-foreground",
        copied && "text-severity-success-text hover:text-severity-success-text",
        className,
      )}
    >
      {copied ? (
        <CheckIcon className="size-3.5" />
      ) : (
        <CopyIcon className="size-3.5" />
      )}
      {label && <span>{copied ? copiedLabel : label}</span>}
    </Button>
  );
}

export {
  Checkbox,
  CopyButton,
  copyButton,
  MonoChip,
  SegmentedControl,
  Select,
  Switch,
};
