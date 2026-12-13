import { z } from "zod";

export const bucketNameSchema = z
  .string()
  .min(3)
  .max(63)
  .regex(
    /^[a-z0-9][a-z0-9.-]*[a-z0-9]$/,
    "Bucket name must be lowercase letters, numbers, dots, or hyphens",
  );

export function stripQuotes(value: string | undefined): string {
  return (value ?? "").replace(/^"|"$/g, "");
}
