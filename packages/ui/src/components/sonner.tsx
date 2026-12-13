import {
  CircleCheckIcon,
  InfoIcon,
  Loader2Icon,
  OctagonXIcon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react";
import { Toaster as Sonner, type ToasterProps } from "sonner";
import { cn } from "../lib/utils";

function Toaster({
  theme = "system",
  offset = 16,
  gap = 8,
  closeButton = true,
  icons,
  toastOptions,
  className,
  ...props
}: ToasterProps) {
  const { classNames, ...restToastOptions } = toastOptions ?? {};

  return (
    <Sonner
      theme={theme}
      offset={offset}
      gap={gap}
      closeButton={closeButton}
      className={cn("toaster group", className)}
      icons={{
        success: (
          <CircleCheckIcon className="size-4 text-severity-success-text" />
        ),
        info: <InfoIcon className="size-4 text-severity-info-text" />,
        warning: (
          <TriangleAlertIcon className="size-4 text-severity-warning-text" />
        ),
        error: <OctagonXIcon className="size-4 text-severity-critical-text" />,
        loading: (
          <Loader2Icon className="size-4 animate-spin text-muted-foreground" />
        ),
        close: <XIcon className="size-3.5" />,
        ...icons,
      }}
      toastOptions={{
        ...restToastOptions,
        unstyled: restToastOptions.unstyled ?? true,
        classNames: {
          ...classNames,
          toast: cn(
            "group/toast flex w-(--width) items-start gap-2.5 rounded-[10px] border border-border bg-popover/95 px-3.5 py-3 font-sans text-[13px] text-popover-foreground backdrop-blur-md",
            "shadow-[0_12px_32px_-8px_rgba(14,22,23,0.16),0_2px_6px_rgba(14,22,23,0.06)]",
            "dark:border-white/[0.1] dark:shadow-[0_16px_40px_-8px_rgba(0,0,0,0.72),inset_0_1px_0_rgba(255,255,255,0.07)]",
            "data-[type=success]:border-severity-success/30 dark:data-[type=success]:border-severity-success/25",
            "data-[type=info]:border-severity-info/30 dark:data-[type=info]:border-severity-info/25",
            "data-[type=warning]:border-severity-warning/35 dark:data-[type=warning]:border-severity-warning/30",
            "data-[type=error]:border-severity-critical/35 dark:data-[type=error]:border-severity-critical/30",
            "data-[expanded=false]:data-[front=false]:[&>*]:opacity-0",
            classNames?.toast,
          ),
          icon: cn(
            "relative flex h-[18px] w-4 shrink-0 items-center justify-center",
            classNames?.icon,
          ),
          content: cn("flex min-w-0 flex-1 flex-col gap-0.5", classNames?.content),
          title: cn(
            "text-[13px] font-medium leading-[18px] tracking-[-0.005em] text-popover-foreground",
            classNames?.title,
          ),
          description: cn(
            "text-xs leading-relaxed text-muted-foreground!",
            classNames?.description,
          ),
          actionButton: cn(
            "ml-auto inline-flex h-7 shrink-0 cursor-pointer items-center justify-center rounded-md bg-foreground px-2.5 text-xs font-medium text-background transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
            classNames?.actionButton,
          ),
          cancelButton: cn(
            "inline-flex h-7 shrink-0 cursor-pointer items-center justify-center rounded-md border border-border bg-transparent px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
            classNames?.cancelButton,
          ),
          closeButton: cn(
            "order-last -mr-1 -mt-0.5 inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md border-transparent! bg-transparent! text-muted-foreground/60! transition-colors hover:bg-muted! hover:text-foreground! focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
            classNames?.closeButton,
          ),
        },
      }}
      {...props}
    />
  );
}

export { Toaster };
