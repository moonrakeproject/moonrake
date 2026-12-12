import { z } from "zod";
import { seaweedfs } from "../../component.ts";

export const listBuckets = seaweedfs.query
  .role("viewer")
  .displayName("List Buckets")
  .description("List all S3 buckets in the SeaweedFS instance")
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
    const res = await ctx.s3.listBuckets();
    return {
      buckets: [...res.buckets],
    };
  });
