import { Button, Spinner } from "@moonrake/ui";
import { Eye, RocketLaunch, Trash } from "@phosphor-icons/react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";
import * as api from "@/lib/api";
import { useCan } from "@/lib/auth";
import { cn } from "@/lib/utils";
import { ChangesetReviewDialog } from "./review-dialog";

export interface ChangesetBarProps {
  project: string;
  env: string;
  className?: string;
}

export function ChangesetBar({ project, env, className }: ChangesetBarProps) {
  const can = useCan(project, env);
  const canRead = can("changesets.read");
  const canWrite = can("changesets.write");
  const [reviewOpen, setReviewOpen] = useState(false);

  const changesetQuery = useQuery({
    ...api.changesets.get(project, env),
    enabled: Boolean(project && env && canRead),
  });

  const discardAll = useMutation(api.changesets.discardAll);
  const deployChangeset = useMutation(api.changesets.deploy);

  const count = changesetQuery.data?.changes.length ?? 0;

  const handleDiscardAll = async () => {
    try {
      await discardAll.mutateAsync({ project, env });
      toast.success("Discarded all staged changes");
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Failed to discard changeset",
      );
    }
  };

  const handleDeploy = async () => {
    try {
      const res = await deployChangeset.mutateAsync({ project, env });
      toast.success(
        `Deployed ${res.applied} ${res.applied === 1 ? "change" : "changes"}`,
      );
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Failed to deploy changeset",
      );
    }
  };

  if (count === 0) {
    return (
      <ChangesetReviewDialog
        project={project}
        env={env}
        open={reviewOpen}
        onOpenChange={setReviewOpen}
      />
    );
  }

  const busy = discardAll.isPending || deployChangeset.isPending;

  return (
    <>
      <div
        data-testid="changeset-bar"
        className={cn(
          "flex items-center gap-2 rounded-[10px] border border-border bg-card/95 px-3 py-1.5 text-xs shadow-[0_8px_28px_-8px_rgba(14,22,23,0.18),0_1px_3px_rgba(14,22,23,0.08)] backdrop-blur-md dark:border-white/[0.1] dark:shadow-[0_12px_36px_-8px_rgba(0,0,0,0.75),inset_0_1px_0_rgba(255,255,255,0.05)]",
          className,
        )}
      >
        <div className="flex items-center gap-2 pr-1">
          <span
            className="size-1.5 shrink-0 rounded-full bg-severity-warning"
            aria-hidden="true"
          />
          <span
            data-testid="changeset-count"
            className="font-medium whitespace-nowrap text-foreground"
          >
            {count} staged {count === 1 ? "change" : "changes"}
          </span>
        </div>

        <span className="h-4 w-px bg-border/80" aria-hidden="true" />

        <div className="flex items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onPress={() => setReviewOpen(true)}
            data-testid="changeset-review-button"
          >
            <Eye className="size-3.5" weight="regular" />
            Review
          </Button>

          {canWrite && (
            <>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                isDisabled={busy}
                onPress={() => void handleDiscardAll()}
                data-testid="changeset-discard-all-button"
                className="text-muted-foreground hover:text-destructive"
              >
                {discardAll.isPending ? (
                  <Spinner className="size-3" />
                ) : (
                  <Trash className="size-3.5" weight="regular" />
                )}
                Discard
              </Button>

              <Button
                type="button"
                size="xs"
                isDisabled={busy}
                onPress={() => void handleDeploy()}
                data-testid="changeset-deploy-button"
                className="ml-0.5"
              >
                {deployChangeset.isPending ? (
                  <Spinner className="size-3" />
                ) : (
                  <RocketLaunch className="size-3.5" weight="regular" />
                )}
                Deploy
              </Button>
            </>
          )}
        </div>
      </div>

      <ChangesetReviewDialog
        project={project}
        env={env}
        open={reviewOpen}
        onOpenChange={setReviewOpen}
      />
    </>
  );
}
