import type * as React from "react";
import { useState } from "react";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "./alert-dialog";
import { Button } from "./button";
import { Input } from "./input";
import { Spinner } from "./spinner";

export interface ActionButtonConfirm {
  title?: string;
  description?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  confirmInput?: string;
}

export interface ActionButtonProps
  extends Omit<React.ComponentProps<typeof Button>, "onPress" | "children"> {
  children?: React.ReactNode;
  onAction?: () => void | Promise<void>;
  onError?: (error: unknown) => void;
  isLoading?: boolean;
  loadingLabel?: React.ReactNode;
  icon?: React.ReactNode;
  confirm?: ActionButtonConfirm;
}

function ActionButton({
  onAction,
  onError,
  isLoading = false,
  loadingLabel,
  icon,
  confirm,
  isDisabled,
  variant = "default",
  children,
  ...props
}: ActionButtonProps) {
  const [pending, setPending] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [confirmValue, setConfirmValue] = useState("");

  const busy = isLoading || pending;

  const runAction = async () => {
    if (!onAction || busy) return;
    setPending(true);
    try {
      await onAction();
      setConfirmOpen(false);
      setConfirmValue("");
    } catch (err) {
      onError?.(err);
    } finally {
      setPending(false);
    }
  };

  const handlePress = () => {
    if (confirm) {
      setConfirmOpen(true);
      return;
    }
    void runAction();
  };

  const confirmBlocked =
    busy || (confirm?.confirmInput ? confirmValue !== confirm.confirmInput : false);

  return (
    <>
      <Button
        data-slot="action-button"
        variant={variant}
        isDisabled={isDisabled || busy}
        onPress={handlePress}
        {...props}
      >
        {busy ? <Spinner className="size-3.5" /> : icon}
        {busy && loadingLabel ? loadingLabel : children}
      </Button>

      {confirm && (
        <AlertDialog
          isOpen={confirmOpen}
          onOpenChange={(next) => {
            if (!busy) setConfirmOpen(next);
            if (!next) setConfirmValue("");
          }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>
              {confirm.title ?? "Confirm action"}
            </AlertDialogTitle>
            {confirm.description && (
              <AlertDialogDescription>
                {confirm.description}
              </AlertDialogDescription>
            )}
          </AlertDialogHeader>

          {confirm.confirmInput && (
            <div className="space-y-2">
              <p className="text-xs text-muted-foreground">
                Type{" "}
                <span className="font-mono font-medium text-foreground">
                  {confirm.confirmInput}
                </span>{" "}
                to confirm.
              </p>
              <Input
                value={confirmValue}
                onChange={(e) => setConfirmValue(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !confirmBlocked) {
                    e.preventDefault();
                    void runAction();
                  }
                }}
                placeholder={confirm.confirmInput}
                disabled={busy}
                autoFocus
                autoComplete="off"
              />
            </div>
          )}

          <AlertDialogFooter>
            <AlertDialogCancel isDisabled={busy}>
              {confirm.cancelLabel ?? "Cancel"}
            </AlertDialogCancel>
            <Button
              variant={variant === "destructive" ? "destructive" : "default"}
              isDisabled={confirmBlocked}
              onPress={() => {
                void runAction();
              }}
            >
              {busy && <Spinner className="size-3.5" />}
              {confirm.confirmLabel ?? "Confirm"}
            </Button>
          </AlertDialogFooter>
        </AlertDialog>
      )}
    </>
  );
}

export { ActionButton };
