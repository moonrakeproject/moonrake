import type { EnqueuedTask } from "meilisearch";
import { z } from "zod";

export const taskInfoSchema = z.object({
  taskUid: z.number(),
  indexUid: z.string().nullable(),
  status: z.string(),
  type: z.string(),
  enqueuedAt: z.string(),
});

export function toTaskInfo(task: EnqueuedTask) {
  return {
    taskUid: task.taskUid,
    indexUid: task.indexUid ?? null,
    status: task.status,
    type: task.type,
    enqueuedAt: task.enqueuedAt,
  };
}
