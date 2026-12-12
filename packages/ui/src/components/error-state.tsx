import { AlertCircleIcon, LockIcon, RefreshCwIcon } from "lucide-react";
import type * as React from "react";
import { cn } from "../lib/utils";
import { Button } from "./button";

export interface ErrorStateProps extends React.ComponentProps<"div"> {
  title?: string;
  message?: string;
  error?: Error | string | null;
  onRetry?: () => void;
  retryLabel?: string;
  compact?: boolean;
  tone?: "error" | "neutral";
}

function resolveErrorMessage(
  message: string | undefined,
  error: Error | string | null | undefined,
): string | undefined {
  if (message) return message;
  if (typeof error === "string") return error;
  if (error instanceof Error) return error.message;
  return undefined;
}

function ErrorState({
  title = "Something went wrong",
  message,
  error,
  onRetry,
  retryLabel = "Try again",
  compact = false,
  tone = "error",
  className,
  ...props
}: ErrorStateProps) {
  const detail = resolveErrorMessage(message, error);
  const isNeutral = tone === "neutral";

  return (
    <div
      role="alert"
      data-slot="error-state"
      className={cn(
        "flex flex-col items-center justify-center rounded-[10px] border text-center",
        isNeutral
          ? "border-border bg-card shadow-[0_1px_2px_rgba(14,22,23,0.03)] dark:shadow-[0_2px_10px_-4px_rgba(0,0,0,0.45),inset_0_1px_0_rgba(255,255,255,0.03)]"
          : "border-severity-critical/20 bg-severity-critical/[0.04]",
        compact ? "gap-2 px-4 py-6" : "gap-3 px-6 py-10",
        className,
      )}
      {...props}
    >
      <div
        className={cn(
          "flex size-9 items-center justify-center rounded-lg border bg-card",
          isNeutral
            ? "border-border text-muted-foreground"
            : "border-severity-critical/25 text-severity-critical-text",
        )}
      >
        {isNeutral ? (
          <LockIcon className="size-4" />
        ) : (
          <AlertCircleIcon className="size-4" />
        )}
      </div>
      <div className="max-w-md space-y-1">
        <p className="text-[13.5px] font-medium tracking-[-0.01em] text-foreground">
          {title}
        </p>
        {detail && (
          <p className="text-xs leading-relaxed text-muted-foreground break-words">
            {detail}
          </p>
        )}
      </div>
      {onRetry && (
        <Button variant="outline" size="sm" onPress={onRetry} className="mt-1">
          <RefreshCwIcon className="size-3.5" />
          {retryLabel}
        </Button>
      )}
    </div>
  );
}

export { ErrorState };
