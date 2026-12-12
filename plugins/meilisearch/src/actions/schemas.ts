import { z } from "zod";

export const taskInfoSchema = z.object({
  taskUid: z.number(),
  indexUid: z.string().nullable(),
  status: z.string(),
  type: z.string(),
  enqueuedAt: z.string(),
});
