import { ListBucketsCommand } from "@aws-sdk/client-s3";
import { z } from "zod";
import { objectStorage } from "../../../components/object-storage/index.ts";

export const list = objectStorage.query
  .role("viewer")
  .displayName("List Buckets")
  .description("List all S3 buckets in the object storage instance")
  .output(
    z.object({
      buckets: z.array(
        z.object({
          name: z.string(),
          creationDate: z.string(),
        }),
      ),
    }),
  )
  .handler(async ({ ctx }) => {
    const res = await ctx.s3.send(new ListBucketsCommand({}), {
      abortSignal: ctx.signal,
    });
    const buckets: { name: string; creationDate: string }[] = [];
    for (const bucket of res.Buckets ?? []) {
      if (!bucket.Name) continue;
      buckets.push({
        name: bucket.Name,
        creationDate: bucket.CreationDate?.toISOString() ?? "",
      });
    }
    return { buckets };
  });
