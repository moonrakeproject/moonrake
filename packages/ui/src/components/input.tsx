import type * as React from "react";
import {
  composeRenderProps,
  Input as InputPrimitive,
} from "react-aria-components";
import { cn } from "../lib/utils";

function Input({
  className,
  type,
  inputSize = "default",
  ...props
}: React.ComponentProps<typeof InputPrimitive> & {
  inputSize?: "default" | "sm";
}) {
  return (
    <InputPrimitive
      type={type}
      data-slot="input"
      data-size={inputSize}
      className={composeRenderProps(className, (className) =>
        cn(
          "w-full min-w-0 rounded-md border border-input bg-card px-3 py-1 transition-colors outline-none file:inline-flex file:h-6 file:border-0 file:bg-transparent file:text-xs file:font-medium file:text-foreground placeholder:text-muted-foreground/75 hover:border-border-strong focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/45 disabled:pointer-events-none disabled:cursor-not-allowed disabled:bg-muted/50 disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-2 aria-invalid:ring-destructive/20 dark:bg-white/[0.03] dark:disabled:bg-white/[0.02] dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40",
          inputSize === "sm" ? "h-8 px-2.5 text-[13px]" : "h-9 text-sm",
          className,
        ),
      )}
      {...props}
    />
  );
}

export { Input };
