import { AlertCircleIcon, RefreshCwIcon } from "lucide-react";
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
  className,
  ...props
}: ErrorStateProps) {
  const detail = resolveErrorMessage(message, error);

  return (
    <div
      role="alert"
      data-slot="error-state"
      className={cn(
        "flex flex-col items-center justify-center rounded-lg border border-severity-critical/20 bg-severity-critical/5 text-center",
        compact ? "gap-2 px-4 py-6" : "gap-3 px-6 py-10",
        className,
      )}
      {...props}
    >
      <div className="flex size-9 items-center justify-center rounded-lg border border-severity-critical/25 bg-card text-severity-critical-text">
        <AlertCircleIcon className="size-4" />
      </div>
      <div className="max-w-md space-y-1">
        <p className="text-sm font-medium text-foreground">{title}</p>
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
