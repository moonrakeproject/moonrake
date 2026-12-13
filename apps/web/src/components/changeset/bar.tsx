import { Button, Spinner } from "@moonrake/ui";
import { Eye, RocketLaunch, Trash } from "@phosphor-icons/react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";
import {
  LAYOUT_BANNER_PRIORITY,
  LayoutBanner,
} from "@/components/layout-banner";
import { ChangesetBarActionsSlot } from "@/extensions";
import * as api from "@/lib/api";
import { useChangesetStream } from "@/lib/api/changeset-stream";
import { useCan } from "@/lib/auth";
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

  const enabled = Boolean(project && env && canRead);
  useChangesetStream(project, env, enabled);

  const changesetQuery = useQuery({
    ...api.changesets.get(project, env),
    enabled,
  });

  const discardAll = useMutation(api.changesets.discardAll);
  const deployChangeset = useMutation(api.changesets.deploy);

  const count = changesetQuery.data?.changes.length ?? 0;

  const handleDiscardAll = async () => {
    try {
      await discardAll.mutateAsync({ project, env });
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

  const busy = discardAll.isPending || deployChangeset.isPending;

  return (
    <>
      <LayoutBanner
        id="changeset"
        priority={LAYOUT_BANNER_PRIORITY.changeset}
        active={count > 0}
        tone="warning"
        testId="changeset-bar"
        className={className}
      >
        <div className="relative flex min-w-0 items-center gap-2">
          <span
            className="size-1.5 shrink-0 rounded-full bg-severity-warning"
            aria-hidden="true"
          />
          <span
            data-testid="changeset-count"
            className="truncate font-medium text-foreground"
          >
            {count} staged {count === 1 ? "change" : "changes"} in{" "}
            <span className="font-mono">{env}</span>
          </span>
        </div>

        <div className="relative flex shrink-0 items-center gap-1">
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

          <ChangesetBarActionsSlot
            project={project}
            env={env}
            changeset={changesetQuery.data}
          />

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
      </LayoutBanner>

      <ChangesetReviewDialog
        project={project}
        env={env}
        open={reviewOpen}
        onOpenChange={setReviewOpen}
      />
    </>
  );
}
